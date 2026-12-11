import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiagnosisRecorder, buildDiagnosisReplay } from '../scripts/matrix-diagnosis-replay.mjs';

test('diagnosis replay preserves evidence and redacts credentials', () => {
  const recorder = createDiagnosisRecorder();
  recorder.record({ tool: 'yh_matrix_logs', arguments: { username: 'u', password: 'secret', traceId: 't1' }, status: 'observed', target: { envCode: 'yhyy' }, summary: 'rows=2' });
  recorder.record({ tool: 'yh_matrix_query', arguments: { sql: 'select 1' }, status: 'partial', summary: 'rows=1' });
  const replay = buildDiagnosisReplay({ recorder, issueSummary: '出院结算偶发超时', businessFlow: ['结算请求', '落库'], dataFlow: ['HIS -> hbos -> MQ'], hypotheses: ['消费延迟'] });
  assert.equal(replay.callCount, 2);
  assert.equal(replay.evidence[0].arguments.password, '[redacted]');
  assert.equal(replay.evidence[1].status, 'partial');
  assert.equal(replay.nextActions.length, 1);
  assert.match(replay.nextActions[0].reason, /覆盖范围/);
  assert.equal(replay.evidence[0].id, 'E1');
  assert.equal(replay.nextActions[0].status, 'ready');
  assert.equal(replay.consistencyCheck.passed, false);
  assert(replay.consistencyCheck.issues.some(issue => issue.type === 'call_coverage' && issue.status === 'partial'));
});

test('diagnosis replay flags conclusions without observed evidence and invalid references', () => {
  const recorder = createDiagnosisRecorder();
  recorder.record({ tool: 'yh_matrix_logs', status: 'partial', arguments: { lastMinutes: 5 } });
  const replay = buildDiagnosisReplay({
    recorder,
    conclusions: [
      { text: 'MQ is the root cause', evidenceIds: ['E1'] },
      { text: 'Database is healthy', evidenceIds: ['E9'] },
      { text: 'Request originates in HIS' },
    ],
    nextActions: [{ tool: 'yh_matrix_trace', arguments: { traceId: 't-1' }, reason: '检查服务调用链' }],
  });
  assert.equal(replay.consistencyCheck.passed, false);
  assert.deepEqual(replay.conclusions.map(item => item.validation.status), ['needs_review', 'invalid_reference', 'unsupported']);
  assert.equal(replay.nextActions[1].id, 'A2');
  assert.equal(replay.nextActions[1].status, 'ready');
});

test('evidence sequence remains unique after rolling retention limit', () => {
  const recorder = createDiagnosisRecorder({ maxEntries: 2 });
  for (let i = 0; i < 4; i++) recorder.record({ tool: 'yh_matrix_logs', status: 'observed' });
  assert.deepEqual(recorder.snapshot().map(item => item.sequence), [3, 4]);
});

test('redaction preserves deeply nested non-secret arguments', () => {
  const recorder = createDiagnosisRecorder();
  recorder.record({ tool: 'yh_matrix_logs', arguments: { cluster: 'A', nested: { deeper: { message: 'SIMULATED_DIAGNOSIS_REPLAY_TEST' } } } });
  const item = recorder.snapshot()[0];
  assert.equal(item.arguments.cluster, 'A');
  assert.equal(item.arguments.nested.deeper.message, 'SIMULATED_DIAGNOSIS_REPLAY_TEST');
});
