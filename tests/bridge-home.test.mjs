import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const bridge = fileURLToPath(new URL('../marketplace/plugins/matrix-query/scripts/launch.mjs', import.meta.url));
const FAKE_ENGINE = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.FAKE_ENGINE_OUT, JSON.stringify({
  home: process.env.MATRIX_HOME,
  cwd: process.cwd(),
  prewarm: process.env.MATRIX_PREWARM,
  tablesTtl: process.env.MATRIX_CACHE_TABLES_TTL_HOURS,
}));
`;

async function scenario(files, env = {}) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'matrix-bridge-')));
  const out = path.join(home, 'engine.json');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(home, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  const childEnv = { ...process.env, HOME: home, FAKE_ENGINE_OUT: out, ...env };
  delete childEnv.MATRIX_HOME;
  if (env.MATRIX_HOME) childEnv.MATRIX_HOME = env.MATRIX_HOME;
  delete childEnv.MATRIX_PREWARM;
  try {
    const result = await run(process.execPath, [bridge], { env: childEnv }).catch(error => error);
    const payload = result.stdout !== undefined && (await readFile(out, 'utf8').catch(() => null));
    return { home, result, payload: payload ? JSON.parse(payload) : null };
  } finally {
    // cleaned up by the caller after assertions
  }
}

test('bridge resolves the new layout and sets prewarm only', async () => {
  const { home, result, payload } = await scenario({
    '.matrix-query/runtime/scripts/matrix-unified-server.mjs': FAKE_ENGINE,
  });
  try {
    assert.equal(result.stderr ?? '', '');
    assert.equal(payload.home, path.join(home, '.matrix-query'));
    assert.equal(payload.cwd, path.join(home, '.matrix-query', 'runtime'));
    assert.equal(payload.prewarm, 'true');
    assert.equal(payload.tablesTtl, undefined);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('bridge falls back to the legacy layout', async () => {
  const { home, result, payload } = await scenario({
    '.codex/matrix-query-shared/scripts/matrix-unified-server.mjs': FAKE_ENGINE,
  });
  try {
    assert.equal(result.stderr ?? '', '');
    assert.equal(payload.home, path.join(home, '.codex', 'matrix-query-shared'));
    assert.equal(payload.cwd, path.join(home, '.codex', 'matrix-query-shared'));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('MATRIX_HOME overrides both layouts', async () => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'matrix-bridge-explicit-')));
  const custom = path.join(home, 'custom-home');
  try {
    await mkdir(path.join(custom, 'runtime', 'scripts'), { recursive: true });
    await writeFile(path.join(custom, 'runtime', 'scripts', 'matrix-unified-server.mjs'), FAKE_ENGINE);
    const out = path.join(home, 'engine.json');
    await run(process.execPath, [bridge], {
      env: { ...process.env, HOME: home, MATRIX_HOME: custom, FAKE_ENGINE_OUT: out },
    });
    const payload = JSON.parse(await readFile(out, 'utf8'));
    assert.equal(payload.home, custom);
    assert.equal(payload.cwd, path.join(custom, 'runtime'));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('bridge fails loudly when no runtime exists', async () => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'matrix-bridge-none-')));
  try {
    const error = await run(process.execPath, [bridge], { env: { ...process.env, HOME: home } }).catch(cause => cause);
    assert.notEqual(error.code, 0);
    assert.match(error.stderr, /Matrix runtime not found/);
    assert.match(error.stderr, /MATRIX_HOME/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('an explicit MATRIX_HOME never silently falls back', async () => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'matrix-bridge-missing-')));
  try {
    await mkdir(path.join(home, '.codex', 'matrix-query-shared', 'scripts'), { recursive: true });
    await writeFile(path.join(home, '.codex', 'matrix-query-shared', 'scripts', 'matrix-unified-server.mjs'), FAKE_ENGINE);
    const error = await run(process.execPath, [bridge], {
      env: { ...process.env, HOME: home, MATRIX_HOME: path.join(home, 'does-not-exist') },
    }).catch(cause => cause);
    assert.notEqual(error.code, 0);
    assert.match(error.stderr, /Matrix runtime not found/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
