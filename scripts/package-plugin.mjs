#!/usr/bin/env node
// Build the distributable matrix-query plugin zip:
//   dist/matrix-query-plugin-v<version>.zip
// Contents: runtime/ (shared engine incl. node_modules), plugin/ (Codex +
// Qoder manifests, skills, bridge), install.sh, README.md.
import { cp, mkdir, rm, readFile, writeFile, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const STAGING = path.join(DIST, 'staging');

async function exists(target) {
  try { await stat(target); return true; } catch { return false; }
}

async function copyDir(source, target) {
  await mkdir(path.dirname(target), { recursive: true });
  await cp(source, target, { recursive: true });
}

const manifest = JSON.parse(await readFile(path.join(ROOT, 'marketplace/plugins/matrix-query/.codex-plugin/plugin.json'), 'utf8'));
const version = manifest.version;
const zipName = `matrix-query-plugin-v${version}.zip`;

await rm(STAGING, { recursive: true, force: true });
await rm(path.join(DIST, zipName), { force: true });
await mkdir(STAGING, { recursive: true });

// 1. Runtime: scripts (including the generated catalog JSON), UI, package
//    files, docs and dependencies. config/ is deliberately excluded —
//    credentials never travel in the package.
await copyDir(path.join(ROOT, 'scripts'), path.join(STAGING, 'runtime/scripts'));
for (const dir of ['ui']) await copyDir(path.join(ROOT, dir), path.join(STAGING, `runtime/${dir}`));
for (const file of ['package.json', 'package-lock.json', 'ARCHITECTURE.md']) {
  if (await exists(path.join(ROOT, file))) await copyDir(path.join(ROOT, file), path.join(STAGING, `runtime/${file}`));
}
if (await exists(path.join(ROOT, 'node_modules'))) {
  await copyDir(path.join(ROOT, 'node_modules'), path.join(STAGING, 'runtime/node_modules'));
}

// 2. Plugin shell for both hosts.
const pluginDir = path.join(STAGING, 'plugin/matrix-query');
await copyDir(path.join(ROOT, 'marketplace/plugins/matrix-query'), pluginDir);
// Qoder manifest mirrors the installed cache copy (authoritative bridge).
await mkdir(path.join(pluginDir, '.qoder-plugin'), { recursive: true });
await copyDir(path.join(process.env.HOME + '/.qoder/plugins/cache/local/matrix-query/0.1.0/.qoder-plugin/plugin.json'), path.join(pluginDir, '.qoder-plugin/plugin.json'));
await copyDir(process.env.HOME + '/.qoder/plugins/cache/local/matrix-query/0.1.0/mcp.json', path.join(pluginDir, 'mcp.json'));
await copyDir(process.env.HOME + '/.qoder/plugins/cache/local/matrix-query/0.1.0/scripts/launch.mjs', path.join(pluginDir, 'scripts/launch.mjs'));

// 3. Installer, Codex marketplace layout and README at the zip root.
await copyDir(path.join(ROOT, 'scripts/install-template.sh'), path.join(STAGING, 'install.sh'));
await run('chmod', ['755', path.join(STAGING, 'install.sh')]);
const marketplaceName = 'matrix-query-local';
await mkdir(path.join(STAGING, 'codex-marketplace/.agents/plugins'), { recursive: true });
await cp(path.join(pluginDir), path.join(STAGING, `codex-marketplace/plugins/matrix-query`), { recursive: true });
await writeFile(path.join(STAGING, 'codex-marketplace/.agents/plugins/marketplace.json'), JSON.stringify({
  name: marketplaceName,
  interface: { displayName: 'Matrix Query 本地' },
  plugins: [{ name: 'matrix-query', source: { source: 'local', path: './plugins/matrix-query' }, category: 'Coding' }],
}, null, 2) + '\n');
await copyDir(path.join(pluginDir, 'README.md'), path.join(STAGING, 'README.md'));

await run('zip', ['-qr', path.join(DIST, zipName), '.'], { cwd: STAGING });
const info = await stat(path.join(DIST, zipName));
console.log(`built dist/${zipName} (${(info.size / 1024 / 1024).toFixed(1)} MB, plugin v${version})`);
