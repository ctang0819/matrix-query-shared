import assert from 'node:assert/strict';
import test from 'node:test';
import { investigateIncident } from '../scripts/matrix-incident.mjs';

const baseUrl = 'http://matrix.hzyhyy.cn';
const window = {startTime: '2026-12-04 10:00:00', endTime: '2026-12-04 10:05:00'};
const ok = data => ({ok: true, json: {success: true, data}});

test('correlates clues on cluster B, preserves partial failures and orders timestamp formats', async () => {
  const requests = [];
  const client = {baseUrl, apiPrefix: '/v1', async request(path, options) {
    const {pathname, searchParams} = new URL(path, baseUrl);
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push(pathname);
    switch (pathname) {
      case '/v1/logManage/logSearch/query':
        assert.equal(body.envCode, 'yhyy-clusterb');
        return ok({total: 40, logs: [
          {time: '2026-12-04 10:02:00', traceId: 'trace.1', message: '{"topic":"T1","msgId":"M1"}'},
          {timestamp: Date.parse('2026-12-04T10:01:00+08:00'), topicName: 'unpaired'},
          {messageId: 'unpaired'},
        ]});
      case '/v1/trafficMap/tracing/info':
        assert.equal(searchParams.get('envCode'), 'yhyy-clusterb');
        assert.equal(searchParams.get('traceID'), 'trace.1');
        return {ok: false, status: 403};
      case '/v1/middlewareManage/mq/instance/list':
        return ok({instances: [{envCode: 'yhyy', id: 1}, {envCode: 'yhyy-clusterb', id: 2}]});
      case '/v1/middlewareManage/mq/message':
        assert.deepEqual(body, {instanceId: 2, topicName: 'T1', msgId: 'M1'});
        return ok({bornTimestamp: '2026-12-04 10:00:30', storeTimestamp: '2026-12-04T02:00:31Z',
          messageTrackList: [{trackType: 'CONSUMED', consumerGroup: 'G1'}]});
      case '/v1/appManage/app/deployRecord':
        assert.equal(searchParams.get('envCode'), 'yhyy-clusterb');
        assert.equal(searchParams.get('appCode'), 'test-app');
        return ok({dataSource: {deployRecords: [
          {appCode: 'test-app', deployId: 2, deployedTime: '2026-12-04T10:04:00+08:00'},
          {appCode: 'test-app', deployId: 1, deployedTime: '2026-12-04T09:00:00+08:00'},
          {appCode: 'test-app-other', deployId: 3, deployedTime: '2026-12-04T10:03:00+08:00'},
        ]}, pageInfo: {total: 3}});
      case '/v1/monitorManage/cluster':
        return ok([{clusterName: '余杭一院', id: 3}]);
      case '/v1/monitorManage/resource/pod':
        assert.equal(searchParams.get('namespace'), 'yhyy-clusterb');
        return ok({dataSource: [{'pod-1': {Cpu: 5}}, {'pod-10': {Cpu: 2}}], pageInfo: {pageIndex: 1, pageSize: 20, total: 2}});
      default:
        assert.fail('unexpected Matrix request: ' + pathname);
    }
  }};
  const result = await investigateIncident(client, {...window, cluster: 'B', podName: 'pod-1', appCode: 'test-app', includeDeployments: true, followTraces: true}, 'yh');
  assert.deepEqual(result.target, {cluster: 'B', envCode: 'yhyy-clusterb'});
  assert.deepEqual(result.timeline.map(event => event.time.slice(11, 19)), ['10:00:30', '10:00:31', '10:01:00', '10:02:00', '10:04:00']);
  assert.equal(requests.filter(path => path.endsWith('/mq/message')).length, 1);
  const bySource = Object.fromEntries(result.sources.map(step => [step.source, step]));
  assert.equal(bySource.logs.status, 'partial');
  assert.deepEqual(
    [bySource.logs.result.total, bySource.logs.result.backendReturned, bySource.logs.result.hasMore],
    [40, 3, false],
  );
  assert.equal(bySource.logs.result.coverage.backendHasMore, true);
  assert.equal(bySource.logs.result.coverage.complete, false);
  assert.equal(bySource.trace.status, 'error');
  for (const source of result.sources) {
    assert(Number.isFinite(Date.parse(source.startedAt)));
    assert(source.durationMs >= 0);
  }
  assert.deepEqual(bySource.deployments.result.rows.map(row => row.deployId), [2, 1]);
  assert.deepEqual(bySource.pods.result.rows.map(row => row.name), ['pod-1']);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.eventsWithoutTime, 1);
  // The reason list must name what actually went wrong, not just say "partial".
  assert(result.coverage.reasons.includes('source_partial'));
  assert(result.coverage.reasons.includes('timeline_incomplete'));
  // The trace source failed in this fixture, so the reason list must say so.
  assert(result.coverage.reasons.includes('source_error'));
  // These fixture rows carry no level column, so no level is invented.
  assert.deepEqual(result.logLevels, {});
});

test('derived traces are opt-in so a log-only clue returns without paying for them', async () => {
  const client = {baseUrl, apiPrefix: '/v1', async request(path) {
    const {pathname} = new URL(path, baseUrl);
    if (pathname === '/v1/logManage/logSearch/query') {
      return ok({total: 1, logs: [{time: '2026-12-04 10:00:30', traceId: 'trace-1', message: 'boom'}]});
    }
    assert.fail('derived trace should not be queried: ' + pathname);
  }};
  const result = await investigateIncident(client, {...window, cluster: 'A', appCode: 'test-app'}, 'yh');
  assert.equal(result.sources.some(source => source.source === 'trace'), false);
  assert.equal(result.coverage.traceFollowUp, 'skipped');
  assert.equal(result.coverage.traceCandidatesOmitted, 0);
  assert(result.nextActions.some(action => action.tool.endsWith('_matrix_trace') &&
    action.arguments.traceId === 'trace-1'));
  const followed = await investigateIncident(client, {...window, cluster: 'A', appCode: 'test-app', followTraces: true}, 'yh');
  assert.equal(followed.coverage.traceFollowUp, 'followed');
});

test('an empty complete log result is no_match instead of ok', async () => {
  const client = {baseUrl, apiPrefix: '/v1', async request(path) {
    const {pathname} = new URL(path, baseUrl);
    if (pathname === '/v1/logManage/logSearch/query') return ok({total: 0, logs: []});
    if (pathname === '/v1/logManage/logSearch/searchEsByBodyString') return ok(JSON.stringify({hits: {total: {value: 0}}, aggregations: {}}));
    if (pathname === '/v1/trafficMap/tracing/search') return ok({dataSource: [], pageInfo: {total: 0}});
    assert.fail('unexpected Matrix request: ' + pathname);
  }};
  const result = await investigateIncident(client, {...window, cluster: 'A', keyword: 'no-such-token'}, 'yh');
  assert.equal(result.sources[0].source, 'logs');
  assert.equal(result.sources[0].status, 'no_match');
  assert.equal(result.coverage.complete, true);
});

test('rejects underspecified, conflicting and overly broad requests before making queries', async () => {
  const client = {baseUrl, request() { assert.fail('unexpected Matrix request'); }};
  await assert.rejects(investigateIncident(client, {}, 'yh'), {code: 'INCIDENT_SCOPE_REQUIRED'});
  await assert.rejects(investigateIncident(client, {msgId: 'M1'}, 'yh'), {code: 'INCIDENT_TOPIC_REQUIRED'});
  await assert.rejects(investigateIncident(client, {...window, cluster: 'A', envCode: 'yhyy-clusterb'}, 'yh'), {code: 'INVALID_LOG_ENV'});
  await assert.rejects(investigateIncident(client, {...window, endTime: '2026-12-04 11:01:00'}, 'yh'), {code: 'INCIDENT_WINDOW_TOO_LARGE'});
});

test('fygs incident resolves the fygs-prd namespace and monitor cluster', async () => {
  const fygsBase = 'http://matrix-fygs.seenew.info:180';
  const client = {baseUrl: fygsBase, apiPrefix: '/v1', async request(path, options) {
    const {pathname, searchParams} = new URL(path, fygsBase);
    const body = options.body ? JSON.parse(options.body) : null;
    switch (pathname) {
      case '/v1/logManage/logSearch/query':
        assert.equal(body.envCode, 'fygs-prd');
        return ok({total: 1, logs: [{time: '2026-12-04 10:00:30', traceId: 'trace-fy',
          message: 'boom', podName: 'hbos-outpatient-766874c446-r694z'}]});
      case '/v1/logManage/logSearch/searchEsByBodyString':
        return ok(JSON.stringify({hits: {total: {value: 1}}, aggregations: {}}));
      case '/v1/trafficMap/tracing/search':
        return ok({dataSource: [], pageInfo: {total: 0}});
      case '/v1/monitorManage/cluster':
        return ok([{clusterName: '富阳骨伤', id: 1}]);
      case '/v1/monitorManage/resource/pod':
        assert.equal(searchParams.get('namespace'), 'fygs-prd');
        return ok({dataSource: [{'hbos-outpatient-766874c446-r694z': {Cpu: 2, RestartNum: 0}}],
          pageInfo: {pageIndex: 1, pageSize: 20, total: 1}});
      default:
        assert.fail('unexpected Matrix request: ' + pathname);
    }
  }};
  const result = await investigateIncident(client, {...window, appCode: 'hbos-outpatient',
    podName: 'hbos-outpatient-766874c446-r694z'}, 'fygs');
  assert.deepEqual(result.target, {cluster: 'A', envCode: 'fygs-prd'});
  // Timeline and window times are Beijing wall-clock with an explicit offset.
  assert.match(result.queryWindow.startTime, /\+08:00$/);
  const bySource = Object.fromEntries(result.sources.map(step => [step.source, step]));
  assert.equal(bySource.pods.status, 'ok');
  assert.equal(bySource.log_stats.status, 'ok');
  assert.equal(bySource.trace_search.status, 'no_match');
  assert(result.nextActions.some(action => action.tool === 'fygs_matrix_monitor_pods' &&
    action.arguments.namespace === 'fygs-prd'));
});

test('fygs cluster B reports MQ as unsupported instead of querying it', async () => {
  const fygsBase = 'http://matrix-fygs.seenew.info:180';
  const paths = [];
  const client = {baseUrl: fygsBase, apiPrefix: '/v1', async request(path) {
    const {pathname} = new URL(path, fygsBase);
    paths.push(pathname);
    switch (pathname) {
      case '/v1/logManage/logSearch/query': return ok({total: 0, logs: []});
      case '/v1/logManage/logSearch/searchEsByBodyString':
        return ok(JSON.stringify({hits: {total: {value: 0}}, aggregations: {}}));
      case '/v1/trafficMap/tracing/search': return ok({dataSource: [], pageInfo: {total: 0}});
      case '/v1/monitorManage/cluster': return ok([{clusterName: '富阳骨伤', id: 1}]);
      case '/v1/monitorManage/resource/pod':
        return ok({dataSource: [], pageInfo: {pageIndex: 1, pageSize: 20, total: 0}});
      default:
        assert.fail('unexpected Matrix request: ' + pathname);
    }
  }};
  const result = await investigateIncident(client, {...window, cluster: 'B', appCode: 'hbos-outpatient'}, 'fygs');
  assert.deepEqual(result.target, {cluster: 'B', envCode: 'fygs-prd-clusterb'});
  const mq = result.sources.find(source => source.source === 'mq');
  assert.equal(mq.status, 'unsupported');
  assert(!paths.some(path => path.includes('/mq/')));
  assert(result.coverage.reasons.includes('source_unsupported'));
  assert.equal(result.coverage.complete, false);
});

test('td incident maps the app environment onto the middleware MQ environment', async () => {
  const tdBase = 'http://matrix-tdyy.cfuture.shop';
  const client = {baseUrl: tdBase, apiPrefix: '/v1', async request(path, options) {
    const {pathname, searchParams} = new URL(path, tdBase);
    const body = options.body ? JSON.parse(options.body) : null;
    switch (pathname) {
      case '/v1/logManage/logSearch/query':
        assert.equal(body.envCode, 'apps-clusterb');
        return ok({total: 1, logs: [{time: '2026-12-04 10:00:30', traceId: 'trace-td',
          message: 'boom', podName: 'hbos-business-tdyy-7f54b4b45d-nvd8c'}]});
      case '/v1/logManage/logSearch/searchEsByBodyString':
        return ok(JSON.stringify({hits: {total: {value: 1}}, aggregations: {}}));
      case '/v1/trafficMap/tracing/search':
        return ok({dataSource: [], pageInfo: {total: 0}});
      case '/v1/middlewareManage/mq/instance/list':
        return ok({instances: [{envCode: 'middleware', id: 8}, {envCode: 'middleware-clusterb', id: 9}]});
      case '/v1/middlewareManage/mq/topic/subDetail':
        assert.equal(body.instanceId, 9);
        return ok({groups: [{groupId: 'G-TD', Delay: 0, LastConsumeTime: 1}]});
      case '/v1/monitorManage/cluster':
        return ok([{clusterName: '省立同德', id: 1}]);
      case '/v1/monitorManage/resource/pod':
        assert.equal(searchParams.get('namespace'), 'apps-clusterb');
        return ok({dataSource: [{'hbos-business-tdyy-7f54b4b45d-nvd8c': {Cpu: 1, RestartNum: 0}}],
          pageInfo: {pageIndex: 1, pageSize: 20, total: 1}});
      default:
        assert.fail('unexpected Matrix request: ' + pathname);
    }
  }};
  const result = await investigateIncident(client, {...window, cluster: 'B', topicName: 'T-TD'}, 'td');
  assert.deepEqual(result.target, {cluster: 'B', envCode: 'apps-clusterb'});
  const subscriptions = result.sources.find(source => source.source === 'mq_subscriptions');
  assert.equal(subscriptions.status, 'ok');
  assert.equal(subscriptions.result.instanceId, 9);
});
