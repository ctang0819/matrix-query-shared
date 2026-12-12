import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Pins each child provider's own tool surface. The unified surface snapshot
// pins the merged view; a child-only change (a renamed parameter, a changed
// description, a missing registration on one profile) can otherwise slip
// through because the unified layer re-derives schemas at runtime.
const entry = fileURLToPath(new URL('../scripts/launch.mjs', import.meta.url));
const guard = fileURLToPath(new URL('./fixtures/block-network.mjs', import.meta.url));
const snapshotFile = fileURLToPath(new URL('./fixtures/child-surface.json', import.meta.url));
const profiles = ['yh', 'hbos', 'fygs', 'td', 'zy', 'wz', 'hnxk'];

const canonical = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item);

async function capture(profile) {
  const directory = await mkdtemp(path.join(tmpdir(), 'matrix-child-surface-'));
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', guard, entry, profile], stderr: 'pipe',
    env: {...process.env, MATRIX_DIAGNOSIS_ARCHIVE_DIR: directory},
  });
  const client = new Client({name: 'matrix-child-surface-test', version: '1'});
  try {
    await client.connect(transport);
    const {tools} = await client.listTools();
    return tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      annotations: tool.annotations ?? null,
      inputSchema: tool.inputSchema,
    })).sort((left, right) => left.name.localeCompare(right.name));
  } finally {
    await client.close();
  }
}

test('child provider tool surfaces match the committed snapshot', {timeout: 120000}, async () => {
  const captured = {};
  for (const profile of profiles) captured[profile] = await capture(profile);
  if (process.env.UPDATE_CHILD_SURFACE === '1') {
    await writeFile(snapshotFile, `${JSON.stringify(captured, null, 1)}\n`);
    console.log(`child surface snapshot updated: ${snapshotFile}`);
    return;
  }
  const snapshot = JSON.parse(await readFile(snapshotFile, 'utf8'));
  const diff = (actual, expected) => {
    const actualByName = new Map(actual.map(item => [item.name, item]));
    const expectedByName = new Map(expected.map(item => [item.name, item]));
    return {
      added: [...actualByName.keys()].filter(name => !expectedByName.has(name)),
      removed: [...expectedByName.keys()].filter(name => !actualByName.has(name)),
      changed: [...actualByName.keys()].filter(name => expectedByName.has(name) &&
        canonical(actualByName.get(name)) !== canonical(expectedByName.get(name))),
    };
  };
  for (const profile of profiles) {
    const d = diff(captured[profile], snapshot[profile] ?? []);
    assert.deepEqual(d, {added: [], removed: [], changed: []},
      `子进程 ${profile} 工具面变化（${d.added.length} 新增 / ${d.removed.length} 删除 / ${d.changed.length} 修改）。` +
      '确认是有意改动后运行 UPDATE_CHILD_SURFACE=1 npm test 更新快照。');
  }
});

test('published SKILL.md copies stay byte-identical to the marketplace source', async () => {
  const marketplace = fileURLToPath(new URL('../marketplace/plugins/matrix-query/skills/matrix-query/SKILL.md', import.meta.url));
  const source = await readFile(marketplace, 'utf8');
  const cacheRoot = path.join(process.env.HOME ?? '', '.qoder', 'plugins', 'cache', 'local', 'matrix-query');
  let versions = [];
  try {
    versions = (await readdir(cacheRoot)).filter(name => !name.startsWith('.'));
  } catch {
    versions = [];
  }
  if (!versions.length) return; // Qoder cache absent (fresh machine/CI) — nothing to sync.
  for (const version of versions) {
    const copy = path.join(cacheRoot, version, 'skills', 'matrix-query', 'SKILL.md');
    let cached;
    try {
      cached = await readFile(copy, 'utf8');
    } catch {
      assert.fail(`Qoder 缓存缺少 SKILL.md：${copy}。已发布插件与仓库脱节，请重新安装或同步 marketplace 副本。`);
    }
    assert.equal(cached, source, `${copy} 与 marketplace 副本不一致。改 SKILL.md 时要同步 ${process.env.HOME}/.qoder/plugins/cache 里的已发布副本。`);
  }
});
