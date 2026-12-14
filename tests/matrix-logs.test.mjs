import test from 'node:test';
import assert from 'node:assert/strict';
import {buildLogRequest, resolveLogEnv, queryLogs, queryLogStats} from '../scripts/matrix-logs.mjs';
import {createShellLogFallback} from '../scripts/matrix-log-shell-fallback.mjs';

test('cluster routing rejects conflicts and normalizes UI whitespace', () => {
  assert.equal(resolveLogEnv({cluster:'B'}), 'yhyy-clusterb');
  assert.equal(resolveLogEnv({envCode:'yhyy- clusterb'}), 'yhyy-clusterb');
  assert.throws(() => resolveLogEnv({cluster:'B',envCode:'yhyy'}));
  assert.throws(() => resolveLogEnv({envCode:'other'}));
});
test('time conversion and filters match verified Matrix wire format', () => {
  assert.deepEqual(buildLogRequest({cluster:'B',startTime:'2026-11-13 09:05:00',endTime:'2026-11-13T09:06:00+08:00',traceId:'abc',message:'failed'}), {
    envCode:'yhyy-clusterb',indexMode:'error_log',startTime:'1794531900',endTime:'1794531960',filterIs:['traceId:abc','envCode:yhyy-clusterb'],message:'failed',
  });
  assert.equal(buildLogRequest({startTime:1794531900000,endTime:1794531960}).startTime,'1794531900');
  assert.equal(buildLogRequest({},1794531960000).startTime,'1794531660');
  assert.throws(() => buildLogRequest({startTime:'invalid',endTime:1794531960}));
  assert.throws(() => buildLogRequest({endTime:1794531960}));
  assert.throws(() => buildLogRequest({startTime:20,endTime:10}));
});
test('normalizes highlighter without truncating stack and reports slice coverage', async () => {
  let request;
  const c={apiPrefix:'/v1',request:async(path,options)=>{request={path,body:JSON.parse(options.body)};return {ok:true,json:{success:true,data:{total:400,logs:[{message:'first'},{traceId:"<span style='background-color:yellow'>abc</span>",message:'failure\n\tat method(File.java:123)\n<xml>payload</xml>'},{message:'third'}]}}};}};
  const r=await queryLogs(c,{cluster:'B',offset:1,limit:1,detail:'full'});
  assert.equal(request.path,'/v1/logManage/logSearch/query');
  assert.equal(request.body.envCode,'yhyy-clusterb');
  assert.equal(r.logs[0].traceId,'abc');
  assert.match(r.logs[0].message, /\n\tat method/);
  assert.match(r.logs[0].message, /<xml>payload<\/xml>/);
  assert.equal(r.total,400);assert.equal(r.backendReturned,3);assert.equal(r.hasMore,true);assert.equal(r.nextOffset,2);
  await assert.rejects(queryLogs({apiPrefix:'/v1',request:async()=>({ok:true,status:200,json:{success:false,errorMsg:'permission denied'}})},{}),/permission denied/);
});

test('summary preserves complete trace identifiers and fixed pagination filters', async () => {
  const c = {apiPrefix:'/v1', request: async () => ({ok:true, json:{success:true, data:{
    total: 15,
    logs: Array.from({length:12}, () => ({traceId:'<span>trace-1</span>', message:'x'.repeat(3000), raw:'extra'})),
  }}})};
  const result = await queryLogs(c, {cluster:'B', appCode:'hbos-mc', startTime:1794531900, endTime:1794531960}, {toolPrefix:'yh'});
  assert.equal(result.returned, 10);
  assert.equal(result.logs[0].messageTruncated, true);
  assert.equal(result.logs[0].raw, undefined);
  assert.equal(result.coverage.backendHasMore, true);
  assert.deepEqual(result.nextActions, [
    {tool:'yh_matrix_trace', arguments:{envCode:'yhyy-clusterb', traceId:'trace-1'}},
    {tool:'yh_matrix_logs', arguments:{envCode:'yhyy-clusterb', indexMode:'error_log', startTime:'1794531900', endTime:'1794531960', appCode:'hbos-mc', detail:'summary', limit:10, offset:10}},
  ]);
});

test('falls back to shell search only when the index has no logs', async () => {  let called = 0;
  const fallback = async ({request}) => { called++; return {target:{envCode:request.envCode}, logs:[{podName:'app-1',message:'live'}], returned:1}; };
  const client = {apiPrefix:'/v1', request: async () => ({ok:true, json:{success:true, data:{total:0, logs:[]}}})};
  const result = await queryLogs(client, {appCode:'app', message:'trace', cluster:'A'}, {shellFallback:fallback});
  assert.equal(called, 1);
  assert.equal(result.source, undefined);
  assert.equal(result.logs[0].message, 'live');
  const noFallback = await queryLogs(client, {appCode:'app'}, {shellFallback:async () => ({logs:[]})});
  assert.equal(noFallback.logs.length, 0);
});

test('shell fallback maps envCode to cluster and filters pods for each hospital profile', async () => {
  for (const {label, envCode, clusters, clusterLabels, appName} of [
    {label:'yh', envCode:'yhyy-clusterb', clusters:{A:'yhyy',B:'yhyy-clusterb'}, clusterLabels:{yhyy:'A','yhyy-clusterb':'B'}, appName:'hbos-mc'},
    {label:'fygs', envCode:'fygs-prd-clusterb', clusters:{A:'fygs-prd',B:'fygs-prd-clusterb'}, clusterLabels:{'fygs-prd':'A','fygs-prd-clusterb':'B'}, appName:'hbos-outpatient'},
    {label:'td', envCode:'apps-clusterb', clusters:{A:'apps',B:'apps-clusterb'}, clusterLabels:{apps:'A','apps-clusterb':'B'}, appName:'hbos-business-tdyy'},
  ]) {
    const shells = [];
    const fallback = createShellLogFallback({
      clusterLabels,
      listPods: async () => [appName + '-a', appName + '-b', 'other-app-1', appName + '-b'],
      runShell: async (client, target, command) => {
        shells.push({target, command});
        return {results: [{type: 'output', body: appName + ' boom on ' + target.podName}]};
      },
    });
    const client = {apiPrefix:'/v1', request: async () => ({ok:true, json:{success:true, data:{total:0, logs:[]}}})};
    const result = await queryLogs(client, {appCode: appName, message:'boom', envCode}, {toolPrefix: label, clusters, shellFallback: fallback});
    assert.equal(result.source, 'pod-shell-fallback');
    assert.deepEqual(result.shellPods, [appName + '-a', appName + '-b']);
    assert.deepEqual(shells.map(shell => shell.target), [
      {cluster:'B', envCode, appCode: appName, podName: appName + '-a'},
      {cluster:'B', envCode, appCode: appName, podName: appName + '-b'},
    ]);
    assert.match(shells[0].command, /^grep -R -n -F -- 'boom' /);
    assert.deepEqual(result.logs, [
      {podName: appName + '-a', message: appName + ' boom on ' + appName + '-a', source: 'pod-shell'},
      {podName: appName + '-b', message: appName + ' boom on ' + appName + '-b', source: 'pod-shell'},
    ]);
    assert.deepEqual(result.coverage, {complete: true, note: '日志索引无结果后，通过应用所有 Pod 的 shell 实时检索。'});
  }
});

test('shell fallback stays silent without appCode, matching pods or shell output', async () => {
  const runShell = async () => { throw new Error('should not run'); };
  const envOnly = createShellLogFallback({clusterLabels:{}, runShell});
  assert.equal(await envOnly({client:{}, args:{}, request:{envCode:'x'}}), null);
  const noPods = createShellLogFallback({clusterLabels:{x:'A'}, listPods: async () => ['unrelated-1'], runShell});
  assert.equal(await noPods({client:{}, args:{appCode:'app'}, request:{envCode:'x'}}), null);
  const failing = createShellLogFallback({
    clusterLabels:{x:'A'},
    listPods: async () => ['app-1'],
    runShell: async () => { throw new Error('terminal down'); },
  });
  const failed = await failing({client:{}, args:{appCode:'app'}, request:{envCode:'x'}});
  assert.deepEqual(failed.shellErrors, [{podName:'app-1', message:'terminal down'}]);
  assert.deepEqual(failed.logs, []);
  assert.equal(failed.coverage.complete, false);
  // 兜底尽力而为：列 Pod 本身失败时回退为索引空结果，而不是让整个日志查询报错。
  const broken = createShellLogFallback({clusterLabels:{x:'A'}, listPods: async () => { throw new Error('monitor 403'); }, runShell});
  assert.equal(await broken({client:{}, args:{appCode:'app'}, request:{envCode:'x'}}), null);
  // 非零退出码（如命令不存在 127）记入 shellErrors；grep 无匹配的退出码 1 不算失败。
  const exitTests = createShellLogFallback({
    clusterLabels:{x:'A'},
    listPods: async () => ['app-a', 'app-b', 'app-c'],
    runShell: async (client, {podName}) => {
      const code = podName.endsWith('-a') ? '0' : podName.endsWith('-b') ? '1' : '127';
      return {results: code === '127' ? [] : [{type:'output', body: 'line-' + code}], exitCode: code};
    },
  });
  const exits = await exitTests({client:{}, args:{appCode:'app'}, request:{envCode:'x'}});
  assert.deepEqual(exits.shellErrors, [{podName:'app-c', message:'Pod shell 命令退出码 127'}]);
  assert.deepEqual(exits.logs.map(log => log.message), ['line-0', 'line-1']);
  assert.equal(exits.coverage.complete, false);
});

test('capped indexed logs suggest bounded overlapping windows without asserting full coverage', async () => {
  const c = {apiPrefix:'/v1', request:async()=>({ok:true,json:{success:true,data:{total:200,logs:[{message:'sample'}]}}})};
  const r = await queryLogs(c, {startTime:100,endTime:110});
  assert.deepEqual(r.coverage.nextWindows, [{startTime:'100',endTime:'106'},{startTime:'105',endTime:'110'}]);
  assert.equal(r.coverage.complete,false);
  const short = await queryLogs(c, {startTime:100,endTime:102});
  assert.equal(short.coverage.nextWindows,undefined);
});

test('dense logs recommend clue filters when the window can no longer be split', async () => {
  const client={apiPrefix:'/v1',request:async()=>({ok:true,json:{success:true,data:{total:265,logs:Array.from({length:100},(_,i)=>({appCode:i<80?'orders':'billing',podName:i<80?'orders-1':'billing-2',message:'sample'}))}}})};
  const result=await queryLogs(client,{startTime:100,endTime:102,limit:100,indexMode:'error_log'});
  assert.equal(result.coverage.nextWindows,undefined);
  assert.equal(result.coverage.refinement.strategy,'narrow_by_clue');
  assert.deepEqual(result.coverage.refinement.sampleCandidates.appCode,[{value:'orders',sampleHits:80},{value:'billing',sampleHits:20}]);
  assert.deepEqual(result.coverage.refinement.addFilters,['traceId','podName','appCode','message']);
  assert.equal(result.logStoreHint.indexMode,'app_log');
});

test('backend total below its returned batch is coverage unknown', async () => {
  const client={apiPrefix:'/v1',request:async()=>({ok:true,json:{success:true,data:{total:5,logs:Array.from({length:10},()=>({message:'sample'}))}}})};
  const result=await queryLogs(client,{startTime:100,endTime:120,limit:100});
  assert.equal(result.coverage.backendHasMore,null);
  assert.equal(result.coverage.complete,false);
  assert.equal(result.coverage.reason,'backend_total_unknown');
});

test('fetch size is pushed down and a full page with a larger total continues by offset', async () => {
  let request;
  const c = {apiPrefix:'/v1', request:async(path, options) => {
    request = JSON.parse(options.body);
    return {ok:true, json:{success:true, data:{total:500, logs:Array.from({length:10},(_,i)=>({message:'m'+i}))}}};
  }};
  const r = await queryLogs(c, {startTime:100, endTime:110, limit:10}, {toolPrefix:'yh'});
  assert.equal(request.size, 10);
  assert.equal(r.backendReturned, 10);
  assert.equal(r.coverage.pagination, 'request-capped');
  assert.equal(r.coverage.reason, 'request_capped');
  assert.equal(r.coverage.nextWindows, undefined);
  assert.equal(r.coverage.requested.fetchSize, 10);
  assert.equal(r.nextOffset, 10);
  assert.deepEqual(r.nextActions.at(-1), {tool:'yh_matrix_logs', arguments:{envCode:'yhyy', indexMode:'error_log', startTime:'100', endTime:'110', detail:'summary', limit:10, offset:10}});
});

test('offset pagination fetches offset+limit rows and slices the page', async () => {
  let request;
  const c = {apiPrefix:'/v1', request:async(path, options) => {
    request = JSON.parse(options.body);
    return {ok:true, json:{success:true, data:{total:500, logs:Array.from({length:20},(_,i)=>({message:'m'+i}))}}};
  }};
  const r = await queryLogs(c, {startTime:100, endTime:110, limit:10, offset:10});
  assert.equal(request.size, 20);
  assert.equal(r.logs[0].message, 'm10');
  assert.equal(r.returned, 10);
  assert.equal(r.coverage.pagination, 'request-capped');
});

test('fetch size is capped at 1000 rows', async () => {
  let request;
  const c = {apiPrefix:'/v1', request:async(path, options) => {
    request = JSON.parse(options.body);
    return {ok:true, json:{success:true, data:{total:5000, logs:Array.from({length:1000},()=>({message:'m'}))}}};
  }};
  await queryLogs(c, {startTime:100, endTime:110, limit:200, offset:900});
  assert.equal(request.size, 1000);
});

test('offset at the backend cap fails fast instead of returning a silent empty page', async () => {
  const c = {apiPrefix:'/v1', request:async() => { throw new Error('must not reach the backend'); }};
  await assert.rejects(queryLogs(c, {startTime:100, endTime:110, limit:10, offset:1000}), { code: 'LOG_OFFSET_BEYOND_CAP' });
});

test('offset continuation stops before the backend cap', async () => {
  const c = {apiPrefix:'/v1', request:async() => ({ok:true, json:{success:true, data:{total:5000, logs:Array.from({length:1000},()=>({message:'m'}))}}})};
  const r = await queryLogs(c, {startTime:100, endTime:110, limit:10, offset:995});
  assert.equal(r.returned, 5);
  assert.equal(r.nextOffset, 1000);
  assert.ok(!r.nextActions?.some(action => action.tool === 'yh_matrix_logs' && 'offset' in action.arguments));
});


test('log stats build the verified ES DSL and parse the stringified response', async () => {
  let request;
  const esResponse = { took: 55, hits: { total: { value: 836933 } }, aggregations: {
    group: { buckets: [{ key: 'hbos-mc', doc_count: 49436585 }, { key: 'hbos-dtc', doc_count: 157723 }] },
    timeline: { buckets: [{ key: 1797072000000, doc_count: 1000 }, { key: 1797072300000, doc_count: 800 }] },
  }, _shards: { failed: 0 } };
  const c = { apiPrefix: '/v1', request: async (path, options) => {
    request = { path, body: JSON.parse(options.body) };
    return { ok: true, json: { success: true, data: JSON.stringify(esResponse) } };
  } };
  const r = await queryLogStats(c, { lastMinutes: 30, groupBy: 'appCode', appCode: 'hbos-mc', message: 'TimeoutException', intervalSeconds: 300 }, { clusterLabels: { yhyy: 'A' } });
  assert.equal(request.path, '/v1/logManage/logSearch/searchEsByBodyString');
  const dsl = JSON.parse(request.body.searchBodyString);
  assert.equal(dsl.size, 0);
  assert.equal(dsl.query.bool.filter[0].range['@timestamp'].lte - dsl.query.bool.filter[0].range['@timestamp'].gte, 1800000);
  assert.deepEqual(dsl.query.bool.filter[1], { term: { 'appCode.keyword': 'hbos-mc' } });
  assert.deepEqual(dsl.query.bool.filter.find(f => f.match), { match: { message: 'TimeoutException' } });
  assert.ok(dsl.query.bool.filter.some(f => f.term && f.term['envCode.keyword'] === 'yhyy'));
  assert.equal(dsl.aggs.group.terms.field, 'appCode.keyword');
  assert.equal(dsl.aggs.timeline.date_histogram.fixed_interval, '300s');
  assert.equal(r.total, 836933);
  assert.deepEqual(r.groups.buckets[0], { value: 'hbos-mc', count: 49436585 });
  assert.equal(r.histogram.buckets[0].value, 1797072000000);
  assert.equal(r.target.cluster, 'A');
  assert.equal(r.coverage.complete, true);
  await assert.rejects(queryLogStats(c, { lastMinutes: 30, groupBy: 'nope' }));
});
