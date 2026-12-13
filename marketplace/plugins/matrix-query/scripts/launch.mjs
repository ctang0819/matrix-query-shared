// Host bridge: locates the shared Matrix runtime without assuming a fixed
// install location. MATRIX_HOME wins; otherwise the new ~/.matrix-query layout
// is preferred and the legacy ~/.codex/matrix-query-shared keeps working until
// a migration has been verified.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function resolveRuntime() {
  const home = homedir();
  const explicit = process.env.MATRIX_HOME;
  const homes = explicit
    ? [explicit === '~' ? home : explicit.startsWith('~/') ? path.join(home, explicit.slice(2)) : path.resolve(explicit)]
    : [path.join(home, '.matrix-query'), path.join(home, '.codex', 'matrix-query-shared')];
  for (const root of homes) {
    const modern = path.join(root, 'runtime', 'scripts', 'matrix-unified-server.mjs');
    if (existsSync(modern)) return { home: root, runtimeDir: path.join(root, 'runtime'), engine: modern };
    const legacy = path.join(root, 'scripts', 'matrix-unified-server.mjs');
    if (existsSync(legacy)) return { home: root, runtimeDir: root, engine: legacy };
  }
  throw new Error(`Matrix runtime not found under ${homes.join(' or ')}; install it with install.sh or set MATRIX_HOME.`);
}

const resolved = resolveRuntime();
process.env.MATRIX_HOME ??= resolved.home;
process.chdir(resolved.runtimeDir);
process.umask(0o077);

// Validate the session in the background right after matrix_capabilities so the
// first data call skips the login/validation round trip (~800ms cold). An
// explicit host value wins.
if (process.env.MATRIX_PREWARM === undefined) process.env.MATRIX_PREWARM = 'true';

await import(pathToFileURL(resolved.engine).href);
