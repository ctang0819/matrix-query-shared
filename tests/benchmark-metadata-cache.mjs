// Reproducible offline cache benchmark. Never uses a Matrix endpoint or credentials.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createMetadataCache } from '../scripts/matrix-metadata-cache.mjs';

const dir = await mkdtemp(path.join(tmpdir(), 'matrix-cache-benchmark-'));
try {
  const count = 100;
  const rowsPerTableList = 200;
  let networkCalls = 0;
  const payload = Array.from({ length: rowsPerTableList }, (_, i) => `table_${i}`);
  const client = {
    baseUrl: 'https://fixture.invalid', cacheIdentity: 'benchmark-fixture',
    listTables: async () => { networkCalls++; return payload; },
  };
  const cache = createMetadataCache({ filePath: path.join(dir, 'cache.json'), flushDelayMs: 10000 });
  const start = performance.now();
  await Promise.all(Array.from({ length: count }, (_, i) => cache.listCachedTables(client, 1, `db_${i}`)));
  await cache.flushMetadataCache();
  const coldMs = performance.now() - start;
  const beforeHotCalls = networkCalls;
  const hotTimes = [];
  for (let i = 0; i < count; i++) {
    const begin = performance.now();
    await cache.listCachedTables(client, 1, `db_${i}`);
    hotTimes.push(performance.now() - begin);
  }
  const snapshots = {};
  const beforeBaseline = performance.now();
  for (let i = 0; i < count; i++) {
    snapshots[`db_${i}`] = { value: payload, updatedAt: Date.now() };
    await writeFile(path.join(dir, 'baseline.json'), JSON.stringify(snapshots, null, 2));
  }
  const baselinePersistenceMs = performance.now() - beforeBaseline;
  hotTimes.sort((a, b) => a - b);
  const stats = cache.getMetrics();
  assert.equal(stats.writes, 1);
  assert.equal(networkCalls - beforeHotCalls, 0);
  console.log(JSON.stringify({
    fixture: { databaseLists: count, tableNamesPerList: rowsPerTableList },
    coldMs: Number(coldMs.toFixed(3)),
    hotP50Ms: Number(hotTimes[Math.floor(hotTimes.length * .5)].toFixed(3)),
    hotP95Ms: Number(hotTimes[Math.floor(hotTimes.length * .95)].toFixed(3)),
    coldBackendCalls: beforeHotCalls, hotBackendCalls: networkCalls - beforeHotCalls,
    persistence: { batchedWrites: stats.writes, legacyStrategyWrites: count, legacyStrategyMs: Number(baselinePersistenceMs.toFixed(3)) },
    note: 'Offline fixture; legacy persistence strategy comparison, not a production latency measurement.',
  }, null, 2));
} finally { await rm(dir, { recursive: true, force: true }); }
