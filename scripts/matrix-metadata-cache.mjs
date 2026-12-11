import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { METADATA_CACHE_PATH } from "./matrix-cache-paths.mjs";

const METADATA_CONCURRENCY = 4;
const CACHE_VERSION = "v2";
const SHARD_TYPES = ["envs", "instances", "databases", "tables", "fields"];
const CACHE_LOCK_TIMEOUT_MS = 1500;
const CACHE_LOCK_STALE_MS = 30000;

function getCacheType(type) {
  if (type === "databases") return "databases";
  if (type === "tables" || type === "fields") return "tables";
  return "instances";
}
function isCacheEnabled(type) {
  return process.env[`MATRIX_CACHE_${getCacheType(type).toUpperCase()}_ENABLED`] !== "false";
}
function getTtlMs(type = "instances") {
  const raw = process.env[`MATRIX_CACHE_${getCacheType(type).toUpperCase()}_TTL_HOURS`]
    ?? process.env.MATRIX_METADATA_CACHE_TTL_HOURS;
  if (!raw || /^(0|never|infinite)$/i.test(raw)) return Infinity;
  const hours = Number(raw);
  return Number.isFinite(hours) && hours > 0 ? hours * 3600000 : Infinity;
}
function makeCacheKey(parts) {
  return parts.map(part => encodeURIComponent(String(part ?? ""))).join(":");
}
function parseCacheKey(key) {
  try { return key.split(":").map(decodeURIComponent); } catch { return []; }
}
function normalizeName(value) {
  return String(value ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");
}
function normalizeIdentifier(value) {
  return String(value ?? "").trim().toLowerCase();
}
function rankMatch(value, keyword) {
  if (!keyword) return 0;
  if (value === keyword) return 100;
  if (value.endsWith(keyword)) return 90;
  if (value.startsWith(keyword)) return 80;
  if (value.includes(keyword)) return 60;
  return -1;
}
function matchesInstancePattern(instance, patterns = []) {
  if (!patterns.length) return true;
  const name = normalizeName(instance.InstanceName || instance.name);
  const id = String(instance.InstanceId ?? instance.id ?? "");
  return patterns.some(pattern => id === String(pattern) || name.includes(normalizeName(pattern)));
}
async function mapWithConcurrency(items, mapper, concurrency = METADATA_CONCURRENCY) {
  const results = new Array(items.length);
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) { const i = index++; results[i] = await mapper(items[i], i); }
  }));
  return results;
}
function sanitizeCache(cache) {
  return Object.fromEntries(Object.entries(cache || {}).filter(([key, entry]) => {
    const [version, type] = parseCacheKey(key);
    return version === CACHE_VERSION && ["envs", "instances", "databases", "tables", "fields"].includes(type)
      && Array.isArray(entry?.value) && Number.isFinite(entry?.updatedAt);
  }));
}
function cacheTypeOfKey(key) {
  return parseCacheKey(key)[1];
}
function shardDirectory(filePath) {
  return path.join(path.dirname(filePath), `${path.basename(filePath, path.extname(filePath))}.d`);
}
function mergeEntries(current, incoming) {
  const merged = {...current};
  for (const [key, entry] of Object.entries(incoming)) {
    const existing = merged[key];
    if (!existing || (entry.updatedAt || 0) >= (existing.updatedAt || 0)) merged[key] = entry;
  }
  return merged;
}
async function readJson(filePath) {
  try { return JSON.parse(await readFile(filePath, "utf8")); }
  catch (error) { if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw error; }
}
async function atomicWrite(filePath, value) {
  const serialized = JSON.stringify(value) + "\n";
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, serialized, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, filePath);
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
  return Buffer.byteLength(serialized);
}
async function withLock(lockPath, run) {
  const started = Date.now();
  for (;;) {
    let handle;
    try {
      handle = await open(lockPath, "wx", 0o600);
      await handle.close();
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > CACHE_LOCK_STALE_MS) { await unlink(lockPath); continue; }
      } catch {}
      if (Date.now() - started > CACHE_LOCK_TIMEOUT_MS) throw new Error("metadata cache lock timeout");
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  }
  try { return await run(); }
  finally { await unlink(lockPath).catch(() => {}); }
}

/** Isolated stores enable fixture tests without accessing real metadata or credentials. */
export function createMetadataCache({ filePath = METADATA_CACHE_PATH, shardDir = shardDirectory(filePath), flushDelayMs = 20, now = Date.now } = {}) {
  const metaPath = path.join(shardDir, "meta.json");
  const shardPath = type => path.join(shardDir, `${type}.json`);
  const shards = new Map();
  let migrationPromise;
  let epoch = 0;
  let generation = 0;
  let timer;
  let writeQueue = Promise.resolve();
  const inFlightLoads = new Map();
  const anonymousClients = new WeakMap();
  const searchIndexes = new Map();
  const metrics = { hits: 0, misses: 0, sharedLoads: 0, writes: 0, writtenBytes: 0, shardLoads: 0 };

  function identityFor(client) {
    // Anonymous/legacy caches cannot establish the account that discovered the metadata.
    const identity = client.cacheIdentity || client.authCacheIdentity;
    if (identity) return createHash("sha256").update(String(identity)).digest("hex");
    if (!anonymousClients.has(client)) anonymousClients.set(client, randomUUID());
    return `anonymous-${anonymousClients.get(client)}`;
  }
  function keyFor(type, client, ...parts) {
    return makeCacheKey([CACHE_VERSION, type, client.baseUrl, identityFor(client), ...parts]);
  }
  function fresh(entry, type) {
    return isCacheEnabled(type) && entry && now() - entry.updatedAt <= getTtlMs(type);
  }
  async function ensureShardDir() {
    await mkdir(shardDir, { recursive: true, mode: 0o700 });
    await chmod(shardDir, 0o700).catch(() => {});
  }
  async function readShard(type) {
    return sanitizeCache(await readJson(shardPath(type)) || {});
  }
  async function writeShard(type, entries, { replace = false } = {}) {
    await ensureShardDir();
    const file = shardPath(type);
    return withLock(`${file}.lock`, async () => {
      const merged = replace ? {...entries} : mergeEntries(await readShard(type), entries);
      const bytes = await atomicWrite(file, sanitizeCache(merged));
      const shard = shards.get(type);
      if (shard) {
        for (const [key, entry] of Object.entries(merged)) {
          const existing = shard.cache[key];
          if (!existing || (entry.updatedAt || 0) >= (existing.updatedAt || 0)) shard.cache[key] = entry;
        }
      }
      return bytes;
    });
  }
  async function ensureMigrated() {
    if (!migrationPromise) {
      migrationPromise = (async () => {
        await ensureShardDir();
        const meta = await readJson(metaPath);
        let legacyStat = null;
        try { legacyStat = await stat(filePath); } catch {}
        if (meta && (!legacyStat || (meta.legacyMtime ?? 0) >= legacyStat.mtimeMs)) return;
        const legacy = sanitizeCache(await readJson(filePath) || {});
        const groups = Object.fromEntries(SHARD_TYPES.map(type => [type, {}]));
        for (const [key, entry] of Object.entries(legacy)) {
          const type = cacheTypeOfKey(key);
          if (groups[type]) groups[type][key] = entry;
        }
        for (const type of SHARD_TYPES) {
          await writeShard(type, groups[type], { replace: !meta });
        }
        await atomicWrite(metaPath, {
          version: 3,
          migratedAt: new Date().toISOString(),
          legacyMtime: legacyStat?.mtimeMs ?? 0,
        });
      })();
    }
    return migrationPromise;
  }
  async function memoryForType(type) {
    if (!SHARD_TYPES.includes(type)) return {};
    if (!shards.has(type)) shards.set(type, { cache: {}, loaded: null, dirty: false });
    const shard = shards.get(type);
    if (!shard.loaded) {
      shard.loaded = (async () => {
        await ensureMigrated();
        shard.cache = await readShard(type);
        metrics.shardLoads++;
        return shard.cache;
      })().catch(error => { shard.loaded = null; throw error; });
    }
    return shard.loaded;
  }
  function scheduleWrite() {
    if (timer) return;
    timer = setTimeout(() => { void flushMetadataCache().catch(() => {}); }, flushDelayMs);
  }
  async function flushMetadataCache() {
    clearTimeout(timer);
    timer = undefined;
    const batchEpoch = epoch;
    const dirty = [...shards].filter(([, shard]) => shard.dirty).map(([type]) => type);
    if (!dirty.length) { await writeQueue; return; }
    writeQueue = writeQueue.catch(() => {}).then(async () => {
      if (batchEpoch !== epoch) return;
      let bytes = 0;
      let wrote = false;
      for (const type of dirty) {
        const shard = shards.get(type);
        if (!shard?.dirty) continue;
        shard.dirty = false;
        try {
          bytes += await writeShard(type, {...shard.cache});
          wrote = true;
        } catch (error) {
          shard.dirty = true;
          throw error;
        }
      }
      if (wrote) { metrics.writes++; metrics.writtenBytes += bytes; }
    });
    await writeQueue;
  }
  async function getOrSet(key, loader, options = {}) {
    const cacheType = options.cacheType || "instances";
    if (!isCacheEnabled(cacheType)) return loader();
    const type = cacheTypeOfKey(key);
    const cache = await memoryForType(type);
    const expectedEpoch = epoch;
    if (!options.refresh && fresh(cache[key], type)) { metrics.hits++; return cache[key].value; }
    if (inFlightLoads.has(key)) { metrics.sharedLoads++; return inFlightLoads.get(key); }
    metrics.misses++;
    const promise = Promise.resolve().then(loader).then(value => {
      if (!Array.isArray(value)) throw new Error(`Invalid ${cacheType} metadata response: expected an array.`);
      if (expectedEpoch === epoch) {
        cache[key] = { updatedAt: now(), value };
        generation++;
        shards.get(type).dirty = true;
        scheduleWrite();
      }
      return value;
    }).finally(() => { if (inFlightLoads.get(key) === promise) inFlightLoads.delete(key); });
    inFlightLoads.set(key, promise);
    return promise;
  }
  async function clearMetadataCache() {
    epoch++;
    generation++;
    clearTimeout(timer);
    timer = undefined;
    inFlightLoads.clear();
    searchIndexes.clear();
    for (const shard of shards.values()) {
      shard.cache = {};
      shard.loaded = Promise.resolve(shard.cache);
      shard.dirty = false;
    }
    writeQueue = writeQueue.catch(() => {}).then(async () => {
      await ensureShardDir();
      for (const type of SHARD_TYPES) await writeShard(type, {}, { replace: true });
      await atomicWrite(metaPath, {
        version: 3,
        clearedAt: new Date().toISOString(),
        legacyMtime: Number.MAX_SAFE_INTEGER,
      });
    });
    await writeQueue;
  }
  function listCachedEnvironments(client, options = {}) {
    return getOrSet(keyFor("envs", client), () => client.listEnvironments(), { ...options, cacheType: "instances" });
  }
  function listCachedInstances(client, options = {}) {
    return getOrSet(keyFor("instances", client, options.envCode, options.clusterProperty, options.needFilter ?? true),
      () => client.listInstances({ envCode: options.envCode, clusterProperty: options.clusterProperty, needFilter: options.needFilter }),
      { ...options, cacheType: "instances" });
  }
  function listCachedDatabases(client, options = {}) {
    return getOrSet(keyFor("databases", client, options.instanceId, options.needFilter ?? true),
      () => client.listDatabasesWithSplit({ instanceId: options.instanceId, needFilter: options.needFilter }),
      { ...options, cacheType: "databases" });
  }
  function listCachedTables(client, instanceId, dbCode, options = {}) {
    return getOrSet(keyFor("tables", client, instanceId, dbCode), () => client.listTables(instanceId, dbCode), { ...options, cacheType: "tables" });
  }
  function listCachedFields(client, instanceId, dbCode, tableCode, options = {}) {
    return getOrSet(keyFor("fields", client, instanceId, dbCode, tableCode), () => client.listColumns(instanceId, dbCode, tableCode), { ...options, cacheType: "fields" });
  }
  function tableIndex(cache, client) {
    const identity = identityFor(client);
    const indexKey = makeCacheKey([client.baseUrl, identity]);
    const old = searchIndexes.get(indexKey);
    if (old?.generation === generation && now() <= old.expiresAt) return old;
    const names = new Map(), memberships = new Map(), tables = [];
    let expiresAt = Infinity;
    for (const [key, entry] of Object.entries(cache)) {
      const [version, type, baseUrl, account, ...parts] = parseCacheKey(key);
      if (version !== CACHE_VERSION || baseUrl !== client.baseUrl || account !== identity || !fresh(entry, type)) continue;
      expiresAt = Math.min(expiresAt, entry.updatedAt + getTtlMs(type));
      if (type === "instances") {
        const [envCode, clusterProperty, needFilter] = parts;
        if (needFilter !== "true") continue;
        const scope = makeCacheKey([envCode, clusterProperty]);
        const ids = memberships.get(scope) || new Set();
        for (const instance of entry.value) {
          const id = String(instance.InstanceId ?? instance.id);
          ids.add(id);
          names.set(id, instance.InstanceName || instance.name || id);
        }
        memberships.set(scope, ids);
      } else if (type === "tables") {
        const [instanceId, dbCode] = parts;
        for (const tableCode of entry.value) {
          if (typeof tableCode !== "string" || !tableCode) continue;
          // Preserve each physical identifier; fuzzy names may collide.
          tables.push({ instanceId, dbCode, tableCode, normalized: normalizeName(tableCode), updatedAt: entry.updatedAt });
        }
      }
    }
    const index = { generation, names, memberships, tables, expiresAt };
    searchIndexes.set(indexKey, index);
    return index;
  }
  async function searchCachedTables(client, keyword, options = {}) {
    const emptyCoverage = { source: "cache", complete: false, mayBePartial: true, truncated: false, returned: 0, totalMatches: 0, missing: [], searchedInstanceIds: [] };
    if (!isCacheEnabled("tables")) return { matches: [], total: 0, coverage: { ...emptyCoverage, reason: "cache_disabled" } };
    const [instances, tables] = await Promise.all([memoryForType("instances"), memoryForType("tables")]);
    const index = tableIndex({...instances, ...tables}, client);
    const requestedNames = options.instanceName ? [options.instanceName] : options.instanceNames;
    const names = requestedNames?.map(normalizeIdentifier);
    const id = options.instanceId == null ? null : String(options.instanceId);
    const allowedIds = options.allowedInstanceIds == null ? null : new Set(options.allowedInstanceIds.map(String));
    let envIds = null;
    if (options.envCode || options.clusterProperty) {
      envIds = new Set();
      for (const [scope, ids] of index.memberships) {
        const [envCode, property] = parseCacheKey(scope);
        if ((!options.envCode || options.envCode === envCode) && (!options.clusterProperty || options.clusterProperty === property)) {
          for (const member of ids) envIds.add(member);
        }
      }
    }
    const searched = new Set();
    const missing = requestedNames?.filter(name => ![...index.names.values()].some(value => normalizeIdentifier(value) === normalizeIdentifier(name))) || [];
    const needle = normalizeName(keyword), exactNeedle = normalizeIdentifier(keyword);
    const matches = [];
    for (const table of index.tables) {
      const instanceName = index.names.get(table.instanceId) || table.instanceId;
      if ((id && id !== table.instanceId) || (names && !names.includes(normalizeIdentifier(instanceName)))
        || (allowedIds && !allowedIds.has(table.instanceId)) || (envIds && !envIds.has(table.instanceId))
        || (options.dbCode && options.dbCode !== table.dbCode)) continue;
      searched.add(table.instanceId);
      const exact = normalizeIdentifier(table.tableCode) === exactNeedle;
      const score = options.matchMode === "exact" ? (exact ? 110 : -1) : (exact ? 110 : rankMatch(table.normalized, needle));
      if (score < 0) continue;
      matches.push({ instanceId: Number(table.instanceId) || table.instanceId, instanceName, dbCode: table.dbCode, tableCode: table.tableCode, score });
    }
    matches.sort((a, b) => b.score - a.score || a.dbCode.localeCompare(b.dbCode) || a.tableCode.localeCompare(b.tableCode) || String(a.instanceId).localeCompare(String(b.instanceId)));
    const limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : 100;
    const returned = matches.slice(0, limit).map(({ score, ...match }) => match);
    return { matches: returned, total: matches.length, coverage: { ...emptyCoverage, totalMatches: matches.length, returned: returned.length, truncated: returned.length < matches.length, missing, searchedInstanceIds: [...searched], ...(envIds && !envIds.size ? { reason: "environment_membership_not_cached" } : {}) } };
  }
  async function findCachedTables(client, keyword, options = {}) {
    return (await searchCachedTables(client, keyword, options)).matches;
  }

  async function warmMetadataCache(client, options = {}) {
    const envs = await listCachedEnvironments(client, { refresh: options.refresh });
    const targetEnvCodes = options.envCode
      ? new Set([options.envCode])
      : new Set(envs.map((env) => env.envCode).filter(Boolean));
    const summary = {
      envs: envs.length,
      instances: 0,
      skippedInstances: 0,
      databases: 0,
      tables: 0,
      fields: 0,
      skippedEnvs: 0,
      warmedInstances: [],
    };
    const instancePatterns =
      options.instancePatterns === null
        ? []
        : options.instancePatterns?.length
          ? options.instancePatterns
          : [];

    const selectedEnvs = envs.filter((env) => targetEnvCodes.has(env.envCode));
    summary.skippedEnvs = envs.length - selectedEnvs.length;
    const instanceGroups = await mapWithConcurrency(selectedEnvs, async (env) => {
      const instances = await listCachedInstances(client, {
        envCode: env.envCode,
        clusterProperty: options.clusterProperty,
        refresh: options.refresh,
      });
      const scopedInstances = options.maxInstances ? instances.slice(0, options.maxInstances) : instances;
      const targetInstances = scopedInstances.filter(
        (instance) => matchesInstancePattern(instance, instancePatterns)
      );
      return { scopedInstances, targetInstances };
    });
    const targetInstances = instanceGroups.flatMap(({ scopedInstances, targetInstances: matches }) => {
      summary.instances += matches.length;
      summary.skippedInstances += scopedInstances.length - matches.length;
      return matches;
    });
    summary.warmedInstances = targetInstances.map((instance) => {
      const instanceId = instance.InstanceId || instance.id;
      return { instanceId, instanceName: instance.InstanceName || instance.name || String(instanceId) };
    });

    const databaseGroups = await mapWithConcurrency(targetInstances, async (instance) => {
      const instanceId = instance.InstanceId || instance.id;
      const databases = await listCachedDatabases(client, { instanceId, refresh: options.refresh });
      return {
        instanceId,
        databases: options.maxDatabases ? databases.slice(0, options.maxDatabases) : databases,
      };
    });
    const databaseScopes = databaseGroups.flatMap(({ instanceId, databases }) => {
      summary.databases += databases.length;
      return databases
        .map((database) => ({ instanceId, dbCode: typeof database === "string" ? database : database?.dbCode }))
        .filter(({ dbCode }) => Boolean(dbCode));
    });
    if (!options.includeTables && !options.includeFields) {
      await flushMetadataCache();
      return summary;
    }

    const tableGroups = await mapWithConcurrency(databaseScopes, async ({ instanceId, dbCode }) => ({
      instanceId,
      dbCode,
      tables: await listCachedTables(client, instanceId, dbCode, { refresh: options.refresh }),
    }));
    const tableScopes = tableGroups.flatMap(({ instanceId, dbCode, tables }) => {
      const scopedTables = options.maxTables ? tables.slice(0, options.maxTables) : tables;
      summary.tables += scopedTables.length;
      return scopedTables.map((tableCode) => ({ instanceId, dbCode, tableCode }));
    });
    if (!options.includeFields) {
      await flushMetadataCache();
      return summary;
    }

    const fields = await mapWithConcurrency(tableScopes, ({ instanceId, dbCode, tableCode }) =>
      listCachedFields(client, instanceId, dbCode, tableCode, { refresh: options.refresh })
    );
    summary.fields = fields.reduce((count, columns) => count + columns.length, 0);

    await flushMetadataCache();
    return summary;
  }

  return { listCachedEnvironments, listCachedInstances, listCachedDatabases, listCachedTables, listCachedFields,
    findCachedTables, searchCachedTables, warmMetadataCache, clearMetadataCache, flushMetadataCache,
    getMetrics: () => ({ ...metrics, inFlightLoads: inFlightLoads.size }) };
}
const defaultStore = createMetadataCache();
export const { listCachedEnvironments, listCachedInstances, listCachedDatabases, listCachedTables, listCachedFields,
  findCachedTables, searchCachedTables, warmMetadataCache, clearMetadataCache, flushMetadataCache } = defaultStore;
