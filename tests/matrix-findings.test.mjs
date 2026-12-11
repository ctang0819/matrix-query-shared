import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveFindings, logLevelCounts, logSignature } from '../scripts/matrix-findings.mjs';

test('repeated errors collapse into one counted finding', () => {
  const sources = [{source: 'logs', status: 'ok', data: {logs: [
    {level: 'ERROR', message: 'order 12345 failed: timeout after 3000ms', podName: 'pod-a', traceId: 't-1'},
    {level: 'ERROR', message: 'order 67890 failed: timeout after 5000ms', podName: 'pod-a'},
    {level: 'INFO', message: 'tenantCode:null'},
    {level: 'WARN', message: 'tenant not find from domain'},
  ]}}];
  const findings = deriveFindings(sources);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].type, 'log_errors');
  assert.equal(findings[0].count, 2);
  assert.equal(findings[0].level, 'ERROR');
  assert.equal(findings[0].podName, 'pod-a');
  assert.equal(findings[0].traceId, 't-1');
  assert.match(findings[0].sample, /^order 12345 failed/);
});

test('distinct failures stay distinct and the busiest is listed first', () => {
  const rows = [
    {level: 'ERROR', message: 'deadlock on table orders'},
    {level: 'ERROR', message: 'deadlock on table orders'},
    {level: 'ERROR', message: 'null pointer in patient service'},
    {level: 'FATAL', message: 'out of memory'},
  ];
  const findings = deriveFindings([{source: 'logs', status: 'ok', data: {logs: rows}}]);
  assert.deepEqual(findings.map(finding => finding.count), [2, 1, 1]);
  assert.equal(findings[0].signature, 'deadlock on table orders');
});

test('warnings alone report counts but no error finding', () => {
  const logs = [{level: 'WARN', message: 'tenant not find'}, {level: 'INFO', message: 'ok'}];
  assert.deepEqual(logLevelCounts(logs), {WARN: 1, INFO: 1});
  assert.deepEqual(deriveFindings([{source: 'logs', status: 'ok', data: {logs}}]), []);
});

test('pod restarts, mq backlog and failed tracks surface with their evidence', () => {
  const sources = [
    {source: 'monitor_pods', status: 'ok', data: {rows: [
      {name: 'pod-a', RestartNum: 3, NodeName: 'node-1', Health: 1},
      {name: 'pod-b', RestartNum: 0},
    ]}},
    {source: 'mq_subscriptions', status: 'ok', data: {groups: [
      {groupId: 'g1', delay: 42, lastConsumeTime: '2026-12-11 10:00:00'},
      {groupId: 'g2', delay: 0},
    ]}},
    {source: 'mq_message', status: 'ok', data: {tracks: [
      {group: 'g1', status: 'CONSUMED_BUT_FAILED', error: 'boom'},
      {group: 'g2', status: 'CONSUME_SUCCESS'},
    ]}},
  ];
  const findings = deriveFindings(sources);
  assert.deepEqual(findings.map(finding => finding.type), ['pod_restarts', 'mq_backlog', 'mq_track_error']);
  assert.equal(findings[0].restartCount, 3);
  assert.equal(findings[1].delay, 42);
  assert.equal(findings[2].error, 'boom');
});

test('failed sources contribute nothing rather than inventing findings', () => {
  assert.deepEqual(deriveFindings([
    {source: 'logs', status: 'error', error: {code: 'QUERY_FAILED'}},
    {source: 'monitor_pods', status: 'error'},
  ]), []);
  assert.deepEqual(deriveFindings([]), []);
});

test('signatures keep unrelated messages apart', () => {
  assert.notEqual(logSignature('tenant not find from domain'), logSignature('deadlock on table orders'));
  assert.equal(logSignature('request 7f3a9c1b2d4e5f60 failed'), 'request <hex> failed');
  assert.equal(logSignature('retry 3 of 5 for order 123456789'), 'retry <n> of <n> for order <n>');
});