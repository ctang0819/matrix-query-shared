import { HBOS_MQ_INSTANCE } from "./matrix-hbos-ops.mjs";
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { authenticationCacheIdentity } from './matrix-session-cache.mjs';
import path from 'node:path';
import { HBOS_TEST } from './matrix-hbos-scope.mjs';
import { FYGS_PRODUCTION_A } from './matrix-fygs-scope.mjs';
import { TD_SQL, TD_PROXY } from './matrix-td.mjs';

const run = promisify(execFile);
const definitions = {
  hnxk: ['湖南胸科', undefined, 'RocketMQ A / B（按 Topic、Key、消息 ID）'], wz: ['万载'], zy: ['浙一'],
  yh: ['余杭一院', 'yhyy / yhyy-clusterb', 'yhyy / yhyy-clusterb', 'yhyy / yhyy-clusterb'],
  hbos: ['HBOS 测试', HBOS_TEST.envCode, HBOS_MQ_INSTANCE, HBOS_TEST.envName], fygs: ['富阳骨伤', 'fygs-prd', 'fygs-prd', 'fygs-prd / fygs-prd-clusterb'],
  td: ['同德医院', 'apps / apps-clusterb', 'middleware / middleware-clusterb / cfdata', 'apps / apps-clusterb'],
};
export const fixedTargets = { hbos: HBOS_TEST, fygs: FYGS_PRODUCTION_A, td: { ...TD_SQL, proxy: TD_PROXY } };
export function effectiveProfile(profile) {
  return { ...profile, ...fixedTargets[profile.id] };
}
export function bindings(slots) {
  return Object.fromEntries(Object.keys(definitions).map(slot => [slot, fixedTargets[slot] ? slot : slots[slot] ?? slot]));
}
export async function pluginInventory(slots) {
  let installed;
  try { installed = JSON.parse((await run('codex', ['plugin', 'list', '--json'], { timeout: 4000 })).stdout).installed; } catch {}
  return Object.entries(bindings(slots)).map(([slot, profileId]) => {
    const [label, logs, mq, trace] = definitions[slot];
    const name = 'matrix-query-' + slot;
    const plugin = installed?.find(item => item.name === name && item.marketplaceName === (slot === 'zy' ? 'matrix-local' : 'personal'));
    return { slot, profileId, label, name, fixed: Boolean(fixedTargets[slot]), version: plugin?.version,
      state: !installed ? '未知' : !plugin ? '未安装' : plugin.enabled ? '已启用' : '已停用',
      capabilities: { data: true, logs, mq, trace } };
  });
}
async function readCacheEntries(cacheDir, file) {
  const shardDir = path.join(cacheDir, path.basename(file, path.extname(file)) + '.d');
  const entries = {};
  let found = false;
  for (const type of ['instances', 'databases', 'tables', 'fields']) {
    try {
      Object.assign(entries, JSON.parse(await readFile(path.join(shardDir, type + '.json'), 'utf8')));
      found = true;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }
  if (!found) {
    try { Object.assign(entries, JSON.parse(await readFile(file, 'utf8'))); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  }
  return entries;
}

export async function cacheInventory(profile) {
  const file = path.join(profile.cacheDir || '', 'matrix-metadata-cache.json');
  const shardDir = path.join(profile.cacheDir || '', 'matrix-metadata-cache.d');
  const summary = { state: '尚未建立', file, shardDir, updatedAt: 0, instances: 0, databases: 0, covered: 0, tables: 0, fieldTables: 0, rows: [] };
  if (!profile.cacheDir) return summary;
  try {
    const entries = await readCacheEntries(profile.cacheDir, file);
    const key = (...parts) => parts.map(encodeURIComponent).join(':');
    const identity = createHash('sha256').update(authenticationCacheIdentity({
      baseUrl: profile.baseUrl, profileId: profile.id, ...profile.credentials, proxy: profile.proxy,
    })).digest('hex');
    const prefix = key('v2', 'instances', profile.baseUrl, identity, profile.envCode, profile.clusterProperty || 'mysql', true);
    for (const item of entries[prefix]?.value ?? []) {
      const id = item.InstanceId ?? item.id;
      const entry = entries[key('v2', 'databases', profile.baseUrl, identity, id, true)];
      const row = { id, name: item.InstanceName ?? item.name ?? String(id), databases: entry ? 0 : null, covered: 0, tables: 0 };
      summary.updatedAt = Math.max(summary.updatedAt, entries[prefix].updatedAt || 0, entry?.updatedAt || 0);
      for (const db of entry?.value ?? []) {
        const name = typeof db === 'string' ? db : db.dbCode;
        if (!name) continue;
        row.databases++;
        const t = entries[key('v2', 'tables', profile.baseUrl, identity, id, name)];
        if (Array.isArray(t?.value)) { row.covered++; row.tables += t.value.length; summary.updatedAt = Math.max(summary.updatedAt, t.updatedAt || 0); }
      }
      summary.rows.push(row); summary.databases += row.databases ?? 0; summary.covered += row.covered; summary.tables += row.tables;
    }
    summary.instances = summary.rows.length;
    summary.fieldTables = Object.keys(entries).filter(k => k.startsWith(key('v2', 'fields', profile.baseUrl, identity) + ':')).length;
    if (summary.rows.length) summary.state = summary.rows.every(r => r.databases === r.covered) ? '库表已缓存' : '部分缓存';
    else if (Object.keys(entries).some(k => k.startsWith(key('v2', 'instances', profile.baseUrl) + ':'))) summary.state = '当前账号或环境尚未缓存';
    else if (Object.keys(entries).length) summary.state = '旧版缓存需刷新';
  } catch (error) { if (error.code !== 'ENOENT') summary.state = '缓存读取失败'; }
  return summary;
}
