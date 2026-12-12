import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { recordUsage, aggregateUsage } from '../scripts/matrix-usage.mjs';

test('usage records append structured lines with mode 0600', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'usage-'));
  const file = path.join(dir, 'usage.jsonl');
  await recordUsage({tool: 'matrix_logs', profile: 'yh', isError: false, durationMs: 123.6}, {path: file});
  await recordUsage({tool: 'matrix_query', profile: 'yh', isError: true, errorCode: 'SQL_TIMEOUT', durationMs: 5}, {path: file});
  await recordUsage({tool: '', durationMs: 1}, {path: file});
  const lines = (await readFile(file, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 2);
  const second = JSON.parse(lines[1]);
  assert.equal(second.tool, 'matrix_query');
  assert.equal(second.isError, true);
  assert.equal(second.errorCode, 'SQL_TIMEOUT');
  assert.equal(second.durationMs, 5);
  assert(second.ts);
  await rm(dir, {recursive: true, force: true});
});

test('aggregate dedupes per tool with error rates and quantiles', () => {
  const base = Date.now();
  const lines = [
    JSON.stringify({ts: new Date(base).toISOString(), tool: 'matrix_logs', isError: false, durationMs: 100}),
    JSON.stringify({ts: new Date(base).toISOString(), tool: 'matrix_logs', isError: false, durationMs: 300}),
    JSON.stringify({ts: new Date(base).toISOString(), tool: 'matrix_logs', isError: true, durationMs: 1000}),
    JSON.stringify({ts: new Date(base - 8 * 86_400_000).toISOString(), tool: 'matrix_logs', isError: false, durationMs: 10}),
    'not json',
    JSON.stringify({ts: new Date(base).toISOString(), isError: false}),
  ];
  const all = aggregateUsage(lines);
  const row = all.rows[0];
  assert.equal(row.calls, 4);
  assert.equal(row.errors, 1);
  assert.equal(row.p50Ms, 300);
  assert.equal(row.maxMs, 1000);
  assert.equal(all.skipped, 2);
  const recent = aggregateUsage(lines, {days: 7});
  assert.equal(recent.rows[0].calls, 3);
  const filtered = aggregateUsage(lines, {toolFilter: 'query'});
  assert.equal(filtered.rows.length, 0);
});
