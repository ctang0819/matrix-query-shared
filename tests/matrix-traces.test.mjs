import test from 'node:test';
import assert from 'node:assert/strict';
import { traceApi, traceTimeRange, searchTraces, traceRankList, traceApplications, traceEndpoints, registerTraceDiscoveryTools } from '../scripts/matrix-traces.mjs';
import { z } from 'zod';

test('trace applications fetch the full list and filter locally', async () => {
  let request;
  const client = { apiPrefix: '/v1', request: async path => {
    request = path;
    return { ok: true, json: { success: true, data: [
      { key: 'aWQ=.1', label: 'hbos-mc' },
      { key: 'aWQ=.2', label: 'HBOS-DTC' },
      { key: 'aWQ=.3', label: 'elasticsearch-master.cfdata:9200' },
    ] } };
  } };
  const all = await traceApplications(client, {}, { envCode: 'yhyy', cluster: 'A' });
  assert.match(request, /application\/list\?envCode=yhyy&/);
  assert.equal(all.total, 3);
  assert.equal(all.applications[0].appId, 'aWQ=.1');
  assert.equal(all.coverage.complete, true);
  const filtered = await traceApplications(client, { keyword: 'hbos', limit: 1 }, { envCode: 'yhyy' });
  assert.deepEqual(filtered.applications, [{ appId: 'aWQ=.1', name: 'hbos-mc' }]);
  assert.equal(filtered.total, 2);
  assert.equal(filtered.coverage.truncated, true);
});

test('trace time range validates Beijing datetimes and bounds the window', () => {
  const range = traceTimeRange({ startTime: '2026-12-12 10:00:00', endTime: '2026-12-12 11:00:00' }, Date.parse('2026-12-12T03:30:00Z'));
  assert.deepEqual(range, { start: '2026-12-12 10:00:00', end: '2026-12-12 11:00:00' });
  assert.throws(() => traceTimeRange({ startTime: '2026-12-12 10:00:00' }), { code: 'INVALID_TRACE_TIME' });
  assert.throws(() => traceTimeRange({ startTime: '2026-12-12T10:00:00', endTime: '2026-12-12 11:00:00' }), { code: 'INVALID_TRACE_TIME' });
  assert.throws(() => traceTimeRange({ startTime: '2026-12-11 10:00:00', endTime: '2026-12-12 11:00:00' }), { code: 'INVALID_TRACE_TIME' });
  const fallback = traceTimeRange({}, Date.parse('2026-12-12T03:30:00Z'));
  assert.equal(fallback.start, '2026-12-12 11:15:00');
  assert.equal(fallback.end, '2026-12-12 11:30:00');
});

test('search pushes filters to the backend and normalizes trace rows', async () => {
  let request;
  const client = { apiPrefix: '/v1', request: async path => {
    request = path;
    return { ok: true, json: { success: true, data: { dataSource: [
      { key: 'k.1.0', endpointNames: ['GET /api'], duration: 1234, start: '1797054000908', isError: true, traceIds: ['trace-1'] },
      { endpointNames: [], duration: 5, start: '1', isError: false, traceIds: [] },
    ], pageInfo: { pageIndex: 1, pageSize: 20, total: 21 } } } };
  } };
  const result = await searchTraces(client, { traceState: 'ERROR', appId: 'svc-1', lastMinutes: 10 }, { envCode: 'yhyy', cluster: 'A', toolPrefix: 'yh' });
  assert(request.startsWith('/v1/trafficMap/tracing/search?'));
  const params = new URLSearchParams(request.split('?')[1]);
  assert.equal(params.get('envCode'), 'yhyy');
  assert.equal(params.get('traceState'), 'ERROR');
  assert.equal(params.get('appID'), 'svc-1');
  assert.equal(params.get('queryOrder'), 'BY_DURATION');
  assert.equal(params.get('pageSize'), '20');
  assert.match(params.get('start'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.deepEqual(result.traces[0], { traceId: 'trace-1', startMs: 1797054000908, durationMs: 1234, isError: true, endpointNames: ['GET /api'] });
  assert.equal(result.traces[1].traceId, null);
  assert.equal(result.total, 21);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.hasMore, true);
  assert.deepEqual(result.nextActions, [{ tool: 'yh_matrix_trace', arguments: { envCode: 'yhyy', traceId: 'trace-1' } }]);
});

test('rank list defaults to yesterday and explains an empty aggregation', async () => {
  let request;
  const client = { apiPrefix: '/v1', request: async path => {
    request = path;
    return { ok: true, json: { success: true, data: { dataSource: [], pageInfo: { pageIndex: 1, pageSize: 20, total: 0 } } } };
  } };
  const result = await traceRankList(client, { serviceCode: 'hbos-mc' }, { envCode: 'yhyy', toolPrefix: 'yh' });
  const params = new URLSearchParams(request.split('?')[1]);
  assert.equal(params.get('envCode'), 'yhyy');
  assert.equal(params.get('serviceCode'), 'hbos-mc');
  assert.match(params.get('time'), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(result.total, 0);
  assert.equal(result.coverage.reason, 'rank_empty');
  assert.match(result.coverage.note, /定时任务|未启用/);
  assert.match(result.note, /前一天/);
  await assert.rejects(traceRankList(client, { date: '2026/12/01' }), { code: 'INVALID_TRACE_TIME' });
});

test('endpoints require appId, hit the trafficMap route and filter locally', async () => {
  let request;
  const client = { apiPrefix: '/v1', request: async path => {
    request = path;
    return { ok: true, json: { success: true, data: [
      { key: 'ep.1', label: 'POST /kapi/apex-sso/login/v2' },
      { key: 'ep.2', label: 'GET /kapi/hbos-dp/stats/logQuery' },
      { key: 'ep.3', label: 'GET /health' },
    ] } };
  } };
  await assert.rejects(traceEndpoints(client, {}, { envCode: 'yhyy' }), { code: 'INVALID_ARGUMENT' });
  const result = await traceEndpoints(client, { appId: 'svc-9', keyword: 'kapi', limit: 2 }, { envCode: 'yhyy', cluster: 'A', toolPrefix: 'yh' });
  assert(request.startsWith('/v1/trafficMap/application/endpoint/list?'));
  const params = new URLSearchParams(request.split('?')[1]);
  assert.equal(params.get('envCode'), 'yhyy');
  assert.equal(params.get('appID'), 'svc-9');
  assert.equal(params.get('limit'), '200');
  assert.equal(result.total, 2);
  assert.deepEqual(result.endpoints, [
    { key: 'ep.1', name: 'POST /kapi/apex-sso/login/v2' },
    { key: 'ep.2', name: 'GET /kapi/hbos-dp/stats/logQuery' },
  ]);
  assert.equal(result.coverage.truncated, undefined);
  assert.equal(result.coverage.complete, true);
  const wide = await traceEndpoints(client, { appId: 'svc-9', limit: 2 }, { envCode: 'yhyy' });
  assert.equal(wide.total, 3);
  assert.equal(wide.returned, 2);
  assert.equal(wide.coverage.truncated, true);
  assert.equal(wide.coverage.complete, false);
});

test('discovery tools register read-only trace_search and trace_rank', () => {
  const registered = [];
  const register = (suffix, description, schema, handler) => registered.push({ suffix, description, schema, handler });
  registerTraceDiscoveryTools({}, {
    z, register, resolveEnv: () => 'yhyy', toolPrefix: 'yh',
    target: { cluster: z.enum(['A', 'B']).optional() },
  });
  assert.deepEqual(registered.map(entry => entry.suffix), ['trace_apps', 'trace_search', 'trace_endpoints', 'trace_rank']);
  const endpoints = z.object(registered.find(entry => entry.suffix === 'trace_endpoints').schema).parse({ appId: 'x' });
  assert.equal(endpoints.limit, 50);
  assert.throws(() => z.object(registered.find(entry => entry.suffix === 'trace_endpoints').schema).parse({}), /appId/);
  const search = z.object(registered.find(entry => entry.suffix === 'trace_search').schema).parse({});
  assert.equal(search.traceState, 'ALL');
  assert.equal(search.queryOrder, 'BY_DURATION');
  assert.equal(search.lastMinutes, 15);
});

test('trace api rejects operations outside the verified read-only set', async () => {
  await assert.rejects(traceApi({ apiPrefix: '/v1', request: async () => ({ ok: true, json: { success: true } }) }, 'noiseReduction/list'), { code: 'TRACE_OPERATION_FORBIDDEN' });
});
