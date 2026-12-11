import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

process.umask(0o077);

const runtime = path.join(homedir(), '.codex', 'matrix-query-shared', 'scripts', 'matrix-unified-server.mjs');
await import(pathToFileURL(runtime).href);
