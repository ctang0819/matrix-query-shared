import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildCapabilityManifest } from '../scripts/matrix-capabilities.mjs';
import { ALIASES, OPERATIONS } from '../scripts/matrix-operations.mjs';
import { scopes } from '../scripts/matrix-unified-targets.mjs';

// The capability manifest is assembled from three hand-written lists in
// matrix-capabilities.mjs (capability groups, discovery routes, workflows).
// They are being derived from matrix-operations instead, so this pins the
// current output for every profile. Any diff here means the derivation changed
// behaviour, not just shape.
const fixture = fileURLToPath(new URL('./fixtures/capability-manifest.json', import.meta.url));
const catalog = JSON.parse(await readFile(
  fileURLToPath(new URL('../scripts/matrix-unified-catalog.json', import.meta.url)), 'utf8'));

const canonical = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item);

/** Rebuild the tool names a hospital runtime registers for one profile. */
function registeredTools(profile) {
  return Object.keys(catalog[profile]).length
    ? catalog[profile].map(([suffix]) => {
      const alias = Object.entries(ALIASES).find(([name, target]) =>
        target === suffix && name.startsWith(`${profile}_`))?.[0];
      return alias ?? `${profile}_matrix_${suffix}`;
    })
    : [];
}

function capture() {
  const manifests = {};
  for (const profile of Object.keys(scopes)) {
    const suffixes = catalog[profile].map(([suffix]) => suffix);
    const names = registeredTools(profile);
    const manifest = buildCapabilityManifest({
      profileId: profile,
      toolPrefix: profile,
      profile: {hospital: scopes[profile].label, envCode: scopes[profile].env},
      fixedScope: scopes[profile].sql === 'fixedA' || scopes[profile].alwaysFixedScope
        ? {envCode: scopes[profile].env} : undefined,
      registeredTools: names,
    });
    manifests[profile] = {
      suffixes: suffixes.sort(),
      capabilities: manifest.capabilities,
      routes: manifest.routes,
      workflows: manifest.workflows,
      targets: manifest.targets,
      plugin: manifest.plugin,
      hospital: manifest.hospital,
      toolPrefix: manifest.toolPrefix,
      registeredToolCount: manifest.registeredToolCount,
      parameterRules: manifest.parameterRules,
    };
  }
  return manifests;
}

test('capability manifest derivation matches the committed snapshot', async () => {
  const captured = capture();
  if (process.env.UPDATE_DERIVATION === '1') {
    await writeFile(fixture, `${JSON.stringify(captured, null, 1)}\n`);
    console.log(`capability manifest snapshot updated: ${fixture}`);
    return;
  }
  const expected = JSON.parse(await readFile(fixture, 'utf8'));
  const drifted = Object.keys(captured).filter(profile =>
    canonical(captured[profile]) !== canonical(expected[profile]));
  assert.deepEqual(drifted, [],
    `能力清单派生结果发生变化：${drifted.join(', ')}。` +
    '确认是有意改动后运行 UPDATE_DERIVATION=1 npm test 更新快照。');

  // Guard against a fixture that silently captured empty output.
  const yh = expected.yh;
  assert(yh.capabilities.length > 5, 'yh should advertise several capabilities');
  assert(yh.routes.length > 5, 'yh should advertise discovery routes');
  assert(yh.targets.logs, 'yh should advertise log targets');
});

test('every operation in the table declares a class the derivation understands', () => {
  for (const [suffix, entry] of Object.entries(OPERATIONS)) {
    assert(['sql', 'logs', 'trace', 'mq', 'monitor', 'pod', 'deployment', 'diagnosis', 'meta'].includes(entry.kind),
      `${suffix} has unknown kind ${entry.kind}`);
  }
});