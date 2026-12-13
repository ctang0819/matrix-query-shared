// Resolves where Matrix Query keeps its code and data, independent of the host.
//
// Precedence: MATRIX_HOME > ~/.matrix-query (new layout) > the legacy
// ~/.codex/matrix-query-shared (kept working until a migration has been
// verified). The legacy layout keeps code and config side by side; the new one
// separates runtime/ (replaceable) from config/, cache/, archives/ and state/.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const NEW_HOME = ".matrix-query";
const LEGACY_HOME = path.join(".codex", "matrix-query-shared");
const ENGINE = path.join("scripts", "matrix-unified-server.mjs");
const warned = new Set();

function defaultWarn(message) {
  if (warned.has(message)) return;
  warned.add(message);
  process.stderr.write(`[matrix-query] ${message}\n`);
}

export function expandHome(value, home = homedir()) {
  if (!value) return null;
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return path.resolve(value);
}

export function hasHomeEvidence(home) {
  return existsSync(path.join(home, "config", "profiles.json"))
    || existsSync(path.join(home, "runtime", ENGINE))
    || existsSync(path.join(home, ENGINE));
}

export function describeHome(home) {
  const modernEngine = path.join(home, "runtime", ENGINE);
  const legacyEngine = path.join(home, ENGINE);
  const hasModern = existsSync(modernEngine);
  const legacyLayout = !hasModern && existsSync(legacyEngine);
  const legacyData = legacyLayout ? path.dirname(home) : null;
  return {
    home,
    runtimeDir: hasModern ? path.join(home, "runtime") : home,
    engine: hasModern ? modernEngine : legacyEngine,
    configPath: path.join(home, "config", "profiles.json"),
    cacheRoot: legacyLayout && legacyData
      ? path.join(legacyData, "matrix-query", "cache")
      : path.join(home, "cache"),
    archiveDir: legacyLayout && legacyData
      ? path.join(legacyData, "matrix-query", "diagnosis-archives")
      : path.join(home, "archives"),
    stateDir: path.join(home, "state"),
    usagePath: legacyLayout
      ? path.join(home, "work", "usage.jsonl")
      : path.join(home, "state", "usage.jsonl"),
    legacyLayout,
  };
}

export function resolveMatrixHome({ env = process.env, home = homedir(), warn = defaultWarn } = {}) {
  const explicit = expandHome(env.MATRIX_HOME, home);
  if (explicit) return { ...describeHome(explicit), explicit: true, legacyFallback: false };

  const fresh = path.join(home, NEW_HOME);
  const legacy = path.join(home, LEGACY_HOME);
  if (hasHomeEvidence(fresh)) return { ...describeHome(fresh), explicit: false, legacyFallback: false };
  if (hasHomeEvidence(legacy)) {
    warn(`using the legacy runtime at ${legacy}; run scripts/migrate-runtime-home.mjs to move to ~/.matrix-query`);
    return { ...describeHome(legacy), explicit: false, legacyFallback: true };
  }
  return { ...describeHome(fresh), explicit: false, legacyFallback: false };
}

export function cacheDirFor(layout, id) {
  return path.join(layout.cacheRoot, id);
}

export function defaultArchiveDir() {
  return resolveMatrixHome().archiveDir;
}
