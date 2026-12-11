import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getProfile } from "./profile-store.mjs";
import { MatrixQueryError } from "./matrix-client.mjs";
import { listCachedInstances } from "./matrix-metadata-cache.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const emptyAliases = () => ({ instanceAliases: {}, databaseAliases: {}, databasePreferredInstances: {} });

async function loadAliases(profile) {
  if (profile.aliases) return profile.aliases;
  try {
    return JSON.parse(await readFile(path.join(ROOT_DIR, "config", `matrix-aliases-${profile.id}.json`), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return emptyAliases();
    throw error;
  }
}

function normalize(value) {
  return String(value ?? "").trim().toLowerCase();
}

function pickExactKey(map, value) {
  const target = normalize(value);
  return Object.entries(map || {}).find(([key]) => normalize(key) === target)?.[1] ?? null;
}

function failure(code, message, target, candidates = []) {
  const publicTarget = Object.fromEntries(["envCode", "instanceId", "instanceName", "dbCode", "profileId"].filter(key => target?.[key] != null).map(key => [key, target[key]]));
  return new MatrixQueryError(message, { code, target: publicTarget, candidates,
    hint: "先列出指定环境的 instances，再使用一致的 instanceId / instanceName。" });
}

// Dependencies are injectable for isolated tests; callers normally use the cached metadata loader.
export async function resolveInstanceTarget(client, options = {}, dependencies = {}) {
  if (client.resolveScopedInstance) {
    const target = await client.resolveScopedInstance(options);
    if (options.envCode && target.envCode !== options.envCode) {
      throw failure("INSTANCE_TARGET_CONFLICT", "Instance environment conflicts with envCode.", options);
    }
    return target;
  }
  const profileId = options.profileId || client.profileId || process.env.MATRIX_PROFILE_ID || "zy";
  const profile = options.profile || client?.profile || await (dependencies.getProfile || getProfile)(profileId);
  const aliases = await loadAliases(profile);
  const envCode = options.envCode || profile.envCode;
  if (!envCode) throw failure("MISSING_ENV_CODE", "Resolve an environment before selecting a SQL instance.", options);
  const explicitId = options.instanceId != null;
  const explicitName = typeof options.instanceName === "string" && options.instanceName.trim() !== "";
  let instanceId = explicitId ? Number(options.instanceId) : null;
  let instanceName = explicitName ? options.instanceName.trim() : null;
  let source = explicitId ? "explicit-id" : explicitName ? "explicit-name" : "default";
  if (explicitId && (!Number.isSafeInteger(instanceId) || instanceId <= 0)) {
    throw failure("INVALID_INSTANCE_ID", "instanceId must be a positive integer.", options);
  }
  if (!explicitId && !explicitName) {
    const dbCode = pickExactKey(aliases.databaseAliases, options.dbCode) || options.dbCode;
    const preferred = pickExactKey(aliases.databasePreferredInstances, dbCode);
    if (preferred) {
      instanceName = preferred;
      source = "preferred-db-instance";
    } else {
      instanceId = profile.defaultInstanceId == null ? null : Number(profile.defaultInstanceId);
      instanceName = profile.defaultInstanceName || null;
    }
  }
  if (instanceName) instanceName = pickExactKey(aliases.instanceAliases, instanceName) || instanceName;
  if (instanceId != null && (!Number.isSafeInteger(instanceId) || instanceId <= 0)) {
    throw failure("INVALID_INSTANCE_ID", "Configured instanceId must be a positive integer.", { envCode, instanceId });
  }
  if (instanceId == null && !instanceName) {
    throw failure("INSTANCE_TARGET_UNRESOLVED", "No explicit or configured SQL instance; refusing to guess an instance ID.", { envCode });
  }
  const rows = await (dependencies.listInstances || listCachedInstances)(client, {
    envCode, clusterProperty: options.clusterProperty || "mysql", refresh: Boolean(options.refresh),
  });
  const instances = rows.map(row => ({
    instanceId: Number(row.InstanceId ?? row.id),
    instanceName: String(row.InstanceName ?? row.name ?? ""),
    envCode: row.envCode || row.EnvCode || envCode,
  })).filter(row => row.envCode === envCode);
  const matches = instances.filter(row =>
    (instanceId == null || row.instanceId === instanceId) &&
    (!instanceName || normalize(row.instanceName) === normalize(instanceName))
  );
  if (matches.length !== 1) {
    const conflict = instanceId != null && instanceName && instances.some(row => row.instanceId === instanceId || normalize(row.instanceName) === normalize(instanceName));
    throw failure(conflict ? "INSTANCE_TARGET_CONFLICT" : matches.length > 1 ? "AMBIGUOUS_INSTANCE" : "INSTANCE_NOT_FOUND",
      "Target must match exactly one SQL instance in the requested environment.",
      { envCode, instanceId, instanceName }, matches);
  }
  return { ...matches[0], databases: [], source };
}

export async function resolveDatabaseCode(options = {}, dependencies = {}) {
  const profileId = options.profileId || process.env.MATRIX_PROFILE_ID || "zy";
  const profile = options.profile || await (dependencies.getProfile || getProfile)(profileId);
  const aliases = await loadAliases(profile);
  const requestedCode = options.dbCode || profile.defaultDbCode;
  if (!requestedCode) throw failure("MISSING_DB_CODE", "dbCode is required when no default database is configured.", { profileId });
  return pickExactKey(aliases.databaseAliases, requestedCode) || requestedCode;
}

export async function loadMatrixAliases() {
  return loadAliases(await getProfile(process.env.MATRIX_PROFILE_ID || "zy"));
}
