import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MARKER, migrateHome } from '../scripts/migrate-runtime-home.mjs';

async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), 'matrix-migrate-'));
  const source = path.join(home, '.codex', 'matrix-query-shared');
  const legacyData = path.join(home, '.codex', 'matrix-query');
  const write = async (file, content = '') => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  await write(path.join(source, 'scripts', 'matrix-unified-server.mjs'), '// engine');
  await write(path.join(source, 'package.json'), '{"name":"fixture"}');
  await write(path.join(source, 'work', 'usage.jsonl'), '{"tool":"matrix_logs"}\n');
  const profiles = {
    profiles: {
      yh: { name: 'YH', cacheDir: path.join(legacyData, 'yhyy'), sessionTtlHours: 12, credentials: { username: 'u', password: 'p' } },
      zy: { name: 'ZY', cacheDir: path.join(home, '.codex', 'matrix-query-zy', 'cache') },
      custom: { name: 'CUSTOM', cacheDir: path.join(home, 'outside-cache') },
    },
    slots: { yh: 'yh', zy: 'zy' },
  };
  await write(path.join(source, 'config', 'profiles.json'), JSON.stringify(profiles, null, 2));
  await write(path.join(legacyData, 'yhyy', 'matrix-metadata-cache.d', 'tables.json'), '{"t":1}');
  await write(path.join(home, '.codex', 'matrix-query-zy', 'cache', 'matrix-session-cache.json'), '{"s":1}');
  await write(path.join(home, 'outside-cache', 'keep.json'), '{}');
  await write(path.join(legacyData, 'diagnosis-archives', 'a.json'), '{"archive":1}');
  return { home, source, target: path.join(home, '.matrix-query') };
}

async function mode(target) {
  return (await stat(target)).mode & 0o777;
}

test('copies runtime, rewrites legacy cache paths and keeps the source', async () => {
  const { home, source, target } = await fixture();
  try {
    const lines = [];
    const result = await migrateHome({ source, target, log: line => lines.push(line) });
    assert.equal(result.skipped, false);
    assert.ok(existsSync(path.join(target, 'runtime', 'scripts', 'matrix-unified-server.mjs')));
    assert.ok(existsSync(path.join(target, 'runtime', 'package.json')));
    assert.ok(existsSync(path.join(target, 'cache', 'yh', 'matrix-metadata-cache.d', 'tables.json')));
    assert.ok(existsSync(path.join(target, 'cache', 'zy', 'matrix-session-cache.json')));
    assert.ok(!existsSync(path.join(target, 'cache', 'custom')), 'custom cache outside the legacy tree is not copied');
    assert.ok(existsSync(path.join(target, 'archives', 'a.json')));
    assert.ok(existsSync(path.join(target, 'state', 'usage.jsonl')));

    const config = JSON.parse(await readFile(path.join(target, 'config', 'profiles.json'), 'utf8'));
    assert.equal(config.profiles.yh.cacheDir, undefined);
    assert.equal(config.profiles.zy.cacheDir, undefined);
    assert.equal(config.profiles.custom.cacheDir, path.join(home, 'outside-cache'));
    assert.deepEqual(config.profiles.yh.credentials, { username: 'u', password: 'p' });
    assert.deepEqual(config.slots, { yh: 'yh', zy: 'zy' });

    assert.equal(await mode(target), 0o700);
    assert.equal(await mode(path.join(target, 'config')), 0o700);
    assert.equal(await mode(path.join(target, 'config', 'profiles.json')), 0o600);
    assert.equal(await mode(path.join(target, MARKER)), 0o600);
    assert.equal(await mode(path.join(target, 'cache', 'yh', 'matrix-metadata-cache.d', 'tables.json')), 0o600);

    // Legacy tree is untouched.
    assert.ok(existsSync(path.join(source, 'config', 'profiles.json')));
    assert.ok(existsSync(path.join(home, '.codex', 'matrix-query', 'yhyy', 'matrix-metadata-cache.d', 'tables.json')));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('second run is a no-op via the marker', async () => {
  const { home, source, target } = await fixture();
  try {
    await migrateHome({ source, target });
    const configPath = path.join(target, 'config', 'profiles.json');
    const before = await readFile(configPath, 'utf8');
    const markerBefore = await readFile(path.join(target, MARKER), 'utf8');
    const lines = [];
    const again = await migrateHome({ source, target, log: line => lines.push(line) });
    assert.equal(again.skipped, true);
    assert.equal(await readFile(configPath, 'utf8'), before);
    assert.equal(await readFile(path.join(target, MARKER), 'utf8'), markerBefore);
    assert.match(lines.join('\n'), /already migrated/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('dry run writes nothing', async () => {
  const { home, source, target } = await fixture();
  try {
    const lines = [];
    const result = await migrateHome({ source, target, dryRun: true, log: line => lines.push(line) });
    assert.equal(result.skipped, false);
    assert.ok(!existsSync(target));
    assert.match(lines.join('\n'), /\[dry-run\]/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('refuses to overwrite a configured home without --force', async () => {
  const { home, source, target } = await fixture();
  try {
    await mkdir(path.join(target, 'config'), { recursive: true });
    await writeFile(path.join(target, 'config', 'profiles.json'), '{"profiles":{},"slots":{}}');
    await assert.rejects(() => migrateHome({ source, target }), /already exists; rerun with --force/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('rejects a missing legacy runtime and identical paths', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'matrix-migrate-empty-'));
  try {
    await assert.rejects(() => migrateHome({ source: path.join(home, 'nope'), target: path.join(home, 'out') }), /legacy runtime not found/);
    await assert.rejects(() => migrateHome({ source: path.join(home, 'nope'), target: path.join(home, 'nope') }), /same directory/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
