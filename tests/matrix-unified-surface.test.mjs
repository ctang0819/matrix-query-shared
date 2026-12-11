import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Pins the surface the host actually sees, which catalog:check does not cover:
// the catalog stores per-profile backend schemas, while the unified layer adds
// its own descriptions and parameters (logGoal, instanceName, trace detail) at
// runtime. Without this snapshot those overrides could change silently.
const entry = fileURLToPath(new URL('../scripts/matrix-unified-server.mjs', import.meta.url));
const guard = fileURLToPath(new URL('./fixtures/block-network.mjs', import.meta.url));
const surfaceFile = fileURLToPath(new URL('./fixtures/unified-surface.json', import.meta.url));
const profiles = ['yh', 'hbos', 'fygs', 'td', 'zy', 'wz', 'hnxk'];

const canonical = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item);

async function capture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'matrix-surface-'));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [entry], stderr: 'pipe',
    env: {MATRIX_UNIFIED_TEST_PRELOAD: guard, MATRIX_DIAGNOSIS_ARCHIVE_DIR: directory},
  });
  const client = new Client({name: 'matrix-surface-test', version: '1'});
  try {
    await client.connect(transport);
    const {tools} = await client.listTools();
    const targets = {};
    for (const profile of profiles) {
      const result = await client.callTool({name: 'matrix_capabilities', arguments: {target: {profile}}});
      targets[profile] = result.structuredContent?.targets ?? null;
    }
    return {
      tools: tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        annotations: tool.annotations ?? null,
        inputSchema: tool.inputSchema,
      })).sort((left, right) => left.name.localeCompare(right.name)),
      targets,
    };
  } finally {
    await client.close();
  }
}

function compare(actual, expected, label) {
  const actualByName = new Map(actual.map(item => [item.name, item]));
  const expectedByName = new Map(expected.map(item => [item.name, item]));
  return {
    added: [...actualByName.keys()].filter(name => !expectedByName.has(name)),
    removed: [...expectedByName.keys()].filter(name => !actualByName.has(name)),
    changed: [...actualByName.keys()].filter(name => expectedByName.has(name) &&
      canonical(actualByName.get(name)) !== canonical(expectedByName.get(name))),
  };
}

test('unified tool surface and capability hints match the committed snapshot', {timeout: 60000}, async () => {
  const captured = await capture();
  if (process.env.UPDATE_SURFACE === '1') {
    await writeFile(surfaceFile, `${JSON.stringify(captured, null, 1)}\n`);
    console.log(`surface snapshot updated: ${surfaceFile}`);
    return;
  }
  const snapshot = JSON.parse(await readFile(surfaceFile, 'utf8'));

  const toolDiff = compare(captured.tools, snapshot.tools);
  assert.deepEqual(toolDiff, {added: [], removed: [], changed: []},
    `工具面发生变化（${toolDiff.added.length} 新增 / ${toolDiff.removed.length} 删除 / ${toolDiff.changed.length} 修改）。` +
    '确认是有意改动后运行 UPDATE_SURFACE=1 npm test 更新快照。');

  const changedProfiles = profiles.filter(profile =>
    canonical(captured.targets[profile]) !== canonical(snapshot.targets[profile]));
  assert.deepEqual(changedProfiles, [],
    `能力提示发生变化：${changedProfiles.join(', ')}。` +
    '确认是有意改动后运行 UPDATE_SURFACE=1 npm test 更新快照。');

  // A snapshot that silently lost entries would pass the comparison above.
  assert.equal(captured.tools.length, snapshot.tools.length);
  assert(captured.tools.length > 45, 'unified surface is expected to expose the full tool set');
  for (const profile of profiles) assert.ok(captured.targets[profile], `${profile} must expose capability targets`);
});