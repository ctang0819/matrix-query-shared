#!/usr/bin/env node
// Move Matrix Query data from the legacy Codex-owned layout to MATRIX_HOME.
//
// The legacy install kept code, config and caches under ~/.codex; the new
// layout separates ${MATRIX_HOME}/runtime from config/, cache/, archives/ and
// state/. This tool copies (never moves or deletes) the legacy data, rewrites
// per-profile absolute cache paths, and leaves a marker so re-runs are no-ops.
// The legacy directory stays intact for rollback: run a host with
// MATRIX_HOME=~/.codex/matrix-query-shared to go back.
import { chmod, cp, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MARKER = '.migrated-from-codex';
const RUNTIME_DIRS = ['scripts', 'ui', 'node_modules'];
const RUNTIME_FILES = ['package.json', 'package-lock.json', 'ARCHITECTURE.md', 'README.md'];

export function defaultPaths(env = process.env, home = homedir()) {
  return {
    source: env.MATRIX_MIGRATE_SOURCE || path.join(home, '.codex', 'matrix-query-shared'),
    target: env.MATRIX_HOME || path.join(home, '.matrix-query'),
  };
}

async function exists(target) {
  try { await stat(target); return true; } catch { return false; }
}

async function copyIfMissing(source, target, actions, label) {
  if (!(await exists(source))) return false;
  if (await exists(target)) { actions.push(`skip existing ${label}: ${target}`); return false; }
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await cp(source, target, { recursive: true, force: false, errorOnExist: false, preserveTimestamps: true });
  actions.push(`copy ${label}: ${source} -> ${target}`);
  return true;
}

async function secureTree(root, actions) {
  if (!(await exists(root))) return;
  await chmod(root, 0o700);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) await secureTree(full, actions);
    else if (entry.isFile()) await chmod(full, 0o600);
  }
}

function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function migrateHome({ source, target, dryRun = false, force = false, log = () => {} } = {}) {
  if (!source || !target) throw new Error('migrateHome requires source and target');
  source = path.resolve(source);
  target = path.resolve(target);
  if (source === target) throw new Error(`source and target are the same directory: ${source}`);
  if (!(await exists(path.join(source, 'config', 'profiles.json'))) && !(await exists(path.join(source, 'scripts')))) {
    throw new Error(`legacy runtime not found at ${source}`);
  }

  const markerPath = path.join(target, MARKER);
  const actions = [];
  if ((await exists(markerPath)) && !force) {
    log(`already migrated: ${markerPath}`);
    return { skipped: true, source, target, actions };
  }

  const targetConfig = path.join(target, 'config', 'profiles.json');
  if ((await exists(targetConfig)) && !(await exists(markerPath)) && !force) {
    throw new Error(`${targetConfig} already exists; rerun with --force to merge legacy data into the configured home`);
  }

  const plan = [];
  const record = (action) => { plan.push(action); log(`${dryRun ? '[dry-run] ' : ''}${action}`); };

  // 1. Runtime code. An existing install keeps its newer code; only missing
  //    pieces are filled in.
  for (const dir of RUNTIME_DIRS) {
    const from = path.join(source, dir);
    const to = path.join(target, 'runtime', dir);
    if (!(await exists(from))) continue;
    if (await exists(to)) { record(`skip existing runtime/${dir}: ${to}`); continue; }
    record(`copy runtime/${dir}: ${from} -> ${to}`);
    if (!dryRun) {
      await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
      await cp(from, to, { recursive: true, force: false, errorOnExist: false, preserveTimestamps: true });
    }
  }
  for (const file of RUNTIME_FILES) {
    const from = path.join(source, file);
    const to = path.join(target, 'runtime', file);
    if (!(await exists(from)) || (await exists(to))) continue;
    record(`copy runtime/${file}: ${from} -> ${to}`);
    if (!dryRun) {
      await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
      await cp(from, to, { force: false, errorOnExist: false, preserveTimestamps: true });
    }
  }

  // 2. Config: copy credentials once, then drop machine-specific cacheDir
  //    values that pointed inside the legacy tree.
  const sourceConfig = path.join(source, 'config', 'profiles.json');
  let profiles = null;
  if (await exists(sourceConfig)) {
    profiles = JSON.parse(await readFile(sourceConfig, 'utf8'));
    const legacyRoot = path.dirname(source);
    const copies = [];
    for (const [id, profile] of Object.entries(profiles.profiles || {})) {
      const cacheDir = profile.cacheDir ? path.resolve(profile.cacheDir) : null;
      const fallback = path.join(legacyRoot, 'matrix-query', 'cache', id);
      const sourceCache = cacheDir && inside(cacheDir, legacyRoot) ? cacheDir
        : !cacheDir && (await exists(fallback)) ? fallback : null;
      if (sourceCache) {
        copies.push([sourceCache, path.join(target, 'cache', id)]);
        delete profile.cacheDir;
      }
    }
    record(`write config/profiles.json (${Object.keys(profiles.profiles || {}).length} profiles, ${copies.length} cache paths rewritten)`);
    if (!dryRun) {
      await mkdir(path.join(target, 'config'), { recursive: true, mode: 0o700 });
      const temporary = `${targetConfig}.tmp`;
      await writeFile(temporary, `${JSON.stringify(profiles, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, targetConfig);
      await chmod(path.dirname(targetConfig), 0o700);
    }
    for (const [from, to] of copies) {
      if (await exists(to)) record(`skip existing cache: ${to}`);
      else {
        record(`copy cache: ${from} -> ${to}`);
        if (!dryRun) {
          await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
          await cp(from, to, { recursive: true, force: false, errorOnExist: false, preserveTimestamps: true });
        }
      }
    }
  }

  // 3. Diagnosis archives and local usage telemetry.
  const legacyData = path.dirname(source);
  const archiveFrom = path.join(legacyData, 'matrix-query', 'diagnosis-archives');
  const archiveTo = path.join(target, 'archives');
  if (await exists(archiveFrom)) {
    for (const entry of await readdir(archiveFrom)) {
      const from = path.join(archiveFrom, entry);
      const to = path.join(archiveTo, entry);
      if (await exists(to)) { record(`skip existing archive: ${to}`); continue; }
      record(`copy archive: ${from} -> ${to}`);
      if (!dryRun) {
        await mkdir(archiveTo, { recursive: true, mode: 0o700 });
        await cp(from, to, { recursive: true, force: false, errorOnExist: false, preserveTimestamps: true });
      }
    }
  }
  const usageFrom = path.join(source, 'work', 'usage.jsonl');
  const usageTo = path.join(target, 'state', 'usage.jsonl');
  if ((await exists(usageFrom)) && !(await exists(usageTo))) {
    record(`copy usage log: ${usageFrom} -> ${usageTo}`);
    if (!dryRun) {
      await mkdir(path.dirname(usageTo), { recursive: true, mode: 0o700 });
      await cp(usageFrom, usageTo, { force: false, errorOnExist: false, preserveTimestamps: true });
    }
  }

  if (!dryRun) {
    await mkdir(target, { recursive: true, mode: 0o700 });
    for (const dir of ['config', 'cache', 'archives', 'state']) {
      if (await exists(path.join(target, dir))) await secureTree(path.join(target, dir), actions);
    }
    await chmod(target, 0o700);
    if (await exists(path.join(target, 'runtime'))) await chmod(path.join(target, 'runtime'), 0o700);
    await writeFile(markerPath, `${JSON.stringify({ schema: 1, source, target, migratedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
    await chmod(markerPath, 0o600);
  }

  log(dryRun ? 'dry run complete (nothing written)' : `migration complete; legacy data kept at ${source}`);
  log(`rollback: start the host with MATRIX_HOME=${source}`);
  return { skipped: false, source, target, actions: plan };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const option = name => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const defaults = defaultPaths();
  try {
    await migrateHome({
      source: option('--source') || defaults.source,
      target: option('--target') || defaults.target,
      dryRun: args.includes('--dry-run'),
      force: args.includes('--force'),
      log: line => process.stdout.write(`${line}\n`),
    });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
