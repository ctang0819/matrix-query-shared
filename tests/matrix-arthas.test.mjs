import test from 'node:test';
import assert from 'node:assert/strict';
import { arthasTarget, createArthasService } from '../scripts/matrix-arthas.mjs';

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
