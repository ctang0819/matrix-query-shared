import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { KIND_OF, OPERATIONS, ROUTED } from '../scripts/matrix-operations.mjs';

// The routing classes used to be inferred from strings in three different files.
// This freezes the pre-table rules so the table can only be trusted if it
// reproduces them exactly.
const POD_OPERATIONS = new Set(['pod_connect', 'pod_arthas_check', 'pod_login']);
const SQL_OPERATION = /^(envs|instances|databases|tables|fields|query|find_|locate_|inspect_|describe_|warm_|clear_)/;

function legacyFlags(operation) {
  return {
    sql: SQL_OPERATION.test(operation),
    mq: operation.startsWith('mq_'),
    trace: operation === 'trace' || operation === 'trace_envs',
    podAccess: operation.startsWith('arthas_') || POD_OPERATIONS.has(operation),
    pods: operation === 'monitor_pods',
    monitor: operation.startsWith('monitor_'),
    logsLike: operation === 'logs' || operation === 'log_stores',
  };
}

const KIND_TO_FLAG = {
  sql: 'sql', mq: 'mq', trace: 'trace', pod: 'podAccess', monitor: 'monitor', logs: 'logsLike',
};

test('every operation keeps the routing class the string rules produced', () => {
  const mismatches = [];
  for (const operation of Object.keys(OPERATIONS)) {
    const legacy = legacyFlags(operation);
    const entry = OPERATIONS[operation];
    const expectedKind = Object.entries(KIND_TO_FLAG).find(([, flag]) => legacy[flag])?.[0];
    const actualKind = entry.kind === 'meta' || entry.kind === 'deployment' || entry.kind === 'diagnosis'
      ? undefined : entry.kind;
    const expected = expectedKind ?? actualKind;
    if (expected !== actualKind) mismatches.push({operation, expected, actual: actualKind, legacy});
    if (Boolean(entry.pods) !== legacy.pods) mismatches.push({operation, podsFlag: legacy.pods, table: Boolean(entry.pods)});
  }
  assert.deepEqual(mismatches, []);
});

test('the table covers every suffix the hospital runtime actually registers', async () => {
  const catalog = JSON.parse(await readFile(fileURLToPath(new URL('../scripts/matrix-unified-catalog.json', import.meta.url)), 'utf8'));
  const suffixes = new Set();
  for (const routes of Object.values(catalog)) for (const [suffix] of routes) suffixes.add(suffix);
  const missing = [...suffixes].filter(suffix => !Object.hasOwn(OPERATIONS, suffix)).sort();
  assert.deepEqual(missing, [], `catalog exposes operations the table does not describe: ${missing.join(', ')}`);
  assert(suffixes.size > 40, 'catalog is expected to describe the full routed surface');
});

test('everything the catalog exposes stays routable', async () => {
  const catalog = JSON.parse(await readFile(fileURLToPath(new URL('../scripts/matrix-unified-catalog.json', import.meta.url)), 'utf8'));
  const suffixes = new Set();
  for (const routes of Object.values(catalog)) for (const [suffix] of routes) suffixes.add(suffix);
  const unrouted = [...suffixes].filter(suffix => !ROUTED.includes(suffix));
  assert.deepEqual(unrouted, [], `routed surface would shrink: ${unrouted.join(', ')}`);
});

test('unknown operations degrade to meta instead of guessing a class', () => {
  assert.equal(KIND_OF('some_future_operation'), 'meta');
  assert.equal(KIND_OF('logs'), 'logs');
  assert.equal(KIND_OF('monitor_pods'), 'monitor');
});

test('aliases map legacy child tool names back to their suffix', async () => {
  const { ALIASES } = await import('../scripts/matrix-operations.mjs');
  assert.equal(ALIASES.hnxk_mq_topics, 'mq_topics');
  assert.equal(ALIASES.hnxk_mq_message_detail, 'mq_message');
  for (const [alias, suffix] of Object.entries(ALIASES)) {
    assert(OPERATIONS[alias] === undefined, `${alias} must not also be a suffix`);
    assert(OPERATIONS[suffix], `${alias} points at unknown suffix ${suffix}`);
  }
});