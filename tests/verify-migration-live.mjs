// Live verification for the runtime-home migration. Not part of `npm test`
// (offline suite); run explicitly: node tests/verify-migration-live.mjs
//
// Covers: bridge/shim resolution across new, legacy and explicit homes; the
// migrated config; real read-only Matrix calls; concurrent multi-host stress
// sharing one cache; fault injection; permissions; telemetry; secret leakage.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = homedir();
const NEW_HOME = path.join(HOME, '.matrix-query');
const LEGACY = path.join(HOME, '.codex', 'matrix-query-shared');
const QODER_BRIDGE = path.join(HOME, '.qoder', 'plugins', 'cache', 'local', 'matrix-query', '0.1.0', 'scripts', 'launch.mjs');
const CODEX_BRIDGE = fileURLToPath(new URL('../marketplace/plugins/matrix-query/scripts/launch.mjs', import.meta.url));
const DSH_SHIM = path.join(HOME, '.dsh', 'plugins', 'matrix-query', 'unified', 'start-matrix-mcp.sh');
const CONFIG = path.join(NEW_HOME, 'config', 'profiles.json');
const USAGE = path.join(NEW_HOME, 'state', 'usage.jsonl');
const failures = [];
const transcript = [];

function check(condition, message) {
  if (!condition) failures.push(message);
}

async function connect(label, { command, args, env = {} }) {
  const client = new Client({ name: `verify-migration-${label}`, version: '1.0.0' });
  const transport = new StdioClientTransport({
    command, args, stderr: 'pipe',
    env: { ...process.env, ...env },
  });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  await client.connect(transport);
  const close = async () => { await client.close().catch(() => {}); };
  return { label, client, close, stderr: () => stderr };
}

async function call(handle, name, args) {
  const result = await handle.client.callTool({ name, arguments: args });
  const structured = result.structuredContent;
  transcript.push(JSON.stringify(structured ?? result.content));
  return {
    isError: Boolean(result.isError),
    status: structured?.status,
    structured,
  };
}

function expectOk(result, label, allowed = ['ok', 'no_match', 'partial']) {
  check(!result.isError, `${label}: transport error ${JSON.stringify(result.structured?.error ?? {})}`);
  check(allowed.includes(result.status), `${label}: status ${result.status}`);
  return result.structured;
}

function expectRejected(result, label) {
  const rejected = result.isError || result.status === 'error' || result.status === 'invalid_argument';
  check(rejected, `${label}: expected a rejection, got status ${result.status}`);
}

function expectRejectedOrEmpty(result, label) {
  const accepted = result.isError || ['error', 'invalid_argument', 'no_match'].includes(result.status);
  check(accepted, `${label}: expected a rejection or an empty result, got status ${result.status}`);
}

async function discoverySuite(handle) {
  const tools = await handle.client.listTools();
  const names = new Set(tools.tools.map(tool => tool.name));
  for (const name of ['matrix_targets', 'matrix_logs', 'matrix_app_console']) {
    check(names.has(name), `${handle.label}: missing ${name}`);
  }
  check(tools.tools.length === 69, `${handle.label}: expected 69 tools, got ${tools.tools.length}`);
  const result = await call(handle, 'matrix_targets', {});
  check(!result.isError, `${handle.label}: matrix_targets transport error`);
  const targets = result.structured;
  check(targets?.targets?.length === 7, `${handle.label}: expected 7 targets`);
  return targets;
}

async function main() {
  console.log('== home layout ==');
  check(existsSync(path.join(NEW_HOME, '.migrated-from-codex')), 'missing migration marker');
  const homeMode = (await stat(NEW_HOME)).mode & 0o777;
  const configMode = (await stat(CONFIG)).mode & 0o777;
  check(homeMode === 0o700, `MATRIX_HOME mode ${homeMode.toString(8)}`);
  check(configMode === 0o600, `profiles.json mode ${configMode.toString(8)}`);
  const config = JSON.parse(await readFile(CONFIG, 'utf8'));
  check(config.profiles && Object.keys(config.profiles).length === 7, 'expected 7 profiles in migrated config');
  for (const [id, profile] of Object.entries(config.profiles)) {
    check(!profile.cacheDir, `${id}: legacy cacheDir survived migration`);
    check(profile.credentials?.password, `${id}: credentials missing after migration`);
  }
  const password = Object.values(config.profiles).map(profile => profile.credentials?.password).find(Boolean);

  console.log('== host resolution matrix ==');
  const scenarios = [
    { label: 'qoder-new', command: process.execPath, args: [QODER_BRIDGE] },
    { label: 'codex-new', command: process.execPath, args: [CODEX_BRIDGE] },
    { label: 'dsh-new', command: '/bin/sh', args: [DSH_SHIM] },
    { label: 'qoder-legacy', command: process.execPath, args: [QODER_BRIDGE], env: { MATRIX_HOME: LEGACY } },
    { label: 'dsh-legacy', command: '/bin/sh', args: [DSH_SHIM], env: { MATRIX_UNIFIED_RUNTIME: LEGACY } },
  ];
  for (const { label, command, args, env } of scenarios) {
    const handle = await connect(label, { command, args, env });
    try {
      const targets = await discoverySuite(handle);
      transcript.push(JSON.stringify(targets));
      check(!handle.stderr().includes(password ?? '\u0000'), `${label}: password leaked to stderr`);
      console.log(`  ${label}: 69 tools, 7 targets`);
    } catch (error) {
      failures.push(`${label}: ${error.message}`);
    } finally { await handle.close(); }
  }

  console.log('== real data calls on the new home ==');
  const usageBefore = existsSync(USAGE) ? (await stat(USAGE)).size : 0;
  const data = await connect('qoder-data', { command: process.execPath, args: [QODER_BRIDGE] });
  try {
    for (const cluster of ['A', 'B']) {
      const envs = expectOk(await call(data, 'matrix_envs', { target: { profile: 'yh', cluster } }), `envs ${cluster}`);
      check(Array.isArray(envs?.data?.envs ?? envs?.data) || envs?.data !== undefined, `envs ${cluster}: empty payload`);
      const stores = expectOk(await call(data, 'matrix_log_stores', { target: { profile: 'yh', cluster } }), `log_stores ${cluster}`);
      transcript.push(JSON.stringify(stores));
      const logs = expectOk(await call(data, 'matrix_logs', {
        target: { profile: 'yh', cluster }, lastMinutes: 5, limit: 3,
      }), `logs ${cluster}`);
      check(logs?.target?.cluster === cluster, `logs ${cluster}: target mismatch ${logs?.target?.cluster}`);
      const errors = await call(data, 'matrix_logs', {
        target: { profile: 'yh', cluster: 'A' }, logGoal: 'error', lastMinutes: 5, limit: 2,
      });
      expectOk(errors, 'logs logGoal=error');
    }
    // Fault injection: the server must reject, stay alive and keep serving.
    expectRejected(await call(data, 'matrix_query', {
      target: { profile: 'hbos' }, sql: 'UPDATE t SET a=1',
    }), 'read-only SQL');
    expectRejected(await call(data, 'matrix_logs', {
      target: { profile: 'yh' }, lastMinutes: 999999,
    }), 'lastMinutes out of range');
    expectRejectedOrEmpty(await call(data, 'matrix_trace', {
      target: { profile: 'yh' }, traceId: 'not-a-trace',
    }), 'malformed traceId');
    expectOk(await call(data, 'matrix_envs', { target: { profile: 'yh' } }), 'targets after faults');
    check(!data.stderr().includes(password ?? '\u0000'), 'data: password leaked to stderr');
  } finally { await data.close(); }
  const usageAfter = existsSync(USAGE) ? (await stat(USAGE)).size : 0;
  check(usageAfter > usageBefore, `telemetry did not grow in ${USAGE} (${usageBefore} -> ${usageAfter})`);

  console.log('== concurrent multi-host stress ==');
  const clients = [];
  try {
    clients.push(await connect('stress-qoder-1', { command: process.execPath, args: [QODER_BRIDGE] }));
    clients.push(await connect('stress-qoder-2', { command: process.execPath, args: [QODER_BRIDGE] }));
    clients.push(await connect('stress-dsh', { command: '/bin/sh', args: [DSH_SHIM] }));
    clients.push(await connect('stress-qoder-3', { command: process.execPath, args: [QODER_BRIDGE] }));
    const rounds = 6;
    const started = Date.now();
    const results = await Promise.all(clients.map(async (handle, index) => {
      let calls = 0;
      for (let round = 0; round < rounds; round++) {
        const cluster = (index + round) % 2 === 0 ? 'A' : 'B';
        const batch = await Promise.all([
          call(handle, 'matrix_envs', { target: { profile: 'yh', cluster } }),
          call(handle, 'matrix_log_stores', { target: { profile: 'yh', cluster } }),
          call(handle, 'matrix_logs', { target: { profile: 'yh', cluster }, lastMinutes: 5, limit: 2 }),
          call(handle, 'matrix_targets', {}),
          ...(index === 3 ? [call(handle, 'matrix_envs', { target: { profile: 'hbos' } })] : []),
        ]);
        calls += batch.length;
        for (const [offset, result] of batch.entries()) {
          if (offset === 3) {
            check(!result.isError && result.structured?.targets?.length === 7,
              `${handle.label} r${round}: targets failed`);
          } else {
            expectOk(result, `${handle.label} r${round} c${offset}`);
          }
        }
      }
      return calls;
    }));
    const elapsed = Date.now() - started;
    console.log(`  ${results.reduce((sum, n) => sum + n, 0)} calls across ${clients.length} processes in ${elapsed} ms`);
    // In-process coalescing: identical discovery bursts must all succeed.
    const burst = await Promise.all(Array.from({ length: 8 }, () =>
      call(clients[0], 'matrix_log_stores', { target: { profile: 'yh', cluster: 'A' } })));
    for (const [index, result] of burst.entries()) expectOk(result, `coalesce ${index}`);
    for (const handle of clients) check(!handle.stderr().includes(password ?? '\u0000'), `${handle.label}: password leaked`);
  } finally {
    await Promise.all(clients.map(handle => handle.close()));
  }

  const sessionFile = path.join(NEW_HOME, 'cache', 'connection-1', 'matrix-session-cache.json');
  if (existsSync(sessionFile)) {
    try { JSON.parse(await readFile(sessionFile, 'utf8')); }
    catch { failures.push('session cache is not valid JSON after concurrent load'); }
  }

  if (failures.length) {
    console.error(`\nFAILED (${failures.length}):`);
    for (const failure of failures) console.error(` - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log('\nALL LIVE CHECKS PASSED');
  }
}

await main();
