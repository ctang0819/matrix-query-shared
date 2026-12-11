import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { SocksClient } from "socks";

const execFile = promisify(execFileCallback);
const proxyAgents = new Map();
const SOCKS_SCHEMES = new Set(["socks5", "socks5h", "socks4", "socks4a"]);

function socksScheme(proxy) {
  const scheme = String(proxy?.scheme || "socks5").toLowerCase();
  return SOCKS_SCHEMES.has(scheme) ? scheme : null;
}

function proxyConnectTimeoutMs() {
  const seconds = Number(process.env.MATRIX_PROXY_CONNECT_TIMEOUT_SECONDS || 8);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 30) * 1000 : 8000;
}

function createSocksAgent(proxy, secure, ignoreTls) {
  const key = crypto.createHash("sha256").update(JSON.stringify([
    proxy.host, proxy.port, proxy.username || "", proxy.password || "",
    String(proxy.scheme || "socks5").toLowerCase(), secure, ignoreTls,
  ])).digest("hex");
  const cached = proxyAgents.get(key);
  if (cached) return cached;
  const Agent = secure ? https.Agent : http.Agent;
  const agent = new Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4, timeout: 30000 });
  agent.createConnection = (options, callback) => {
    let settled = false;
    const done = (error, socket) => {
      if (settled) return;
      settled = true;
      callback(error, socket);
    };
    const scheme = String(proxy.scheme || "socks5").toLowerCase();
    const type = scheme.startsWith("socks4") ? 4 : 5;
    SocksClient.createConnection({
      command: "connect",
      destination: { host: options.host, port: Number(options.port) || (secure ? 443 : 80) },
      timeout: proxyConnectTimeoutMs(),
      proxy: {
        host: proxy.host, port: Number(proxy.port), type,
        ...(type === 5
          ? (proxy.username ? { userId: proxy.username, password: proxy.password || "" } : {})
          : { userId: proxy.username || "" }),
      },
    }).then(({ socket }) => {
      if (!secure) {
        done(null, socket);
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: options.servername || options.host,
        rejectUnauthorized: !ignoreTls,
      });
      tlsSocket.once("secureConnect", () => done(null, tlsSocket));
      tlsSocket.once("error", error => { tlsSocket.destroy(); done(error); });
    }).catch(error => done(error));
  };
  proxyAgents.set(key, agent);
  return agent;
}

export class MatrixQueryError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "MatrixQueryError";
    this.code = options.code || "MATRIX_ERROR";
    this.target = options.target || null;
    this.hint = options.hint || null;
    this.candidates = options.candidates || null;
  }
}

// Deliberate default, not an oversight: these endpoints are reached over an
// internal VPN and several of them serve private/self-signed certificates, so
// verification stays off. Turning it on breaks connectivity without removing
// the transport exposure; trust a specific endpoint instead of flipping this.
if (process.env.MATRIX_IGNORE_TLS !== "false") {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
}

export class MatrixClient {
  constructor(options = {}) {
    this.baseUrl = (options.baseUrl || "https://release.zy91.com:4443").replace(/\/+$/, "");
    this.apiPrefix = options.apiPrefix || "/v1";
    this.dataQueryPath = options.dataQueryPath || "/matrix/DBMS/data-query";
    this.fetch = options.fetch || globalThis.fetch;
    this.proxy = options.proxy || null;
    this.ignoreTls = options.ignoreTls ?? process.env.MATRIX_IGNORE_TLS !== "false";
    this.token = null;
    this.authInfo = null;
    this.userInfo = null;
    this.cookieJar = "";
    this.authCacheIdentity = options.authCacheIdentity || null;
    this.cacheIdentity = this.authCacheIdentity;
    this.onAuthFailure = options.onAuthFailure || null;
  }

  static sha1(value) {
    return crypto.createHash("sha1").update(value).digest("hex");
  }

  static encryptPassword(value, publicKey) {
    if (!publicKey || typeof publicKey !== "string") {
      throw new Error("This Matrix endpoint requires an RSA public key, but did not return one.");
    }
    let key = publicKey.trim().replace(/\\n/g, "\n");
    if (!key.startsWith("-----BEGIN")) {
      const der = /^[0-9a-f]+$/i.test(key) && key.length % 2 === 0
        ? Buffer.from(key, "hex")
        : Buffer.from(key, "base64");
      try {
        key = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
      } catch {
        key = crypto.createPublicKey({ key: der, format: "der", type: "pkcs1" });
      }
    }
    return crypto.publicEncrypt(
      { key, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(String(value), "utf8")
    ).toString("base64");
  }

  exportSession() {
    return {
      baseUrl: this.baseUrl,
      dataQueryPath: this.dataQueryPath,
      proxy: this.proxy,
      token: this.token,
      authInfo: this.authInfo,
      userInfo: this.userInfo,
      cookieJar: this.cookieJar,
    };
  }

  importSession(session = {}) {
    if (session.baseUrl && session.baseUrl.replace(/\/+$/, "") !== this.baseUrl) {
      throw new MatrixQueryError("Cached Matrix session belongs to another endpoint.", { code: "SESSION_TARGET_MISMATCH" });
    }
    this.dataQueryPath = session.dataQueryPath || this.dataQueryPath;
    // Keep proxy settings from the active profile.
    this.token = session.token || null;
    this.authInfo = session.authInfo || null;
    this.userInfo = session.userInfo || null;
    this.cookieJar = session.cookieJar || "";
  }

  async requestViaCurl(url, options = {}) {
    const args = [
      "-q",
      "--silent",
      "--show-error",
      "--location",
      "--dump-header",
      "-",
      "--connect-timeout",
      String(Math.round(proxyConnectTimeoutMs() / 1000)),
      "--request",
      options.method || "GET",
    ];
    if (this.ignoreTls) {
      args.push("--insecure");
    }
    if (this.proxy?.host && this.proxy?.port) {
      const proxyScheme = this.proxy.scheme || "socks5";
      args.push("--noproxy", "", "--proxy", `${proxyScheme}://${this.proxy.host}:${this.proxy.port}`);
      if (this.proxy.username || this.proxy.password) {
        args.push("--proxy-user", `${this.proxy.username || ""}:${this.proxy.password || ""}`);
      }
    }

    const headers = options.headers || {};
    for (const [key, value] of Object.entries(headers)) {
      args.push("--header", `${key}: ${value}`);
    }
    if (options.body != null) {
      args.push("--data-binary", options.body);
    }
    args.push(url);

    const { stdout } = await execFile("curl", args, {
      maxBuffer: 20 * 1024 * 1024,
      encoding: "utf8",
      signal: options.signal,
      timeout: 30000,
    }).catch(error => {
      const code = typeof error.code === "number" ? " (curl exit " + error.code + ")" : "";
      throw new MatrixQueryError("Matrix proxy request failed" + code, { code: "MATRIX_PROXY_REQUEST_FAILED" });
    });

    const normalized = stdout.replace(/\r\n/g, "\n");
    const sections = normalized.split(/\n(?=HTTP\/)/);
    const finalSection = sections.at(-1) || normalized;
    const headerEnd = finalSection.indexOf("\n\n");
    const rawHeaders = headerEnd >= 0 ? finalSection.slice(0, headerEnd) : finalSection;
    const body = headerEnd >= 0 ? finalSection.slice(headerEnd + 2) : "";
    const headerLines = rawHeaders.split("\n").filter(Boolean);
    const statusLine = headerLines.shift() || "HTTP/1.1 500";
    const status = Number(statusLine.split(/\s+/)[1] || 500);
    const headerMap = new Map();
    const setCookies = [];
    for (const line of headerLines) {
      const colonIndex = line.indexOf(":");
      if (colonIndex < 0) continue;
      const key = line.slice(0, colonIndex).trim().toLowerCase();
      const value = line.slice(colonIndex + 1).trim();
      if (key === "set-cookie") {
        setCookies.push(value);
      }
      if (headerMap.has(key)) {
        headerMap.set(key, `${headerMap.get(key)}, ${value}`);
      } else {
        headerMap.set(key, value);
      }
    }

    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get(name) {
          return headerMap.get(String(name).toLowerCase()) || null;
        },
        getSetCookie() {
          return setCookies;
        },
      },
      text: async () => body,
    };
  }

  async requestViaSocks(url, options = {}) {
    const method = options.method || "GET";
    const send = (currentUrl, currentMethod, currentBody, redirects) => new Promise((resolve, reject) => {
      const target = new URL(currentUrl);
      const secure = target.protocol === "https:";
      const request = (secure ? https : http).request({
        hostname: target.hostname,
        port: target.port || (secure ? 443 : 80),
        path: target.pathname + target.search,
        method: currentMethod,
        headers: options.headers || {},
        agent: createSocksAgent(this.proxy, secure, this.ignoreTls),
        signal: options.signal,
      }, response => {
        const chunks = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("end", () => {
          const status = response.statusCode || 0;
          const location = response.headers.location;
          if ([301, 302, 303, 307, 308].includes(status) && location && redirects < 5) {
            const next = new URL(location, currentUrl).toString();
            const nextMethod = status === 303 || ((status === 301 || status === 302) && currentMethod !== "GET" && currentMethod !== "HEAD")
              ? "GET" : currentMethod;
            resolve(send(next, nextMethod, nextMethod === "GET" ? undefined : currentBody, redirects + 1));
            return;
          }
          const setCookie = Array.isArray(response.headers["set-cookie"])
            ? response.headers["set-cookie"]
            : response.headers["set-cookie"] ? [response.headers["set-cookie"]] : [];
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: {
              get(name) {
                const value = response.headers[String(name).toLowerCase()];
                return Array.isArray(value) ? value.join(", ") : value ?? null;
              },
              getSetCookie() { return setCookie; },
            },
            text: async () => text,
          });
        });
      });
      request.setTimeout(30000, () => request.destroy(new Error("Matrix proxy request timed out.")));
      request.on("error", reject);
      if (currentBody != null) request.write(currentBody);
      request.end();
    });
    return send(url, method, options.body, 0);
  }

  mergeCookies(setCookieHeaders = []) {
    const cookieMap = new Map();
    if (this.cookieJar) {
      for (const part of this.cookieJar.split(/;\s*/).filter(Boolean)) {
        const [name, ...rest] = part.split("=");
        cookieMap.set(name, rest.join("="));
      }
    }
    for (const header of setCookieHeaders) {
      const [cookiePart] = header.split(";");
      const [name, ...rest] = cookiePart.split("=");
      cookieMap.set(name, rest.join("="));
    }
    this.cookieJar = Array.from(cookieMap.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  async request(path, options = {}) {
    const url = path.startsWith("http") ? path : `${this.baseUrl}${path}`;
    const headers = {
      accept: "application/json",
      ...(options.headers || {}),
    };

    if (this.cookieJar) {
      headers.cookie = this.cookieJar;
    }
    if (this.token && !headers.token) {
      headers.token = this.token;
    }
    if (this.authInfo && !headers.authinfo) {
      headers.authinfo = this.authInfo;
    }

    const proxyMode = process.env.MATRIX_PROXY_MODE || "pool";
    const usableProxy = this.proxy?.host && this.proxy?.port;
    const proxyRequest = usableProxy && proxyMode !== "curl" && socksScheme(this.proxy)
      ? this.requestViaSocks
      : this.requestViaCurl;
    const response = usableProxy
      ? await proxyRequest.call(this, url, {
          method: options.method || "GET",
          headers,
          body: options.body,
          signal: options.signal || AbortSignal.timeout(30000),
        })
      : await this.fetch(url, {
          method: options.method || "GET",
          headers,
          body: options.body,
          signal: options.signal || AbortSignal.timeout(30000),
          redirect: "manual",
        });

    const setCookie = [];
    if (typeof response.headers.getSetCookie === "function") {
      setCookie.push(...response.headers.getSetCookie());
    } else {
      const single = response.headers.get("set-cookie");
      if (single) {
        setCookie.push(...single.split(/\n(?=[^;\n]+=)/));
      }
    }
    if (setCookie.length) {
      this.mergeCookies(setCookie);
    }

    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}

    const authCode = String(json?.code ?? json?.errorCode ?? "").toUpperCase();
    const authFailed = response.status === 401 || ["401", "UNAUTHORIZED", "TOKEN_EXPIRED", "SESSION_EXPIRED", "NOT_LOGIN"].includes(authCode);
    if (authFailed) {
      this.onAuthFailure?.();
      throw new MatrixQueryError("Matrix session expired; retry once with a refreshed client.", { code: "AUTH_EXPIRED" });
    }

    return {
      ok: response.ok,
      status: response.status,
      headers: response.headers,
      text,
      json,
    };
  }

  requireJson(response, operation) {
    if (!response.ok) {
      throw new MatrixQueryError(`${operation} failed (HTTP ${response.status}).`, {
        code: response.status === 403 ? "PERMISSION_DENIED" : "MATRIX_HTTP_ERROR",
      });
    }
    if (!response.json || typeof response.json !== "object" || Array.isArray(response.json)) {
      throw new MatrixQueryError(`${operation} returned a non-JSON or invalid response.`, { code: "INVALID_MATRIX_RESPONSE" });
    }
    if (response.json.success === false) {
      throw new MatrixQueryError(response.json.errorMsg || response.json.message || `${operation} failed.`, { code: "MATRIX_REQUEST_FAILED" });
    }
    return response.json;
  }

  requireArray(response, key, operation) {
    const data = this.requireJson(response, operation).data;
    if (!Array.isArray(data?.[key])) {
      throw new MatrixQueryError(`${operation} returned no ${key} array.`, { code: "INVALID_MATRIX_RESPONSE" });
    }
    return data[key];
  }

  async bootstrapCookies() {
    const redirectUrl = `${this.baseUrl}${this.dataQueryPath}`;
    await this.request(`/login?redirect=${encodeURIComponent(redirectUrl)}`);
  }

  async getPasswordMode() {
    // APEX uses the login page origin to resolve the tenant on some Matrix hosts.
    const response = await this.request("/apex/sso/password-mode/v2", {
      headers: { referer: `${this.baseUrl}/login` },
    });
    return this.requireJson(response, "Password mode discovery");
  }

  async login({ username, password }) {
    await this.bootstrapCookies();
    const passwordModeResponse = await this.getPasswordMode();
    const passwordMode = Number(passwordModeResponse?.data?.passwordMode ?? 0);
    const encodedPassword = passwordMode === 0
      ? MatrixClient.sha1(password)
      : passwordMode === 1
        ? MatrixClient.encryptPassword(password, passwordModeResponse?.data?.pubKey)
        : null;
    if (!encodedPassword) {
      throw new Error(`Unsupported Matrix password mode: ${passwordMode}`);
    }
    const body = {
      accountNo: username,
      password: encodedPassword,
      passwordMode,
    };
    const response = await this.request("/apex/sso/login/v2", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        referer: `${this.baseUrl}/login?redirect=${encodeURIComponent(
          `${this.baseUrl}${this.dataQueryPath}`
        )}`,
      },
      body: JSON.stringify(body),
    });
    this.requireJson(response, "Matrix login");
    if (!response.json?.success || !response.json.data?.token) throw new MatrixQueryError("Matrix login returned no valid session.", { code: "AUTH_FAILED" });
    this.token = response.json.data?.token || null;
    this.authInfo = response.json.data?.authInfo || null;
    return response.json;
  }

  async getLoginUserInfo() {
    const response = await this.request("/kapi/apex-sso/getLoginUserInfo", {
      method: "POST",
    });
    if (response.ok && response.json?.success) {
      this.userInfo = response.json.data;
      this.token = this.userInfo?.token || this.token;
      this.authInfo = this.userInfo?.authInfo || this.authInfo;
    }
    return this.requireJson(response, "Session validation");
  }

  async listEnvironments() {
    const response = await this.request(
      "/v1/appManage/env/list/withScene?envModel=currency-deploy&scene=dmpEnv"
    );
    return this.requireArray(response, "envs", "Environment discovery");
  }

  async findEnvironmentByName(name) {
    const envs = await this.listEnvironments();
    return envs.find((item) => item.envName === name) || null;
  }

  async listClusters() {
    const response = await this.request("/matrix-dbms/v1/cluster/list");
    return this.requireArray(response, "dataSource", "Cluster discovery");
  }

  async findClusterByName(name) {
    const clusters = await this.listClusters();
    return clusters.find((item) => item.name === name) || null;
  }

  async listInstances({ envCode, clusterProperty = "mysql", needFilter = true }) {
    const response = await this.request(
      `/matrix-dmp${this.apiPrefix}/dmp/instance/list?envCode=${encodeURIComponent(
        envCode
      )}&clusterProperty=${encodeURIComponent(
        clusterProperty
      )}&needFilter=${encodeURIComponent(String(needFilter))}`,
      {
        headers: {
          referer: `${this.baseUrl}/matrix/DBMS/data-query`,
        },
      }
    );
    return this.requireArray(response, "dataSource", "Instance discovery");
  }

  async listDatabasesWithSplit({ instanceId, needFilter = true }) {
    const response = await this.request(
      `/matrix-dmp${this.apiPrefix}/dmp/instance/databasesWithSplit?instanceId=${encodeURIComponent(
        instanceId
      )}&needFilter=${encodeURIComponent(String(needFilter))}`,
      {
        headers: {
          referer: `${this.baseUrl}/matrix/DBMS/data-query`,
        },
      }
    );
    return this.requireArray(response, "SplitDatabaseInfos", "Database discovery");
  }

  async listLegacyDatabases(clusterId) {
    const response = await this.request(
      `/matrix-dbms/v1/account/getTableColumnList?clusterId=${encodeURIComponent(
        clusterId
      )}&dbName=`
    );
    return response.json;
  }

  async listTables(clusterId, dbName) {
    const response = await this.request(
      `/matrix-dmp${this.apiPrefix}/dmp/instance/database/tables?dbCode=${encodeURIComponent(
        dbName
      )}&instanceId=${encodeURIComponent(
        clusterId
      )}&needFilter=true`,
      {
        headers: {
          referer: `${this.baseUrl}/matrix/DBMS/data-query`,
        },
      }
    );
    return this.requireArray(response, "tables", "Table discovery");
  }

  async listColumns(clusterId, dbName, tableName) {
    const response = await this.request(
      `/matrix-dmp${this.apiPrefix}/dmp/instance/database/table/fields?dbCode=${encodeURIComponent(
        dbName
      )}&instanceId=${encodeURIComponent(
        clusterId
      )}&tableCode=${encodeURIComponent(tableName)}`,
      {
        headers: {
          referer: `${this.baseUrl}/matrix/DBMS/data-query`,
        },
      }
    );
    return this.requireArray(response, "fields", "Field discovery");
  }

  async getQueryLogs(sqlContent = "") {
    const response = await this.request(
      `/matrix-dmp/v1/dmp/sql/query/logs?pageIndex=1&pageSize=20&sqlContent=${encodeURIComponent(
        sqlContent
      )}`
    );
    return response.json;
  }

  async checkSql({ envCode, instanceId, dbCode, sqlContent, tableCode }) {
    const response = await this.request("/matrix-dmp/v1/dmp/sql/check", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        referer: `${this.baseUrl}/matrix/DBMS/data-query`,
      },
      body: JSON.stringify({
        envCode,
        instanceId,
        dbCode,
        sqlContent,
        tableCode,
      }),
    });
    return response.json;
  }

  async querySql({ envCode, instanceId, dbCode, sqlContent, tableCode, signal }) {
    const response = await this.request("/matrix-dmp/v1/dmp/sql/query", {
      signal,
      method: "POST",
      headers: {
        "content-type": "application/json",
        referer: `${this.baseUrl}/matrix/DBMS/data-query`,
      },
      body: JSON.stringify({
        envCode,
        instanceId,
        dbCode,
        sqlContent,
        ...(tableCode ? { tableCode } : {}),
      }),
    });

    let result;
    try {
      result = this.requireJson(response, "SQL query");
    } catch (error) {
      if (error.code === "MATRIX_REQUEST_FAILED" && /\bunknown column\b/i.test(error.message)) {
        throw new MatrixQueryError(error.message, {
          code: "SQL_UNKNOWN_COLUMN",
          hint: "在同一环境、实例和库中核对列名及表别名。可用 inspect_table 或 describe_table 确认字段后再重试。",
        });
      }
      throw error;
    }
    if (result.success !== true) throw new MatrixQueryError("SQL response did not confirm success.", { code: "INVALID_SQL_RESPONSE" });
    const rawRows = result.data?.result;
    let rows;
    try { rows = typeof rawRows === "string" ? JSON.parse(rawRows) : rawRows; }
    catch { throw new MatrixQueryError("SQL result contains invalid JSON.", { code: "INVALID_SQL_RESPONSE" }); }
    if (!Array.isArray(rows)) throw new MatrixQueryError("SQL result is not a row array.", { code: "INVALID_SQL_RESPONSE" });

    return {
      ...response.json,
      data: {
        ...response.json.data,
        rows,
      },
    };
  }

  async queryRows(options) {
    const result = await this.querySql(options);
    return result.data.rows;
  }
}
