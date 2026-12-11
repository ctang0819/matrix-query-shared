import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

process.umask(0o077);

// Validate the session in the background right after matrix_capabilities so the
// first data call skips the login/validation round trip (~800ms cold). An
// explicit host value wins.
if (process.env.MATRIX_PREWARM === undefined) process.env.MATRIX_PREWARM = 'true';

const runtime = path.join(homedir(), '.codex', 'matrix-query-shared', 'scripts', 'matrix-unified-server.mjs');
await import(pathToFileURL(runtime).href);
