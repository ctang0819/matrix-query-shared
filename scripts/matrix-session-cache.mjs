import { measureQueryStage, recordAuthMode } from './matrix-query-timing.mjs';
import crypto from "node:crypto";
import { mkdir, readFile, writeFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { SESSION_CACHE_PATH } from "./matrix-cache-paths.mjs";
import { MatrixClient, MatrixQueryError } from "./matrix-client.mjs";

const clone = value => structuredClone(value);
const normalizeBaseUrl = value => (value || "https://release.zy91.com:4443").replace(/\/+$/, "");
const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** No raw credentials enter metadata keys or diagnostic results. */
export function authenticationCacheIdentity({ baseUrl, username, password, proxy, profileId } = {}) {
  return hash({
    version: 2,
    baseUrl: normalizeBaseUrl(baseUrl),
    profileId: profileId || process.env.MATRIX_PROFILE_ID || null,
    username: username || null,
    password: password || null,
    proxy: proxy ? [proxy.scheme || "socks5", proxy.host || "", proxy.port || null, proxy.username || "", proxy.password || ""] : null,
  });
}

function sessionTtlMs() {
  const hours = Number(process.env.MATRIX_SESSION_CACHE_TTL_HOURS ?? 12);
  return Number.isFinite(hours) ? (hours <= 0 ? Infinity : hours * 3_600_000) : 12 * 3_600_000;
}

function validationTtlMs() {
  const seconds = Number(process.env.MATRIX_AUTH_VALIDATION_TTL_SECONDS ?? 300);
  return Number.isFinite(seconds) ? Math.max(0, Math.min(seconds, 300)) * 1000 : 300_000;
}

export function createSessionStore(filePath = SESSION_CACHE_PATH) {
  let queue = Promise.resolve();
  async function read() {
    try {
      const data = JSON.parse(await readFile(filePath, "utf8"));
      return data && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch (error) {
      if (error.code === "ENOENT" || error instanceof SyntaxError) return {};
      throw error;
    }
  }
  function update(mutator) {
    queue = queue.catch(() => undefined).then(async () => {
      const cache = await read();
      mutator(cache);
      await mkdir(path.dirname(filePath), { recursive: true });
      const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(tempPath, JSON.stringify(cache), { encoding: "utf8", mode: 0o600 });
        await rename(tempPath, filePath);
      } finally {
        await unlink(tempPath).catch(error => { if (error.code !== "ENOENT") throw error; });
      }
    });
    return queue;
  }
  return {
    async get(key) { await queue; return (await read())[key] || null; },
    set(key, entry) { return update(cache => { cache[key] = entry; }); },
    delete(key) { return update(cache => { delete cache[key]; }); },
  };
}

/** Each caller receives a fresh client; only validated auth snapshots are shared. */
export function createAuthenticationManager({
  createClient = options => new MatrixClient(options),
  store = createSessionStore(),
  now = Date.now,
  validationTtl = validationTtlMs,
  sessionTtl = sessionTtlMs,
} = {}) {
  const snapshots = new Map();
  const inFlight = new Map();
  const invalidated = new Set();

  return function authenticate(options = {}) {
    return measureQueryStage('authMs', () => authenticateSession(options));
  };

  async function authenticateSession(options) {
    const baseUrl = normalizeBaseUrl(options.baseUrl);
    const identity = authenticationCacheIdentity({ ...options, baseUrl });
    const invalidate = () => { snapshots.delete(identity); invalidated.add(identity); };
    const newClient = () => createClient({ ...options, baseUrl, authCacheIdentity: identity, onAuthFailure: invalidate });
    const cached = snapshots.get(identity);
    const isValidated = cached && !invalidated.has(identity) && now() - cached.validatedAt < validationTtl();
    let snapshot = isValidated ? cached : null;
    if (snapshot) recordAuthMode('memory');
    if (!snapshot) {
      if (!inFlight.has(identity)) {
        const pending = (async () => {
          recordAuthMode('sessionCheck');
          const client = newClient();
          const disk = invalidated.has(identity) ? null : await store.get(identity);
          const prior = cached || disk;
          let valid = false;
          if (!invalidated.has(identity) && prior?.session && now() - prior.updatedAt <= sessionTtl()) {
            client.importSession(clone(prior.session));
            try { valid = (await client.getLoginUserInfo())?.success === true; }
            catch (error) {
              // A transport or parsing error is not evidence of expired credentials.
              if (!["AUTH_EXPIRED", "AUTH_FAILED", "MATRIX_REQUEST_FAILED", "SESSION_TARGET_MISMATCH"].includes(error.code)) throw error;
            }
          }
          if (!valid) {
            recordAuthMode('login');
            if (!options.username || !options.password) {
              throw new MatrixQueryError("Provide the configured Matrix account; no validated session matches this identity.", { code: "AUTH_REQUIRED" });
            }
            // Fresh instance avoids retaining cookies from an invalid identity.
            const loginClient = newClient();
            await loginClient.login({ username: options.username, password: options.password });
            const info = await loginClient.getLoginUserInfo();
            if (info?.success !== true) throw new MatrixQueryError("Matrix session could not be validated.", { code: "AUTH_FAILED" });
            client.importSession(loginClient.exportSession());
          }
          const result = { session: clone(client.exportSession()), updatedAt: now(), validatedAt: now() };
          // Active proxy comes from config; avoid persisting another copy of proxy credentials.
          delete result.session.proxy;
          await store.set(identity, { session: result.session, updatedAt: result.updatedAt });
          invalidated.delete(identity);
          snapshots.set(identity, result);
          return result;
        })().finally(() => inFlight.delete(identity));
        inFlight.set(identity, pending);
      } else {
        recordAuthMode('sharedWait');
      }
      snapshot = await inFlight.get(identity);
    }
    const client = newClient();
    client.importSession(clone(snapshot.session));
    return client;
  }
}

export const createAuthenticatedClient = createAuthenticationManager();
