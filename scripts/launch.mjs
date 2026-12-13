import { defaultCacheDir, getProfile, readSettings } from "./profile-store.mjs";

const slot = process.argv[2] || process.env.MATRIX_PROFILE_SLOT || "zy";
const { slots } = await readSettings();
const profileId = ["hbos", "fygs", "td"].includes(slot) ? slot : slots[slot] || slot;
const profile = await getProfile(profileId);

process.env.MATRIX_PROFILE_ID = profileId;
process.env.MATRIX_TOOL_PREFIX = slot;
process.env.MATRIX_CACHE_DIR = profile.cacheDir || defaultCacheDir(profileId);
for (const type of ["instances", "databases", "tables"]) {
  const suffix = type.toUpperCase();
  process.env[`MATRIX_CACHE_${suffix}_ENABLED`] ??= "true";
  // "0" used to mean never expire, so tables added or altered in production
  // stayed invisible until a caller passed refresh:true by hand. 24h keeps the
  // cache useful without serving week-old columns.
  process.env[`MATRIX_CACHE_${suffix}_TTL_HOURS`] ??= "24";
}
process.env.MATRIX_SESSION_CACHE_TTL_HOURS = String(profile.sessionTtlHours ?? 12);

await import("./matrix-mcp-server.mjs");
