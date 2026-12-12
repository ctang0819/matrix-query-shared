import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import {
  interpolateMonitorQuery, monitorTimeRange, monitorApi, resolveMonitorCluster,
  monitorResources, queryMonitorPanel, queryMonitorMetrics, trimMonitorResults, registerFygsMonitorTools,
} from '../scripts/matrix-monitor.mjs';

function fakeClient(routes) {
  const calls = [];
  return {
    baseUrl: 'http://matrix-fygs.seenew.info:180', calls,
    async request(path, options) {
      calls.push({ path, options });
      const url = new URL(path, this.baseUrl);
      const handler = routes[url.pathname];
      assert.ok(handler, `Unexpected endpoint ${path}`);
      const data = await handler(url.searchParams, options);
      if (url.pathname.startsWith('/grafana/')) return { ok: true, status: 200, json: data };
      return { ok: true, status: 200, json: { success: true, data } };
    },
  };
}

const clusterRoute = { '/v1/monitorManage/cluster': () => [{ id: 1, clusterName: '富阳骨伤' }, { id: 2, clusterName: '其他医院' }] };

test('monitor cluster and transport reject other hospitals and write endpoints', async () => {
  const client = fakeClient(clusterRoute);
  assert.deepEqual(await resolveMonitorCluster(client), { clusterId: 1, clusterName: '富阳骨伤' });
  await assert.rejects(resolveMonitorCluster(client, { clusterId: 2 }), /请选择富阳/);
  await assert.rejects(monitorApi(client, 'graphTable/delete'), /Unsupported/);
  client.baseUrl = 'https://other.example';
  await assert.rejects(monitorApi(client, 'cluster'), {code: 'OUT_OF_SCOPE'});
});

test('resource pagination preserves namespace, zero and missing values', async () => {
  const client = fakeClient({ ...clusterRoute, '/v1/monitorManage/resource/pod': params => {
    assert.equal(params.get('namespace'), 'fygs-prd');
    assert.equal(params.get('pageIndex'), '2');
    return { dataSource: [{ 'pod-a': { Cpu: '0.00', Wss: null, NameSpace: 'fygs-prd' } }],
      pageInfo: { pageIndex: 2, pageSize: 1, total: 3 } };
  } });
  const result = await monitorResources(client, 'pod', { namespace: 'fygs-prd', pageIndex: 2, pageSize: 1 });
  assert.equal(result.rows[0].Cpu, '0.00');
  assert.equal(result.rows[0].Wss, null);
  assert.equal(result.hasMore, true);
});

test('time conversion follows Beijing local time and rejects unpaired bounds', () => {
  const range = monitorTimeRange({ startTime: '2026-11-27 14:00:00', endTime: '2026-11-27T06:05:00Z' });
  assert.equal(range.end - range.start, 300);
  assert.throws(() => monitorTimeRange({ startTime: 1 }));
});

test('dashboard variable expansion handles adjacent ports, arrays, SQL macros and missing variables', () => {
  assert.equal(interpolateMonitorQuery('redis_up{instance="$instance:9121"}', { instance: '10.0.0.1' }, 'prometheus'),
    'redis_up{instance="10.0.0.1:9121"}');
  assert.equal(interpolateMonitorQuery('${nodes:regex}', { nodes: ['a.b', 'c'] }, 'prometheus'), '(a\\.b|c)');
  assert.equal(interpolateMonitorQuery('app:$app', { app: ['one', 'two'] }, 'elasticsearch'), 'app:("one" OR "two")');
  assert.equal(interpolateMonitorQuery('$__timeFilter(t) AND db in ($db)', { db: ['one', 'two'] }, 'mysql'),
    "$__timeFilter(t) AND db in ('one','two')");
  assert.throws(() => interpolateMonitorQuery('$missing', {}, 'prometheus'), /请提供大盘变量/);
  assert.throws(() => interpolateMonitorQuery('$db', { db: "x'); DELETE FROM x--" }, 'mysql'), /不支持的字符/);
});

test('panel query resolves nested targets to scoped data sources and retains partial backend errors', async () => {
  let request;
  const client = fakeClient({
    ...clusterRoute,
    '/v1/monitorManage/graphTable/list': () => ({
      dataSource: [{ graphUuid: 'board', graphName: 'Board', dsName: 'prom', dsUuid: '5' }],
      pageInfo: { pageIndex: 1, pageSize: 100, total: 1 },
    }),
    '/grafana/api/dashboards/uid/board': () => ({ dashboard: { panels: [{ id: 1, panels: [{
      id: 2, datasource: 'prom', targets: [{ refId: 'A', expr: 'up{job="$job"}' }, { refId: 'B', expr: 'bad' }],
    }] }] } }),
    '/v1/monitorManage/graphDatasource/list': () => ({ dataSource: [{ uuid: '5', name: 'prom', type: 'prometheus', password: 'secret' }] }),
    '/grafana/api/tsdb/query': (_, options) => {
      request = JSON.parse(options.body);
      return { results: { A: { series: [{ points: [[0, 10], [null, 20], [2, 30]] }] }, B: { error: 'failed query' } } };
    },
  });
  const result = await queryMonitorPanel(client, { graphUuid: 'board', panelId: 2, variables: { job: 'nodes' }, limit: 2 }, sql => sql);
  assert.equal(request.queries[0].datasourceId, 5);
  assert.equal(request.queries[0].expr, 'up{job="nodes"}');
  assert.equal(result.complete, false);
  assert.equal(result.errors.B.error, 'failed query');
  assert.deepEqual(result.results.A.series[0].points, [[0, 10], [null, 20]]);
});

test('truncation marks both table rows and series omissions', () => {
  const result = trimMonitorResults({ A: { tables: [{ rows: [[0], [1]] }], series: [{ points: [] }, { points: [] }] } }, 1);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.results.A.tables[0].rows, [[0]]);
  assert.equal(result.results.A.series.length, 1);
});

test('instant scalar results preserve the timestamp and value pair at limit one', async () => {
  const client = fakeClient({ ...clusterRoute,
    '/v1/monitorManage/graphDatasource/list': () => ({ dataSource: [{ uuid: '5', name: 'prom', type: 'prometheus' }] }),
    '/grafana/api/datasources/proxy/5/api/v1/query': () => ({ status: 'success', data: { resultType: 'scalar', result: [123, '0'] } }),
  });
  const result = await queryMonitorMetrics(client, { datasourceId: '5', query: '0', mode: 'instant', limit: 1 });
  assert.deepEqual(result.result, [123, '0']);
  assert.equal(result.backendReturned, 1);
  assert.equal(result.truncated, false);
});

test('registered schemas accept variable objects and omit datasource credentials and notification secrets', async () => {
  const handlers = new Map();
  const client = fakeClient({ ...clusterRoute,
    '/v1/monitorManage/graphDatasource/list': () => ({ dataSource: [{ uuid: '5', name: 'prom', type: 'prometheus', password: 'hidden' }] }),
    '/v1/monitorManage/resource/clusterAlertInfo': () => [{ alert: { labels: { dingToken: 'hidden', receiverPhone: 'hidden', topic: 'orders' } } }],
  });
  registerFygsMonitorTools({ registerTool: (name, schema, handler) => handlers.set(name, { schema, handler }) }, {
    z, makeClient: async () => client, toolResult: result => result, errorResult: error => { throw error; }, validateSql: sql => sql,
  });
  const panelSchema = z.object(handlers.get('fygs_matrix_monitor_panel_query').schema.inputSchema);
  assert.deepEqual(panelSchema.parse({ graphUuid: 'x', panelId: 1, variables: { node: ['a', 'b'] } }).variables, { node: ['a', 'b'] });
  const sources = await handlers.get('fygs_matrix_monitor_datasources').handler({});
  assert.deepEqual(sources.datasources, [{ id: '5', name: 'prom', type: 'prometheus' }]);
  const alerts = await handlers.get('fygs_matrix_monitor_alerts').handler({});
  assert.deepEqual(alerts.alerts[0].labels, { topic: 'orders' });
});

test('Yuhang tools resolve the hospital cluster and reject a mismatched connection', async () => {
  const client = fakeClient({ '/v1/monitorManage/cluster': () => [
    { id: 2, clusterName: '数据中台' }, { id: 1, clusterName: '余杭一院' },
  ] });
  client.baseUrl = 'http://matrix.hzyhyy.cn';
  assert.deepEqual(await resolveMonitorCluster(client), { clusterId: 1, clusterName: '余杭一院' });
  await assert.rejects(resolveMonitorCluster(client, { clusterId: 2 }), /请选择余杭一院/);
  const handlers = new Map();
  registerFygsMonitorTools({ registerTool: (name, schema, handler) => handlers.set(name, handler) }, {
    z, makeClient: async () => client, toolResult: result => result, errorResult: error => { throw error; },
    validateSql: sql => sql, toolPrefix: 'yh',
  });
  assert.equal(handlers.size, 16);
  assert.equal((await handlers.get('yh_matrix_monitor_clusters')({})).target.clusterName, '余杭一院');
  client.baseUrl = 'http://matrix-fygs.seenew.info:180';
  await assert.rejects(handlers.get('yh_matrix_monitor_clusters')({}), /连接与医院不一致/);
});


test('missing resource samples retain backend totals and report incomplete coverage', async () => {
  const client = fakeClient({ ...clusterRoute, '/v1/monitorManage/resource/pod': () => ({
    dataSource: null, pageInfo: { pageIndex: 1, pageSize: 1, total: 1122 },
  }) });
  const result = await monitorResources(client, 'pod');
  assert.equal(result.complete, false);
  assert.equal(result.pageInfo.total, 1122);
  assert.equal(result.hasMore, true);
  assert.equal(result.backendReturned, 0);
});


test('node history preserves missing series and reports incomplete data', async () => {
  const handlers = new Map();
  const client = fakeClient({ ...clusterRoute, '/v1/monitorManage/resource/nodeNetWork': () => ({
    nodeNetReceive: null, nodeNetTransmit: [[123, '0']],
  }) });
  registerFygsMonitorTools({ registerTool: (name, schema, handler) => handlers.set(name, handler) }, {
    z, makeClient: async () => client, toolResult: result => result, errorResult: error => { throw error; },
    validateSql: sql => sql,
  });
  const result = await handlers.get('fygs_matrix_monitor_node_history')({ nodeIP: '127.0.0.1', metric: 'NetWork', limit: 10 });
  assert.equal(result.series.nodeNetReceive, null);
  assert.deepEqual(result.series.nodeNetTransmit, [[123, '0']]);
  assert.deepEqual(result.missingSeries, ['nodeNetReceive']);
  assert.equal(result.complete, false);
});

test('slow_sql_reports lists daily inspection reports with totals and download links', async () => {
  const handlers = new Map();
  const client = fakeClient({ ...clusterRoute,
    '/v1/monitorManage/inspection/list': params => {
      assert.equal(params.get('clusterId'), '1');
      assert.match(params.get('startTime'), /^\d{4}-\d{2}-\d{2}$/);
      return [
        { id: 1110, gmtCreate: '2026-12-12T10:01:50+08:00', yesterdaySlowSqlTotal: 135, yesterdayalertTotal: 2338, brief: 0, downloadUrl: 'http://minio/report.xlsx', remark: '' },
        { id: 1109, gmtCreate: '2026-12-11T10:01:20+08:00', yesterdaySlowSqlTotal: 90, yesterdayalertTotal: 1800, brief: 1, downloadUrl: 'http://minio/brief.xlsx' },
      ];
    },
  });
  registerFygsMonitorTools({ registerTool: (name, schema, handler) => handlers.set(name, handler) }, {
    z, makeClient: async () => client, toolResult: result => result, errorResult: error => { throw error; },
    validateSql: sql => sql,
  });
  const result = await handlers.get('fygs_matrix_monitor_slow_sql_reports')({});
  assert.equal(result.returned, 2);
  assert.equal(result.reports[0].slowSqlTotal, 135);
  assert.equal(result.reports[0].alertTotal, 2338);
  assert.equal(result.reports[0].brief, false);
  assert.equal(result.reports[1].brief, true);
  assert.match(result.reports[0].downloadUrl, /report\.xlsx$/);
  assert.match(result.note, /xlsx/);
  await assert.rejects(handlers.get('fygs_matrix_monitor_slow_sql_reports')({ startTime: '2026/12/01' }), /YYYY-MM-DD/);
});

test('current_alerts snapshots firing alerts and sanitizes sensitive labels', async () => {
  const handlers = new Map();
  const client = fakeClient({ ...clusterRoute,
    '/v1/monitorManage/alertCenter/currentAlerts/list': params => {
      assert.equal(params.get('clusterId'), '1');
      return { data: [
        { alertname: 'HighCpu', description: 'cpu > 90%', alertTime: '2026-12-12 10:00:00', state: 'active', labels: { appCode: 'hbos-gw', dingToken: 'hidden', receiver: 'hidden' } },
        { alertname: 'PodRestart', description: 'restarted', alertTime: '2026-12-12 09:00:00', state: 'active', labels: { namespace: 'fygs-prd' } },
      ] };
    },
  });
  registerFygsMonitorTools({ registerTool: (name, schema, handler) => handlers.set(name, handler) }, {
    z, makeClient: async () => client, toolResult: result => result, errorResult: error => { throw error; },
    validateSql: sql => sql,
  });
  const result = await handlers.get('fygs_matrix_monitor_current_alerts')({});
  assert.equal(result.returned, 2);
  assert.equal(result.alerts[0].alertname, 'HighCpu');
  assert.deepEqual(result.alerts[0].labels, { appCode: 'hbos-gw' });
  assert.equal(result.alerts[0].state, 'active');
  assert.match(result.note, /alert_records/);
});

test('alert_records paginates, filters server-side and forwards traceId next action', async () => {
  const handlers = new Map();
  const client = fakeClient({ ...clusterRoute,
    '/v1/monitorManage/alertrecord/list': params => {
      assert.equal(params.get('appCode'), 'hbos-outpatient');
      assert.equal(params.get('level'), 'critical');
      assert.equal(params.get('pageIndex'), '1');
      assert.equal(params.get('pageSize'), '50');
      return { dataSource: [
        { id: 9, alertName: 'ErrorRateHigh', appCode: 'hbos-outpatient', envCode: 'yhyy', level: 'critical', status: 'firing',
          startTime: '2026-12-12 10:00:00', endTime: '', message: 'boom'.repeat(300), traceId: 'abc123' },
      ], pageInfo: { pageIndex: 1, pageSize: 50, total: 1 } };
    },
  });
  registerFygsMonitorTools({ registerTool: (name, schema, handler) => handlers.set(name, handler) }, {
    z, makeClient: async () => client, toolResult: result => result, errorResult: error => { throw error; },
    validateSql: sql => sql,
  });
  const result = await handlers.get('fygs_matrix_monitor_alert_records')({ appCode: 'hbos-outpatient', level: 'critical' });
  const row = result.records[0];
  assert.equal(row.traceId, 'abc123');
  assert.equal(row.message.length, 500);
  assert.equal(row.endTime, null);
  assert.equal(result.total, 1);
  assert.equal(result.hasMore, false);
  assert.deepEqual(result.nextActions, [{ tool: 'fygs_matrix_trace', arguments: { traceId: 'abc123', envCode: 'yhyy' } }]);
});
