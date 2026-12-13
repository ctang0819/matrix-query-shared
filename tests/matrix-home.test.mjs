import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describeHome, resolveMatrixHome } from '../scripts/matrix-home.mjs';

async function homeWith(files) {
  const home = await mkdtemp(path.join(tmpdir(), 'matrix-home-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(home, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content ?? '');
  }
  return home;
}

const engine = 'scripts/matrix-unified-server.mjs';
const modernEngine = `runtime/${engine}`;
const config = 'config/profiles.json';

test('prefers the new ~/.matrix-query layout', async () => {
  const home = await homeWith({ [`.matrix-query/${modernEngine}`]: '', [`.matrix-query/${config}`]: '{}' });
  try {
    const layout = resolveMatrixHome({ env: {}, home, warn: () => assert.fail('no warning expected') });
    assert.equal(layout.home, path.join(home, '.matrix-query'));
    assert.equal(layout.runtimeDir, path.join(home, '.matrix-query', 'runtime'));
    assert.equal(layout.engine, path.join(home, '.matrix-query', modernEngine));
    assert.equal(layout.configPath, path.join(home, '.matrix-query', config));
    assert.equal(layout.cacheRoot, path.join(home, '.matrix-query', 'cache'));
    assert.equal(layout.archiveDir, path.join(home, '.matrix-query', 'archives'));
    assert.equal(layout.legacyLayout, false);
    assert.equal(layout.legacyFallback, false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('falls back to the legacy ~/.codex layout with a warning', async () => {
  const home = await homeWith({ [`.codex/matrix-query-shared/${engine}`]: '', [`.codex/matrix-query-shared/${config}`]: '{}' });
  try {
    const warnings = [];
    const layout = resolveMatrixHome({ env: {}, home, warn: message => warnings.push(message) });
    assert.equal(layout.home, path.join(home, '.codex', 'matrix-query-shared'));
    assert.equal(layout.runtimeDir, layout.home);
    assert.equal(layout.legacyLayout, true);
    assert.equal(layout.legacyFallback, true);
    assert.equal(layout.cacheRoot, path.join(home, '.codex', 'matrix-query', 'cache'));
    assert.equal(layout.archiveDir, path.join(home, '.codex', 'matrix-query', 'diagnosis-archives'));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /legacy runtime/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('new layout wins when both exist', async () => {
  const home = await homeWith({
    [`.matrix-query/${modernEngine}`]: '',
    [`.codex/matrix-query-shared/${engine}`]: '',
  });
  try {
    const layout = resolveMatrixHome({ env: {}, home, warn: () => assert.fail('no warning expected') });
    assert.equal(layout.home, path.join(home, '.matrix-query'));
    assert.equal(layout.legacyFallback, false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('MATRIX_HOME wins and expands ~', async () => {
  const home = await homeWith({ [`custom/${modernEngine}`]: '' });
  try {
    const layout = resolveMatrixHome({ env: { MATRIX_HOME: '~/custom' }, home, warn: () => assert.fail('no warning expected') });
    assert.equal(layout.home, path.join(home, 'custom'));
    assert.equal(layout.explicit, true);
    assert.equal(layout.runtimeDir, path.join(home, 'custom', 'runtime'));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('returns the new default when nothing is installed', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'matrix-home-empty-'));
  try {
    const layout = resolveMatrixHome({ env: {}, home, warn: () => assert.fail('no warning expected') });
    assert.equal(layout.home, path.join(home, '.matrix-query'));
    assert.equal(layout.legacyFallback, false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('config alone is enough evidence for a laid-out home', async () => {
  const home = await homeWith({ [`.matrix-query/${config}`]: '{"profiles":{},"slots":{}}' });
  try {
    assert.equal(describeHome(path.join(home, '.matrix-query')).home, path.join(home, '.matrix-query'));
    const layout = resolveMatrixHome({ env: {}, home, warn: () => {} });
    assert.equal(layout.home, path.join(home, '.matrix-query'));
  } finally { await rm(home, { recursive: true, force: true }); }
});
