import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultCacheDir, getProfile, readSettings, saveProfiles } from "./profile-store.mjs";
import { createAuthenticatedClient } from "./matrix-session-cache.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { bindings, cacheInventory, effectiveProfile, fixedTargets, pluginInventory } from "./config-ui-inventory.mjs";
const exec = promisify(execFile);
const refreshing = new Set();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = path.join(ROOT, "ui", "config.html");
const MAX_BODY = 1024 * 1024;

function allowedRequest(request) {
  const host = request.headers.host || "";
  const origin = request.headers.origin;
  return ["127.0.0.1", "localhost"].includes(host.split(":")[0]) &&
    (!origin || origin === `http://${host}`);
}

function send(response, status, body, type = "application/json; charset=utf-8") {
  response.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
  });
  response.end(body);
}

async function readBody(request) {
  let raw = "";
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > MAX_BODY) throw new Error("Request body too large.");
  }
  return JSON.parse(raw || "{}");
}

function publicProfile(id, profile) {
  return {
    ...effectiveProfile({ ...profile, id }),
    id,
    credentials: { username: profile.credentials?.username || "", password: "", hasPassword: Boolean(profile.credentials?.password) },
    proxy: { ...effectiveProfile({ ...profile, id }).proxy, password: "", hasPassword: Boolean(profile.proxy?.password) },
  };
}

const server = createServer(async (request, response) => {
  if (!allowedRequest(request)) return send(response, 403, JSON.stringify({ error: "Local access only." }));
  const url = new URL(request.url || "/", "http://127.0.0.1");
  if (request.method === "GET" && url.pathname === "/") return send(response, 200, await readFile(PAGE), "text/html; charset=utf-8");
  if (request.method === "GET" && url.pathname === "/api/config") {
    const { profiles, slots } = await readSettings();
    return send(response, 200, JSON.stringify({ profiles: Object.entries(profiles).map(([id, profile]) => publicProfile(id, profile)), slots: bindings(slots), plugins: await pluginInventory(slots) }));
  }
  if (request.method === "GET" && url.pathname === "/api/cache") {
    try {
      const profile = effectiveProfile(await getProfile(url.searchParams.get("profileId")));
      return send(response, 200, JSON.stringify(await cacheInventory(profile)));
    } catch { return send(response, 404, JSON.stringify({ error: "找不到此连接。" })); }
  }
  if (request.method === "PUT" && url.pathname === "/api/config") {
    try {
      const body = await readBody(request);
      const { profiles: previous, slots: previousSlots } = await readSettings();
      const profiles = {};
      for (const item of body.profiles || []) {
        const id = String(item.id || "").trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) throw new Error(`Invalid profile id: ${id}`);
        const baseUrl = new URL(item.baseUrl);
        if (!["http:", "https:"].includes(baseUrl.protocol)) throw new Error("Endpoint must use HTTP or HTTPS.");
        const old = previous[id] || {};
        profiles[id] = {
          ...old,
          name: String(item.name || id).trim() || id,
          hospital: String(item.hospital || item.name || id).trim() || id,
          baseUrl: baseUrl.origin,
          envCode: String(item.envCode || "").trim(),
          defaultInstanceName: String(item.defaultInstanceName || "").trim(),
          defaultInstanceId: Number(item.defaultInstanceId || 0) || undefined,
          defaultDbCode: String(item.defaultDbCode || "").trim(),
          clusterProperty: String(item.clusterProperty || "mysql").trim() || "mysql",
          credentials: {
            username: String(item.credentials?.username || "").trim(),
            password: item.credentials?.password || old.credentials?.password || "",
          },
          proxy: {
            scheme: String(item.proxy?.scheme || "socks5h").trim(),
            host: String(item.proxy?.host || "").trim(),
            port: Number(item.proxy?.port || 0) || undefined,
            username: String(item.proxy?.username || "").trim(),
            password: item.proxy?.password || old.proxy?.password || "",
          },
          cacheDir: item.cacheDir ? path.resolve(String(item.cacheDir).trim()) : defaultCacheDir(id),
          sessionTtlHours: Number(item.sessionTtlHours ?? 12),
          locateInstances: Array.isArray(item.locateInstances) ? item.locateInstances.map(String) : [],
          aliases: item.aliases || {},
        };
      }
      const slots = bindings(previousSlots);
      for (const slot of Object.keys(slots)) {
        const profileId = fixedTargets[slot] ? slot : String(body.slots?.[slot] ?? slots[slot]);
        if (!Object.hasOwn(profiles, profileId)) throw new Error("插件「" + slot + "」需要绑定一个已保存的连接。");
        slots[slot] = profileId;
      }
      await saveProfiles(profiles, slots);
      return send(response, 200, JSON.stringify({ ok: true, profiles: Object.keys(profiles).length, slots }));
    } catch (error) {
      return send(response, 400, JSON.stringify({ error: error.message || "Configuration could not be saved." }));
    }
  }
  if (request.method === "POST" && url.pathname === "/api/test") {
    try {
      const { profileId } = await readBody(request);
      const profile = effectiveProfile(await getProfile(profileId));
      const client = await createAuthenticatedClient({
        username: profile.credentials?.username,
        password: profile.credentials?.password,
        baseUrl: profile.baseUrl,
        proxy: profile.proxy?.host ? profile.proxy : undefined,
      });
      if (!client.userInfo) throw new Error("未能验证登录会话。");
      return send(response, 200, JSON.stringify({ ok: true, user: client.userInfo?.name || client.userInfo?.username || "connected" }));
    } catch (error) {
      return send(response, 502, JSON.stringify({ ok: false, error: "连接失败。请检查服务地址、代理和登录配置。" }));
    }
  }
  if (request.method === "POST" && url.pathname === "/api/cache/refresh") {
    try {
      const { profileId } = await readBody(request);
      const profile = effectiveProfile(await getProfile(profileId));
      if (refreshing.has(profile.cacheDir)) return send(response, 409, JSON.stringify({ error: "此缓存正在刷新。" }));
      refreshing.add(profile.cacheDir);
      try {
        const { stdout } = await exec(process.execPath, [path.join(ROOT, "scripts", "config-ui-cache-worker.mjs"), profile.id], {
          timeout: 300000, env: { ...process.env, MATRIX_CACHE_DIR: profile.cacheDir || defaultCacheDir(profile.id), MATRIX_SESSION_CACHE_TTL_HOURS: String(profile.sessionTtlHours ?? 12) },
        });
        return send(response, 200, JSON.stringify({ ok: true, summary: JSON.parse(stdout) }));
      } finally { refreshing.delete(profile.cacheDir); }
    } catch (error) {
      return send(response, 502, JSON.stringify({ ok: false, error: "刷新未完成。请先测试连接，然后重试。" }));
    }
  }
  if (request.method === "POST" && url.pathname === "/api/options") {
    try {
      const { profileId, envCode, clusterProperty = "mysql", instanceId } = await readBody(request);
      const profile = effectiveProfile(await getProfile(profileId));
      const client = await createAuthenticatedClient({
        username: profile.credentials?.username,
        password: profile.credentials?.password,
        baseUrl: profile.baseUrl,
        proxy: profile.proxy?.host ? profile.proxy : undefined,
      });
      const environments = await client.listEnvironments();
      const effectiveEnvCode = fixedTargets[profile.id]?.envCode || (environments.some((item) => item.envCode === envCode)
        ? envCode
        : environments.find((item) => item.envCode === profile.envCode)?.envCode || "");
      const instances = effectiveEnvCode
        ? await client.listInstances({ envCode: effectiveEnvCode, clusterProperty })
        : [];
      const databases = instanceId
        ? await client.listDatabasesWithSplit({ instanceId })
        : [];
      return send(response, 200, JSON.stringify({ environments, envCode: effectiveEnvCode, instances, databases }));
    } catch (error) {
      return send(response, 502, JSON.stringify({ error: "读取 Matrix 选项失败。请检查连接。" }));
    }
  }
  send(response, 404, JSON.stringify({ error: "Not found." }));
});

const requestedPort = Number(process.env.MATRIX_CONFIG_PORT || 4178);
server.listen(requestedPort, "127.0.0.1", () => {
  const address = server.address();
  process.stdout.write(`Matrix configuration page: http://127.0.0.1:${address.port}\n`);
});
