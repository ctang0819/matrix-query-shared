import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultCacheDir, getProfile, readSettings, saveProfiles } from "./profile-store.mjs";
import { createAuthenticatedClient } from "./matrix-session-cache.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { bindings, cacheInventory, effectiveProfile, fixedTargets, mergeWizardSlots, normalizeProfile, pluginInventory, WIZARD_PRESETS } from "./config-ui-inventory.mjs";
const exec = promisify(execFile);
const refreshing = new Set();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = path.join(ROOT, "ui", "config.html");
const WIZARD_PAGE = path.join(ROOT, "ui", "wizard.html");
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
  if (request.method === "GET" && url.pathname === "/wizard") return send(response, 200, await readFile(WIZARD_PAGE), "text/html; charset=utf-8");
  if (request.method === "GET" && url.pathname === "/api/wizard/state") {
    const { profiles, slots } = await readSettings();
    const bound = bindings(slots);
    return send(response, 200, JSON.stringify({
      // profileId is the slot binding (yh may be stored as connection-1);
      // saving a preset must update that profile, never create a duplicate.
      presets: WIZARD_PRESETS.map(preset => {
        const profileId = bound[preset.id] || preset.id;
        return { ...preset, profileId, configured: Boolean(profiles[profileId]) };
      }),
      configuredIds: Object.keys(profiles),
      firstRun: Object.keys(profiles).length === 0,
    }));
  }
  if (request.method === "POST" && url.pathname === "/api/wizard/verify") {
    try {
      const draft = await readBody(request);
      // Blank passwords mean "keep the stored one" for already-configured
      // profiles — both for login and for the proxy, whose secret never
      // reaches the browser.
      const previous = (await readSettings()).profiles[String(draft.id || "").trim().toLowerCase()];
      const merged = {
        credentials: {
          username: String(draft.credentials?.username || "").trim(),
          password: draft.credentials?.password || previous?.credentials?.password || "",
        },
        proxy: draft.proxy?.host ? {
          ...draft.proxy,
          password: draft.proxy.password || previous?.proxy?.password || "",
        } : previous?.proxy?.host ? previous.proxy : undefined,
      };
      const client = await createAuthenticatedClient({
        username: merged.credentials.username,
        password: merged.credentials.password,
        baseUrl: new URL(draft.baseUrl).origin,
        proxy: merged.proxy?.host ? merged.proxy : undefined,
      });
      if (!client.userInfo) throw new Error("未能验证登录会话。");
      let environments = [];
      try { environments = await client.listEnvironments(); } catch {}
      return send(response, 200, JSON.stringify({
        ok: true,
        user: client.userInfo?.name || client.userInfo?.username || "connected",
        environments,
      }));
    } catch (error) {
      return send(response, 502, JSON.stringify({ ok: false, error: "连接失败。请检查服务地址、代理和登录配置。" }));
    }
  }
  if (request.method === "POST" && url.pathname === "/api/wizard/complete") {
    try {
      const body = await readBody(request);
      const { profiles: previous, slots: previousSlots } = await readSettings();
      const profiles = { ...previous };
      const saved = [];
      for (const item of body.profiles || []) {
        const id = String(item.id || "").trim().toLowerCase();
        profiles[id] = normalizeProfile(item, previous[id] || {});
        saved.push(id);
      }
      if (!saved.length) throw new Error("向导未选择任何医院。");
      await saveProfiles(profiles, { ...previousSlots, ...mergeWizardSlots(previousSlots, profiles) });
      return send(response, 200, JSON.stringify({ ok: true, saved, total: Object.keys(profiles).length }));
    } catch (error) {
      return send(response, 400, JSON.stringify({ error: error.message || "向导保存失败。" }));
    }
  }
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
        profiles[id] = normalizeProfile(item, previous[id] || {});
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
