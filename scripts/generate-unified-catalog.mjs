import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createBackends } from './matrix-unified-adapters.mjs';
import { profiles } from './matrix-unified-targets.mjs';

const guard = fileURLToPath(new URL('../tests/fixtures/block-network.mjs', import.meta.url));
const catalogFile = new URL('./matrix-unified-catalog.json', import.meta.url);
const backends = createBackends({preload: guard});

try {
  const entries = await Promise.all(Object.keys(profiles).map(async profile => {
    const {routes} = await backends.get(profile);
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
