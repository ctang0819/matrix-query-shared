import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createBackends } from './matrix-unified-adapters.mjs';
import { profiles } from './matrix-unified-targets.mjs';
import { ALIASES, OPERATIONS, ROUTED } from './matrix-operations.mjs';

const guard = fileURLToPath(new URL('../tests/fixtures/block-network.mjs', import.meta.url));
const catalogFile = new URL('./matrix-unified-catalog.json', import.meta.url);
const backends = createBackends({preload: guard});

// A child tool that is missing from ROUTED used to vanish silently from the
// catalog (monitor_slow_sql_reports shipped that way), so failing loudly here
// is the guardrail for every future capability.
const deliberatelyUnrouted = new Set(Object.entries(OPERATIONS)
  .filter(([, operation]) => operation.routed === false)
  .flatMap(([suffix, operation]) => [suffix, ...(operation.aliases ?? [])]));

function assertEveryToolRouted(profile, tools) {
  for (const name of tools.keys()) {
    const suffix = name.startsWith(profile + '_matrix_') ? name.slice((profile + '_matrix_').length) : ALIASES[name];
    if (suffix && ROUTED.includes(suffix)) continue;
    if (suffix && deliberatelyUnrouted.has(suffix)) continue;
    throw new Error(`Child tool ${profile}/${name} has no OPERATIONS route (suffix ${suffix ?? 'unrecognized'}). ` +
      'Add it to matrix-operations.mjs or remove the tool; silent catalog drops are forbidden.');
  }
}

try {
  const entries = await Promise.all(Object.keys(profiles).map(async profile => {
    const backend = await backends.get(profile);
    assertEveryToolRouted(profile, backend.tools);
    const {routes} = backend;
    return [profile, [...routes].map(([name, {description, annotations, inputSchema}]) =>
      [name, {description, annotations, inputSchema}])];
  }));
  // One route per line keeps reviews readable without inflating the catalog.
  const formatProfile = ([profile, routes]) => '  ' + JSON.stringify(profile) + ': [\n' +
    routes.map(route => '    ' + JSON.stringify(route)).join(',\n') + '\n  ]';
  const expected = '{\n' + entries.map(formatProfile).join(',\n') + '\n}\n';
  if (process.argv.includes('--check')) {
    if (await readFile(catalogFile, 'utf8') !== expected) {
      throw new Error('Unified catalog is out of date. Run node scripts/generate-unified-catalog.mjs.');
    }
  } else {
    await writeFile(catalogFile, expected);
  }
} finally {
  await backends.close();
}
