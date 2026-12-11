import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMetadataCache } from '../scripts/matrix-metadata-cache.mjs';

const shardDirFor = filePath => path.join(path.dirname(filePath), path.basename(filePath, path.extname(filePath)) + '.d');
async function readEntries(filePath) {
  const dir = shardDirFor(filePath);
  const entries = {};
  let found = false;
  for (const type of ['envs', 'instances', 'databases', 'tables', 'fields']) {
    try { Object.assign(entries, JSON.parse(await readFile(path.join(dir, type + '.json'), 'utf8'))); found = true; }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  }
  if (!found) {
    try { Object.assign(entries, JSON.parse(await readFile(filePath, 'utf8'))); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return entries;
}
async function fixture(t, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'matrix-metadata-test-'));
  const filePath = path.join(dir, 'metadata.json');
  const cache = createMetadataCache({ filePath, flushDelayMs: 10000, ...options });
  t.after(async () => { await cache.flushMetadataCache(); await rm(dir, { recursive: true, force: true }); });
  return { cache, dir, filePath };
}
const endpoint = 'https://fixture.invalid';
function client(identity = 'hospital-a:alice') {
  return {
    baseUrl: endpoint, cacheIdentity: identity,
    listEnvironments: async () => [{ envCode: 'A' }, { envCode: 'B' }],
    listInstances: async ({ envCode }) => envCode === 'A' ? [{ InstanceId: 1, InstanceName: 'HIS A' }] : [{ InstanceId: 2, InstanceName: 'HIS B' }],
    listDatabasesWithSplit: async () => ['orders'],
    listTables: async () => ['patient_order', 'patientorder', 'patient-order'],
    listColumns: async () => [{ name: 'id' }],
  };
}

test('cache search preserves physical table names when fuzzy keys collide', async t => {
  const { cache } = await fixture(t);
  const c = client();
  await cache.listCachedInstances(c, { envCode: 'A', clusterProperty: 'mysql' });
  await cache.listCachedTables(c, 1, 'orders');
  const fuzzy = await cache.searchCachedTables(c, 'patientorder', { envCode: 'A', clusterProperty: 'mysql', limit: 2 });
  assert.deepEqual(fuzzy.matches.map(x => x.tableCode), ['patientorder', 'patient_order']);
  assert.equal(fuzzy.total, 3);
  assert.equal(fuzzy.coverage.truncated, true);
  assert.equal(fuzzy.coverage.complete, false);
  const exact = await cache.searchCachedTables(c, 'patient_order', { matchMode: 'exact' });
  assert.deepEqual(exact.matches.map(x => x.tableCode), ['patient_order']);
});

test('cache search intersects environment, multiple instance names and explicit allowlist', async t => {
  const { cache } = await fixture(t);
  const c = client();
  await Promise.all(['A', 'B'].map(envCode => cache.listCachedInstances(c, { envCode, clusterProperty: 'mysql' })));
  await Promise.all([1, 2].map(id => cache.listCachedTables(c, id, 'orders')));
  const a = await cache.searchCachedTables(c, 'patientorder', { envCode: 'A', instanceNames: ['HIS A', 'HIS B'], allowedInstanceIds: [1, 2], matchMode: 'exact' });
  assert.deepEqual(a.matches.map(x => x.instanceId), [1]);
  const conflict = await cache.searchCachedTables(c, 'patientorder', { envCode: 'A', instanceNames: ['HIS B'], allowedInstanceIds: [2] });
  assert.equal(conflict.total, 0);
  const unknown = await cache.searchCachedTables(c, 'patientorder', { envCode: 'C' });
  assert.equal(unknown.total, 0);
  assert.equal(unknown.coverage.reason, 'environment_membership_not_cached');
  const emptyScope = await cache.searchCachedTables(c, 'patientorder', { allowedInstanceIds: [] });
  assert.equal(emptyScope.total, 0);
});

test('metadata does not cross account identity or import unscoped legacy caches', async t => {
  const { cache, filePath } = await fixture(t);
  const a = client(), b = client('hospital-a:bob');
  let calls = 0;
  b.listTables = async () => { calls++; return ['permitted']; };
  await cache.listCachedTables(a, 1, 'orders');
  assert.deepEqual(await cache.findCachedTables(b, 'patient'), []);
  assert.deepEqual(await cache.listCachedTables(b, 1, 'orders'), ['permitted']);
  assert.equal(calls, 1);
  await cache.flushMetadataCache();
  const reopened = createMetadataCache({ filePath });
  assert.equal((await reopened.findCachedTables(client(), 'patient')).length, 3);
  assert.equal((await reopened.findCachedTables(client('another-hospital:alice'), 'patient')).length, 0);
  await writeFile(filePath, JSON.stringify({ ['tables:' + encodeURIComponent(endpoint) + ':1:orders']: { updatedAt: Date.now(), value: ['legacy_secret'] } }));
  const legacy = createMetadataCache({ filePath });
  assert.deepEqual(await legacy.findCachedTables(a, 'legacy_secret'), []);
});

test('simultaneous cache misses share one load and batches persist atomically', async t => {
  const { cache, filePath, dir } = await fixture(t);
  const c = client();
  let calls = 0;
  c.listTables = async (_id, db) => { calls++; return [db]; };
  const values = await Promise.all(Array.from({ length: 25 }, () => cache.listCachedTables(c, 1, 'same')));
  assert.equal(calls, 1);
  assert(values.every(value => value[0] === 'same'));
  await Promise.all(Array.from({ length: 20 }, (_, i) => cache.listCachedTables(c, 1, 'db' + i)));
  assert.equal(cache.getMetrics().writes, 0);
  await cache.flushMetadataCache();
  assert.equal(cache.getMetrics().writes, 1);
  assert.equal(Object.keys(await readEntries(filePath)).length, 21);
  assert.deepEqual((await readdir(dir)).sort(), ['metadata.d']);
});

test('clear invalidates old in-flight writes without deleting newer shared loads', async t => {
  const { cache, filePath } = await fixture(t);
  const c = client();
  let finishOld, finishNew, calls = 0;
  c.listTables = () => { calls++; return new Promise(resolve => { if (calls === 1) finishOld = resolve; else finishNew = resolve; }); };
  const old = cache.listCachedTables(c, 1, 'orders');
  while (!finishOld) await new Promise(resolve => setImmediate(resolve));
  await cache.clearMetadataCache();
  const current = cache.listCachedTables(c, 1, 'orders');
  while (!finishNew) await new Promise(resolve => setImmediate(resolve));
  finishOld(['old']);
  await old;
  const another = cache.listCachedTables(c, 1, 'orders');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  finishNew(['fresh']);
  assert.deepEqual(await current, ['fresh']);
  assert.deepEqual(await another, ['fresh']);
  await cache.flushMetadataCache();
  const stored = Object.values(await readEntries(filePath));
  assert.deepEqual(stored.map(x => x.value), [['fresh']]);
});

test('search index expires without a cache generation change', async t => {
  const original = process.env.MATRIX_CACHE_TABLES_TTL_HOURS;
  process.env.MATRIX_CACHE_TABLES_TTL_HOURS = '0.001';
  t.after(() => { if (original === undefined) delete process.env.MATRIX_CACHE_TABLES_TTL_HOURS; else process.env.MATRIX_CACHE_TABLES_TTL_HOURS = original; });
  let clock = 100000;
  const { cache } = await fixture(t, { now: () => clock });
  const c = client();
  await cache.listCachedTables(c, 1, 'orders');
  assert.equal((await cache.findCachedTables(c, 'patient')).length, 3);
  clock += 4000;
  assert.equal((await cache.findCachedTables(c, 'patient')).length, 0);
});

test('metadata prewarm scans requested instances and flushes once at completion', async t => {
  const { cache } = await fixture(t);
  const c = client();
  const result = await cache.warmMetadataCache(c, { envCode: 'A', clusterProperty: 'mysql', includeTables: true });
  assert.equal(result.instances, 1);
  assert.equal(result.databases, 1);
  assert.equal(result.tables, 3);
  assert.equal(cache.getMetrics().writes, 1);
});

test('legacy aggregate cache migrates into type shards', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'matrix-metadata-migrate-'));
  const filePath = path.join(dir, 'matrix-metadata-cache.json');
  const c = client();
  const identity = createHash('sha256').update('hospital-a:alice').digest('hex');
  const key = (...parts) => parts.map(encodeURIComponent).join(':');
  const updatedAt = Date.now();
  await writeFile(filePath, JSON.stringify({
    [key('v2', 'instances', endpoint, identity, 'A', 'mysql', true)]: {
      updatedAt, value: [{ InstanceId: 1, InstanceName: 'HIS A' }],
    },
    [key('v2', 'tables', endpoint, identity, 1, 'orders')]: {
      updatedAt, value: ['patient_order'],
    },
  }));
  const cache = createMetadataCache({ filePath, flushDelayMs: 10000 });
  t.after(async () => { await cache.flushMetadataCache(); await rm(dir, { recursive: true, force: true }); });
  const found = await cache.findCachedTables(c, 'patient');
  assert.deepEqual(found.map(x => x.tableCode), ['patient_order']);
  const shards = await readdir(shardDirFor(filePath));
  assert(shards.includes('instances.json'));
  assert(shards.includes('tables.json'));
  assert(shards.includes('meta.json'));
});

test('newer legacy writes are merged after migration', async t => {
  const { cache, filePath } = await fixture(t);
  const c = client();
  await cache.listCachedTables(c, 1, 'dbA');
  await cache.flushMetadataCache();
  const identity = createHash('sha256').update('hospital-a:alice').digest('hex');
  const key = (...parts) => parts.map(encodeURIComponent).join(':');
  await writeFile(filePath, JSON.stringify({
    [key('v2', 'tables', endpoint, identity, 1, 'dbB')]: {
      updatedAt: Date.now() + 1000, value: ['legacy_table'],
    },
  }));
  const reopened = createMetadataCache({ filePath });
  const found = await reopened.findCachedTables(c, 'legacy');
  assert.deepEqual(found.map(x => x.tableCode), ['legacy_table']);
});

test('sharded writes merge concurrent process updates', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'matrix-metadata-merge-'));
  const filePath = path.join(dir, 'matrix-metadata-cache.json');
  const first = createMetadataCache({ filePath, flushDelayMs: 10000 });
  const second = createMetadataCache({ filePath, flushDelayMs: 10000 });
  t.after(async () => {
    await first.flushMetadataCache();
    await second.flushMetadataCache();
    await rm(dir, { recursive: true, force: true });
  });
  const c = client();
  c.listTables = async (_id, db) => [db];
  await first.listCachedTables(c, 1, 'dbA');
  await second.listCachedTables(c, 1, 'dbB');
  await first.flushMetadataCache();
  await second.flushMetadataCache();
  const reopened = createMetadataCache({ filePath });
  const found = await reopened.findCachedTables(c, 'db');
  assert.deepEqual(found.map(x => x.tableCode).sort(), ['dbA', 'dbB']);
});

test('configuration inventory recognizes the account-scoped cache format', async t => {
  const { cacheInventory } = await import('../scripts/config-ui-inventory.mjs');
  const { authenticationCacheIdentity } = await import('../scripts/matrix-session-cache.mjs');
  const dir = await mkdtemp(path.join(tmpdir(), 'matrix-inventory-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = { id: 'fixture', baseUrl: endpoint, envCode: 'A', clusterProperty: 'mysql', cacheDir: dir, credentials: { username: 'alice', password: 'fixture-only' } };
  const c = client();
  delete c.cacheIdentity;
  c.authCacheIdentity = authenticationCacheIdentity({ baseUrl: profile.baseUrl, profileId: profile.id, ...profile.credentials });
  const cache = createMetadataCache({ filePath: path.join(dir, 'matrix-metadata-cache.json'), flushDelayMs: 10000 });
  await cache.listCachedInstances(c, { envCode: 'A', clusterProperty: 'mysql' });
  await cache.listCachedDatabases(c, { instanceId: 1 });
  await cache.listCachedTables(c, 1, 'orders');
  await cache.flushMetadataCache();
  const inventory = await cacheInventory(profile);
  assert.equal(inventory.state, '库表已缓存');
  assert.equal(inventory.tables, 3);
  assert.equal(inventory.instances, 1);
  const other = await cacheInventory({ ...profile, credentials: { username: 'bob', password: 'fixture-only' } });
  assert.equal(other.instances, 0);
});
