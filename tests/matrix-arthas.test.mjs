import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { arthasTarget, createArthasService, registerPodTools } from '../scripts/matrix-arthas.mjs';

const podEventClient = {
  requests: [],
  failNext: false,
  async request(path) {
    this.requests.push(path);
    if (this.failNext) return { ok: true, status: 200, json: { success: false, errorMsg: 'denied' } };
    return { ok: true, status: 200, json: { success: true, data: [{ type: 'Warning', reason: 'BackOff', message: 'back-off', lastUpdateTime: 't1' }] } };
  },
};

const target = arthasTarget({ cluster: 'B', appCode: 'example-app', podName: 'example-app-abc-def' });

test('Arthas scopes Pods to the requested application and Yuhang cluster', () => {
  assert.equal(target.envCode, 'yhyy-clusterb');
  assert.throws(() => arthasTarget({ ...target, podName: 'different-app-abc-def' }), { code: 'ARTHAS_TARGET_INVALID' });
  assert.throws(() => arthasTarget({ ...target, cluster: 'test' }), { code: 'ARTHAS_TARGET_INVALID' });
});

test('Arthas accepts fixed environments and profile-specific clusters', () => {
  assert.deepEqual(arthasTarget({ fixedEnvCode: 'hbos-test', appCode: 'hbos-app', podName: 'hbos-app-abc' }), {
    envCode: 'hbos-test', appCode: 'hbos-app', podName: 'hbos-app-abc', containerName: 'hbos-app',
  });
  assert.equal(arthasTarget({ cluster: 'B', clusterEnvs: { A: 'fygs-prd', B: 'fygs-prd-clusterb' }, appCode: 'fygs-app', podName: 'fygs-app-abc' }).envCode, 'fygs-prd-clusterb');
});

test('Arthas completion and cleanup are scoped to the tool-owned job and session', async () => {
  const calls = [];
  let poll = 0;
  const service = createArthasService({
    connect: async requested => {
      assert.equal(requested, target);
      return {
        close() {},
        async api(request) {
          calls.push(request);
          switch (request.action) {
            case 'init_session': return { state: 'SUCCEEDED', sessionId: 'owned', consumerId: 'consumer' };
            case 'async_exec': return { state: 'SCHEDULED', body: { jobId: 42 } };
            case 'pull_results':
              return { state: 'SUCCEEDED', body: poll++ === 0
                ? [{ type: 'status', jobId: 41, statusCode: 0 }, { type: 'dashboard', jobId: 42 }]
                : [{ type: 'status', jobId: 42, statusCode: 0 }] };
            case 'close_session': return { state: 'SUCCEEDED' };
            default: throw Error('Unexpected API action');
          }
        },
      };
    },
  });
  const { taskId } = await service.start(target, 'dashboard -i 1000 -n 1');
  const first = await service.poll(taskId);
  assert.deepEqual(first.results.map(r => r.type), ['dashboard']);
  assert.equal(first.finished, false);
  assert.equal((await service.poll(taskId)).finished, true);
  assert.equal((await service.close(taskId)).cancelled, false);
  assert.deepEqual(calls.find(r => r.action === 'close_session'), { action: 'close_session', sessionId: 'owned' });
  assert.ok(!calls.some(r => r.action === 'interrupt_job'));
  const before = calls.length;
  await assert.rejects(service.close(taskId), { code: 'ARTHAS_TASK_NOT_FOUND' });
  assert.equal(calls.length, before);
});

test('pod_events validates kind inputs and normalizes K8s events', async () => {
  const registered = new Map();
  registerPodTools({ registerTool: (name, definition, handler) => registered.set(name, handler) }, {
    z, getClient: async () => podEventClient, toolResult: r => r, errorResult: e => { throw e; },
    toolPrefix: 'yh', label: '余杭一院', clusterEnvs: { A: 'yhyy', B: 'yhyy-clusterb' }, fixedEnvCode: 'yhyy',
  });
  const events = registered.get('yh_matrix_pod_events');
  await assert.rejects(events({ kind: 'pod' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(events({ kind: 'deployment' }), { code: 'INVALID_ARGUMENT' });
  podEventClient.requests = [];
  const pod = await events({ kind: 'pod', podName: 'app-x-1', cluster: 'B' });
  assert.match(podEventClient.requests[0], /listPodEvent\?envCode=yhyy-clusterb&instName=app-x-1$/);
  assert.equal(pod.target.envCode, 'yhyy-clusterb');
  assert.equal(pod.target.cluster, 'B');
  assert.deepEqual(pod.events, [{ type: 'Warning', reason: 'BackOff', message: 'back-off', lastUpdateTime: 't1' }]);
  assert.equal(pod.returned, 1);
  podEventClient.requests = [];
  const dep = await events({ kind: 'deployment', appCode: 'app-x' });
  assert.match(podEventClient.requests[0], /listDeploymentEvent\?envCode=yhyy&appCode=app-x$/);
  assert.equal(dep.kind, 'deployment');
  assert.match(pod.coverage, /1 小时/);
});

test('pod_events surfaces backend failures instead of empty success', async () => {
  const registered = new Map();
  registerPodTools({ registerTool: (name, definition, handler) => registered.set(name, handler) }, {
    z, getClient: async () => podEventClient, toolResult: r => r, errorResult: e => { throw e; },
    toolPrefix: 'yh', clusterEnvs: { A: 'yhyy', B: 'yhyy-clusterb' }, fixedEnvCode: 'yhyy',
  });
  podEventClient.failNext = true;
  await assert.rejects(registered.get('yh_matrix_pod_events')({ kind: 'pod', podName: 'app-x-1' }), { code: 'POD_EVENTS_FAILED' });
});
