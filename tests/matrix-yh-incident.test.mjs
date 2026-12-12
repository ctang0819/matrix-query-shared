import assert from 'node:assert/strict';
import test from 'node:test';
import { investigateYhIncident } from '../scripts/matrix-yh-incident.mjs';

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
  const result = await investigateYhIncident(client, {...window, cluster: 'B', podName: 'pod-1', appCode: 'test-app', includeDeployments: true, followTraces: true});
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
  const result = await investigateYhIncident(client, {...window, cluster: 'A', appCode: 'test-app'});
  assert.equal(result.sources.some(source => source.source === 'trace'), false);
  assert.equal(result.coverage.traceFollowUp, 'skipped');
  assert.equal(result.coverage.traceCandidatesOmitted, 0);
  assert(result.nextActions.some(action => action.tool.endsWith('_matrix_trace') &&
    action.arguments.traceId === 'trace-1'));
  const followed = await investigateYhIncident(client, {...window, cluster: 'A', appCode: 'test-app', followTraces: true});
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
  const result = await investigateYhIncident(client, {...window, cluster: 'A', keyword: 'no-such-token'});
  assert.equal(result.sources[0].source, 'logs');
  assert.equal(result.sources[0].status, 'no_match');
  assert.equal(result.coverage.complete, true);
});

test('rejects underspecified, conflicting and overly broad requests before making queries', async () => {
  const client = {baseUrl, request() { assert.fail('unexpected Matrix request'); }};
  await assert.rejects(investigateYhIncident(client, {}), {code: 'INCIDENT_SCOPE_REQUIRED'});
  await assert.rejects(investigateYhIncident(client, {msgId: 'M1'}), {code: 'INCIDENT_TOPIC_REQUIRED'});
  await assert.rejects(investigateYhIncident(client, {...window, cluster: 'A', envCode: 'yhyy-clusterb'}), {code: 'INVALID_LOG_ENV'});
  await assert.rejects(investigateYhIncident(client, {...window, endTime: '2026-12-04 11:01:00'}), {code: 'INCIDENT_WINDOW_TOO_LARGE'});
});
