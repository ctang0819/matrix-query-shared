import { registerDiagnosisArchive } from './matrix-diagnosis-archive.mjs';
import { registerCoreTools } from './matrix-core-tools.mjs';
import { prepareReadOnlySql } from './matrix-sql.mjs';
import { registerHbosOpsTools } from "./matrix-hbos-ops.mjs";
import { traceApi, registerTraceDiscoveryTools } from "./matrix-traces.mjs";
import { registerXxlJobTools } from "./matrix-xxljob.mjs";
import { TD_SQL, TD_PROXY, registerTdTools } from "./matrix-td.mjs";
import { registerMqTools } from './matrix-mq.mjs';
import { resolveLogEnv, logApi, logOutputSchema, logStatsSchema, queryLogStats, queryLogs, registerScopedLogTools } from './matrix-logs.mjs';
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getProfile, readSettings } from "./profile-store.mjs";
import { createAuthenticatedClient } from "./matrix-session-cache.mjs";
import { measureQueryStage, withQueryTiming } from "./matrix-query-timing.mjs";
import { MatrixQueryError } from "./matrix-client.mjs";
import { HBOS_TEST, scopeHbosClient } from "./matrix-hbos-scope.mjs";
import { FYGS_PRODUCTION_A, scopeFygsClient, registerFygsLogTools, registerFygsTraceTools } from "./matrix-fygs-scope.mjs";
import { registerMonitorTools, monitorResources } from "./matrix-monitor.mjs";
import { registerDeploymentsTool } from "./matrix-deployments.mjs";
import { registerIncidentTool } from "./matrix-incident.mjs";
import { registerArthasTools, registerPodTools, runPodShellCommand } from "./matrix-arthas.mjs";
import { registerHnxkMqTools } from "./matrix-hnxk-mq.mjs";
import { buildCapabilityManifest } from "./matrix-capabilities.mjs";
import { createDiagnosisRecorder, buildDiagnosisReplay, summarizeToolResult } from "./matrix-diagnosis-replay.mjs";
import {
  clearMetadataCache,
  findCachedTables,
  listCachedDatabases,
  listCachedEnvironments,
  listCachedFields,
  listCachedInstances,
  listCachedTables,
  warmMetadataCache,
} from "./matrix-metadata-cache.mjs";
import {
  resolveDatabaseCode,
  resolveInstanceTarget,
} from "./matrix-target-resolver.mjs";

const PROFILE_ID = process.env.MATRIX_PROFILE_ID || "zy";
const TOOL_PREFIX = process.env.MATRIX_TOOL_PREFIX || PROFILE_ID;
const HBOS_SLOT = TOOL_PREFIX === "hbos";
const FYGS_SLOT = TOOL_PREFIX === "fygs";
const TD_SLOT = TOOL_PREFIX === "td";
const HNXK_SLOT = TOOL_PREFIX === "hnxk";
const WZ_SLOT = TOOL_PREFIX === "wz";
const FIXED_SCOPE = TD_SLOT ? TD_SQL : HBOS_SLOT ? HBOS_TEST : FYGS_SLOT ? FYGS_PRODUCTION_A : null;
const DEFAULT_ENV_CODE = FIXED_SCOPE ? FIXED_SCOPE.envCode : (await getProfile(PROFILE_ID)).envCode;
const DEFAULT_CLUSTER_PROPERTY = "mysql";
const DEFAULT_QUERY_LIMIT = 200;
const MAX_QUERY_LIMIT = 1000;
const SEARCH_CONCURRENCY = 4;
const ARTHAS_CLUSTERS = {
  yh: { A: "yhyy", B: "yhyy-clusterb" },
  fygs: { A: "fygs-prd", B: "fygs-prd-clusterb" },
  td: { A: "apps", B: "apps-clusterb" },
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCATE_CONFIG_PATH = path.join(__dirname, "..", "config", "locate-instances.json");
const DEFAULT_LOCATE_INSTANCES = [
  "余杭生产HIS数据库",
  "his-drds",
  "his-adb",
  "三方-adb",
  "三方-adb-new(余杭)",
  "hbos",
  "bingo",
  "生产redis",
];
const DEFAULT_LOCATE_CONFIG = {
  instances: DEFAULT_LOCATE_INSTANCES,
  maxProbeCandidates: 5,
  probeConcurrency: 2,
  probeTimeoutMs: 5000,
};

let locateConfigPromise;

async function loadLocateConfig() {
  if (!locateConfigPromise) {
    locateConfigPromise = (async () => {
      let fromFile = {};
      try {
        fromFile = JSON.parse(await readFile(LOCATE_CONFIG_PATH, "utf8"));
      } catch {
        fromFile = {};
      }
      const envList = (process.env.MATRIX_LOCATE_INSTANCES || "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      const config = { ...DEFAULT_LOCATE_CONFIG, ...fromFile };
      const profile = await getProfile(PROFILE_ID);
      config.instances = envList.length
        ? envList
        : Array.isArray(profile.locateInstances)
          ? profile.locateInstances
          : [];
      return config;
    })();
  }
  return locateConfigPromise;
}

function normalizeInstanceName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/\s+/g, "");
}

async function makeClient(args) {
  return measureQueryStage("clientSetupMs", () => makeScopedClient(args));
}

async function makeScopedClient(args) {
  let profile = await getProfile(PROFILE_ID);
  if (HBOS_SLOT) {
    const client = await createAuthenticatedClient({
      ...profile.credentials,
      baseUrl: HBOS_TEST.baseUrl,
    });
    scopeHbosClient(client, profile.defaultInstanceName);
    if (args.instanceId !== undefined || args.instanceName !== undefined) {
      await client.resolveScopedInstance(args);
    }
    client.envCode = FIXED_SCOPE.envCode; client.profileId = PROFILE_ID; client.toolPrefix = TOOL_PREFIX;
    return client;
  }
  if (FYGS_SLOT || TD_SLOT) {
    const client = await createAuthenticatedClient({
      ...profile.credentials,
      baseUrl: FIXED_SCOPE.baseUrl,
      ...(TD_SLOT ? { proxy: TD_PROXY } : {}),
    });
    scopeFygsClient(client, profile.defaultInstanceName, FIXED_SCOPE);
    if (args.instanceId !== undefined || args.instanceName !== undefined) {
      await client.resolveScopedInstance(args);
    }
    client.envCode = FIXED_SCOPE.envCode; client.profileId = PROFILE_ID; client.toolPrefix = TOOL_PREFIX;
    return client;
  }
  if (args.hospital) {
    const { profiles } = await readSettings();
    const needle = normalize(args.hospital);
    const matches = Object.entries(profiles).filter(([id, candidate]) => [id, candidate.name, candidate.hospital].some((value) => normalize(value) === needle));
    if (!matches.length) throw new MatrixQueryError("Hospital not configured: " + args.hospital, { code: "HOSPITAL_NOT_FOUND" });
    if (matches.length > 1) throw new MatrixQueryError("Hospital matches multiple profiles: " + args.hospital, { code: "HOSPITAL_AMBIGUOUS", candidates: matches.map(([id, candidate]) => ({ id, name: candidate.name, hospital: candidate.hospital, baseUrl: candidate.baseUrl })) });
    profile = { id: matches[0][0], ...matches[0][1] };
  }
  args.envCode ||= profile.envCode;
  args.clusterProperty ||= profile.clusterProperty || DEFAULT_CLUSTER_PROPERTY;
  const username = args.username || profile.credentials?.username;
  const password = args.password || profile.credentials?.password;
  const client = await createAuthenticatedClient({ username, password, baseUrl: profile.baseUrl, proxy: profile.proxy });
  client.envCode = args.envCode; client.profileId = profile.id || PROFILE_ID; client.toolPrefix = TOOL_PREFIX; return client;
}

function getDbCode(database) {
  return typeof database === "string" ? database : database?.dbCode || "";
}

function normalize(value) {
  return String(value || "").toLowerCase();
}

function rankMatch(value, keyword) {
  const text = normalize(value);
  const needle = normalize(keyword);
  if (!needle) return 0;
  if (text === needle) return 100;
  if (text.endsWith(`_${needle}`)) return 90;
  if (text.startsWith(needle)) return 80;
  if (text.includes(needle)) return 60;
  return -1;
}

function toolResult(structuredContent, summary) {
  // The unified router reads structuredContent; the summary text stays for
  // direct standalone clients. The full JSON string is not duplicated here.
  return {
    content: [{ type: "text", text: summary }],
    structuredContent,
  };
}

function serializeError(error) {
  const serialized = {
    code: error?.code || "INTERNAL_ERROR",
    message: error?.message || String(error),
  };
  if (error?.target) {
    serialized.target = error.target;
  }
  if (error?.hint) {
    serialized.hint = error.hint;
  }
  if (error?.candidates) {
    serialized.candidates = error.candidates;
  }
  const nextActions = {
    HOSPITAL_NOT_FOUND: ["调用当前插件的 capabilities，确认医院与插件前缀映射"],
    HOSPITAL_AMBIGUOUS: ["从 candidates 选择明确医院后重试"],
    TABLE_NOT_LOCATED: ["先调用 find_tables 或 locate_table，再执行 query"],
    TOO_MANY_CANDIDATES: ["先调用 locate_table，并明确传入 instanceId、dbCode、tableCode"],
    AMBIGUOUS_TARGET: ["从 candidates 选择唯一可访问目标后重试"],
    NO_ACCESSIBLE_TARGET: ["确认 Matrix 账号对目标实例、库和表的 SQL 权限"],
    MQ_INSTANCE_UNRESOLVED: ["先调用 mq_instances，再传入 cluster、instanceId 或 instanceName"],
    INVALID_LOG_TIME: ["同时提供 startTime 和 endTime，或改用 lastMinutes"],
    MQ_TIME_RANGE_TOO_LARGE: ["将 MQ Topic 查询时间范围缩小到 24 小时以内"],
  }[serialized.code];
  if (nextActions) serialized.nextActions = nextActions;
  if (error?.coverage) serialized.coverage = error.coverage;
  return { error: serialized };
}

function errorResult(error) {
  const result = serializeError(error);
  return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: true };
}

async function mapWithConcurrency(items, mapper, concurrency = SEARCH_CONCURRENCY) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

async function listInstancesForSearch(client, args) {
  const visibleInstances = await listCachedInstances(client, {
    envCode: args.envCode,
    clusterProperty: args.clusterProperty,
    refresh: args.refresh,
  });

  if (args.instanceId) {
    const instanceName = args.instanceName || String(args.instanceId);
    return {
      instances: [{ InstanceId: args.instanceId, InstanceName: instanceName }],
      coverage: {
        source: "explicit",
        searched: [instanceName],
        missing: [],
        totalVisible: visibleInstances.length,
        truncated: false,
      },
    };
  }

  const config = await loadLocateConfig();
  const requested = args.instanceName ? [args.instanceName] : args.instanceNames?.length
    ? args.instanceNames
    : config.instances.length
      ? config.instances
      : visibleInstances.map((instance) => instance.InstanceName || instance.name || String(instance.InstanceId || instance.id));
  const byName = new Map();
  for (const instance of visibleInstances) {
    byName.set(
      normalizeInstanceName(instance.InstanceName || instance.name),
      instance
    );
  }

  const selected = [];
  const missing = [];
  const seen = new Set();
  for (const name of requested) {
    const instance = byName.get(normalizeInstanceName(name));
    if (!instance) {
      missing.push(name);
      continue;
    }
    const instanceId = instance.InstanceId || instance.id;
    if (seen.has(String(instanceId))) {
      continue;
    }
    seen.add(String(instanceId));
    selected.push(instance);
  }

  const limited = args.maxInstances ? selected.slice(0, args.maxInstances) : selected;
  return {
    instances: limited,
    coverage: {
      source: "allowlist",
      configured: requested,
      searched: limited.map(
        (instance) => instance.InstanceName || instance.name || String(instance.InstanceId || instance.id)
      ),
      missing,
      totalVisible: visibleInstances.length,
      truncated: limited.length < selected.length,
    },
  };
}

function validateReadOnlySql(sql) { return prepareReadOnlySql(sql).sql; }
function applySelectLimit(sql, limit) { return prepareReadOnlySql(sql,limit).sql; }

const server = new McpServer({
  name: `matrix-query-${PROFILE_ID}`,
  version: "0.1.0",
});

const diagnosisRecorder = createDiagnosisRecorder();
const registeredTools = new Map();
const originalRegister = server.registerTool.bind(server);
server.registerTool = (name,definition,handler) => {
  registeredTools.set(name,definition);
  const wrapped = async (args, extra) => {
    const started = Date.now();
    try {
      const result = name === TOOL_PREFIX + "_matrix_trace" || name === TOOL_PREFIX + "_matrix_logs"
        ? await withQueryTiming(() => handler(args, extra))
        : await handler(args, extra);
      const summary = summarizeToolResult(result);
      diagnosisRecorder.record({ tool: name, arguments: args, durationMs: Date.now() - started, ...summary });
      return result;
    } catch (error) {
      diagnosisRecorder.record({ tool: name, arguments: args, durationMs: Date.now() - started, status: "error", errorCode: error?.code || "INTERNAL_ERROR", summary: error?.message || String(error) });
      throw error;
    }
  };
  return originalRegister(name,definition,wrapped);
};

// Register the archive layer after the registry wrapper exists so the archive
// tool itself is included in the capability manifest and generated catalog.
registerDiagnosisArchive(server, {z, prefix: TOOL_PREFIX});

server.registerTool(`${TOOL_PREFIX}_matrix_diagnosis_replay`, {
  description: "【用户确认后调用】导出本次 Matrix 故障排查回放包：业务流程、数据流、已执行调用、证据状态和可复制的下一步调用。不会重新查询生产数据。AI 不应在普通分析结束时自动调用。",
  inputSchema: {
    confirmation: z.literal("user_confirmed").describe("仅当用户明确要求导出完整排查回放时传入 user_confirmed"),
    issueSummary: z.string().optional(),
    businessFlow: z.array(z.string()).optional(),
    dataFlow: z.array(z.string()).optional(),
    hypotheses: z.array(z.string()).optional(),
    conclusions: z.array(z.object({ id: z.string().optional(), text: z.string(), confidence: z.number().min(0).max(1).optional(), evidenceIds: z.array(z.string()).default([]) })).optional(),
    nextActions: z.array(z.object({ id: z.string().optional(), tool: z.string(), arguments: z.record(z.string(), z.unknown()), reason: z.string().optional() })).optional(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async args => {
  const replay = buildDiagnosisReplay({ recorder: diagnosisRecorder, ...args });
  return toolResult(replay, "Matrix diagnosis replay package");
});

// Expose routing metadata so callers can select the correct hospital-specific tools first.
server.registerTool(`${TOOL_PREFIX}_matrix_capabilities`, {
  description: "能力或目标范围不清楚时查询当前插件支持的医院、能力、参数和可选工具。已知适用工具可直接调用，依据查询结果选择后续步骤。",
  inputSchema: {},
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async () => {
  const profile = await getProfile(PROFILE_ID);
  return toolResult(buildCapabilityManifest({ profileId: PROFILE_ID, toolPrefix: TOOL_PREFIX, profile, fixedScope: FIXED_SCOPE, registeredTools }), "Matrix capability manifest");
});

const registerSafeTool = (name, definition, handler) =>
  server.registerTool(name.replace(/^zy_/, `${TOOL_PREFIX}_`), {
    ...definition,
    ...(FIXED_SCOPE ? {
      description: `${definition.description} Scope: ${FIXED_SCOPE.envName} MySQL.`,
      inputSchema: Object.fromEntries(Object.entries(definition.inputSchema)
        .filter(([key]) => !["username", "password", "hospital"].includes(key))),
    } : {}),
  }, async (args, extra) => {
    try {
      if (FIXED_SCOPE) {
        if ((args.envCode !== undefined && args.envCode !== FIXED_SCOPE.envCode) ||
            (args.clusterProperty !== undefined && args.clusterProperty !== FIXED_SCOPE.clusterProperty)) {
          throw new MatrixQueryError(`This plugin is restricted to ${FIXED_SCOPE.envName} MySQL.`, { code: "OUT_OF_SCOPE" });
        }
        args.envCode = FIXED_SCOPE.envCode;
        args.clusterProperty = FIXED_SCOPE.clusterProperty;
      } else {
        const profile = await getProfile(PROFILE_ID);
        args.envCode ||= profile.envCode;
        args.clusterProperty ||= profile.clusterProperty || DEFAULT_CLUSTER_PROPERTY;
      }
      return await handler(args, extra);
    } catch (error) {
      return errorResult(error);
    }
  });


// Log APIs are verified on the Yuhang endpoint only. Do not expose them on other slots.
if (TOOL_PREFIX === "yh") {
  registerMqTools(server, { z, makeClient, toolResult, errorResult });
  const logTarget = {
    cluster: z.enum(["A", "B"]).optional().describe("余杭日志集群，默认 A。A=yhyy，B=yhyy-clusterb"),
    envCode: z.string().optional().describe("日志环境 Code；可替代 cluster，二者须一致"),
  };
  const registerTrace = (suffix, description, inputSchema, handler) => server.registerTool('yh_matrix_' + suffix, {
    description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async args => {
    try {
      const envCode = resolveLogEnv(args);
      return toolResult(await handler(await makeClient({}), args, envCode), '余杭 Matrix 链路查询结果');
    } catch (error) { return errorResult(error); }
  });
  registerTrace('trace_envs', '列出余杭一院 A/B 集群的链路追踪环境。', {}, async client => {
    const data = await traceApi(client, 'envs');
    if (!Array.isArray(data?.envs)) throw new MatrixQueryError('链路接口未返回环境列表。', { code: 'INVALID_TRACE_RESPONSE' });
    return { envs: data.envs.filter(env => ['yhyy', 'yhyy-clusterb'].includes(env.envCode)) };
  });
  registerTrace('trace', '按完整 traceId 查询余杭链路详情与调用树，默认 A 集群。', {
    cluster: z.enum(['A', 'B']).optional().describe('链路集群；默认 A'),
    envCode: z.enum(['yhyy', 'yhyy-clusterb']).optional().describe('链路环境编码；可替代 cluster，二者须一致'),
    traceId: z.string().trim().min(1).max(512),
  }, async (client, args, envCode) => {
    const trace = await traceApi(client, 'info', { envCode, traceID: args.traceId });
    return { target: { envCode, cluster: envCode === 'yhyy' ? 'A' : 'B' }, traceId: args.traceId, found: trace != null, trace };
  });
  registerTraceDiscoveryTools(server, {
    z, register: registerTrace, toolPrefix: 'yh',
    resolveEnv: args => resolveLogEnv(args),
    target: {
      cluster: z.enum(['A', 'B']).optional().describe('链路集群；默认 A'),
      envCode: z.enum(['yhyy', 'yhyy-clusterb']).optional().describe('链路环境编码；可替代 cluster，二者须一致'),
    },
    clusterLabel: envCode => envCode === 'yhyy' ? 'A' : 'B',
  });
  // Bypass the SQL wrapper's default envCode so cluster B can resolve independently.
  const registerLogTool = (name, description, inputSchema, handler) => server.registerTool(name, {
    description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async args => {
    try {
      const envCode = resolveLogEnv(args);
      const client = await makeClient({});
      return toolResult(await handler(client, { ...args, envCode }), "余杭 Matrix 日志查询结果");
    } catch (error) { return errorResult(error); }
  });
  registerLogTool("yh_matrix_log_stores", "列出余杭日志管理可查询的日志库；A=yhyy，B=yhyy-clusterb。", logTarget, async (client, args) => ({
    envCode: args.envCode,
    stores: await logApi(client, `indexModeList?envCode=${encodeURIComponent(args.envCode)}`),
  }));
  async function shellLogFallback({ client, args, request }) {
    if (!args.appCode) return null;
    const cluster = request.envCode === 'yhyy-clusterb' ? 'B' : 'A';
    const podRows = [];
    let pageIndex = 1;
    let podsResult;
    do {
      podsResult = await monitorResources(client, 'pod', { keyword: args.appCode, pageIndex, pageSize: 100 });
      podRows.push(...(podsResult.rows || []));
      pageIndex++;
    } while (podsResult.hasMore === true);
    const names = [...new Set(podRows.map(row => row.name).filter(name =>
      typeof name === 'string' && name.startsWith(args.appCode + '-') && (!args.podName || name === args.podName)))];
    if (!names.length) return null;
    const term = args.message || args.traceId || args.podName;
    const quoteShell = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
    const command = term
      ? `grep -R -n -F -- ${quoteShell(term)} /home/admin/logs /opt/logs /app/logs /var/log 2>/dev/null | tail -n 200`
      : `find /home/admin/logs /opt/logs /app/logs /var/log -type f 2>/dev/null -printf '%T@ %p\n' | sort -nr | head -n 5 | cut -d' ' -f2- | xargs -r -n1 tail -n 200`;
    const results = await Promise.allSettled(names.map(podName => runPodShellCommand(client, { cluster, appCode: args.appCode, podName }, command)));
    const logs = [];
    const errors = [];
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status !== 'fulfilled') { errors.push({ podName: names[i], message: result.reason?.message || 'shell 查询失败' }); continue; }
      for (const item of result.value.results || []) {
        if (item?.type !== 'dashboard' && item?.type !== 'result' && item?.type !== 'output') continue;
        const text = typeof item.body === 'string' ? item.body : typeof item.data === 'string' ? item.data : typeof item.content === 'string' ? item.content : Array.isArray(item.body) ? item.body.map(value => typeof value === 'string' ? value : value?.content || value?.text || '').join('\n') : null;
        if (typeof text !== 'string') continue;
        for (const line of text.split('\n').filter(Boolean)) logs.push({ podName: names[i], message: line, source: 'pod-shell' });
      }
    }
    return { target: { envCode: request.envCode, cluster }, timeRange: { startTime: request.startTime, endTime: request.endTime, timezone: 'Asia/Shanghai' }, filters: { appCode: args.appCode, ...(term ? { message: term } : {}) }, detail: args.detail || 'summary', logs: logs.slice(0, args.limit || 10), total: logs.length, backendReturned: logs.length, returned: Math.min(logs.length, args.limit || 10), offset: 0, hasMore: logs.length > (args.limit || 10), nextOffset: null, source: 'pod-shell-fallback', shellPods: names, shellErrors: errors, coverage: { complete: errors.length === 0, note: '日志索引无结果后，通过应用所有 Pod 的 shell 实时检索。' } };
  }

  registerLogTool("yh_matrix_logs", "查询余杭 Matrix 日志管理日志，故障排查可按 appCode/podName/traceId/message 筛选。默认 A 集群 error_log 最近 5 分钟。", {
    ...logTarget,
    indexMode: z.string().min(1).default("error_log").describe("日志库；可先用 yh_matrix_log_stores 发现，例如 app_log/error_log/mq_log"),
    appCode: z.string().optional(), podName: z.string().optional(), traceId: z.string().optional(), message: z.string().optional(),
    startTime: z.union([z.string(), z.number()]).optional().describe("与 endTime 一起提供；Unix 秒/毫秒或 ISO 时间，本地 YYYY-MM-DD HH:mm:ss 按北京时间"),
    endTime: z.union([z.string(), z.number()]).optional(),
    lastMinutes: z.number().int().min(1).max(43200).default(5).describe("未提供起止时间时查询最近多少分钟"),
    ...logOutputSchema(z),
  }, (client, args) => queryLogs(client, args, { toolPrefix: "yh", shellFallback: shellLogFallback }));
  registerLogTool("yh_matrix_log_stats", "服务端聚合余杭日志：按维度分组计数并输出时间直方图，不返回日志行；适合先看错误分布再决定拉哪些日志。", {
    ...logTarget, ...logStatsSchema(z),
  }, (client, args) => queryLogStats(client, args, { toolPrefix: "yh", clusterLabels: { yhyy: 'A', 'yhyy-clusterb': 'B' } }));
}

// All Matrix connections except ZY expose the same Pod shell/Arthas entry point.
if (TOOL_PREFIX !== "zy") {
  registerPodTools(server, {
    z,
    getClient: () => makeClient({}),
    toolResult,
    errorResult,
    toolPrefix: TOOL_PREFIX,
    label: (await getProfile(PROFILE_ID)).hospital || TOOL_PREFIX,
    clusterEnvs: ARTHAS_CLUSTERS[TOOL_PREFIX] || null,
    fixedEnvCode: DEFAULT_ENV_CODE,
  });
  registerArthasTools(server, {
    z,
    getClient: () => makeClient({}),
    toolResult,
    errorResult,
    toolPrefix: TOOL_PREFIX,
    label: (await getProfile(PROFILE_ID)).hospital || TOOL_PREFIX,
    clusterEnvs: ARTHAS_CLUSTERS[TOOL_PREFIX] || null,
    fixedEnvCode: DEFAULT_ENV_CODE,
  });
}

if (HBOS_SLOT) registerHbosOpsTools(server, { z, makeClient, toolResult, errorResult });

if (TD_SLOT) registerTdTools(server, { z, makeClient, toolResult, errorResult });

// The deep incident workflow and the deployRecord source are verified on these
// hospital endpoints; other slots keep the lighter unified fallback.
if (["yh", "fygs", "td"].includes(TOOL_PREFIX)) {
  registerDeploymentsTool(server, { z, makeClient, toolResult, errorResult, profile: TOOL_PREFIX });
  registerIncidentTool(server, { z, makeClient, toolResult, errorResult, profile: TOOL_PREFIX });
}

if (HNXK_SLOT) registerHnxkMqTools(server, { z, proxy: (await getProfile(PROFILE_ID)).proxy });

if (WZ_SLOT || HNXK_SLOT) {
  const logClusterEnvs = WZ_SLOT
    ? { A: "wzyy-prd", B: "wzyy-prd-clusterb" }
    : { A: "hnxk", B: "hnxk-clusterb" };
  registerScopedLogTools(server, {
    z, makeClient, toolResult, errorResult, toolPrefix: TOOL_PREFIX,
    label: (await getProfile(PROFILE_ID)).hospital || TOOL_PREFIX,
    scope: {
      defaultEnvCode: DEFAULT_ENV_CODE,
      clusters: logClusterEnvs,
      clusterLabels: Object.fromEntries(Object.entries(logClusterEnvs).map(([key, value]) => [value, key])),
      invalidMessage: WZ_SLOT
        ? '万载日志支持 A=wzyy-prd、B=wzyy-prd-clusterb；cluster 与 envCode 须一致。'
        : '湖南胸科日志支持 A=hnxk、B=hnxk-clusterb；cluster 与 envCode 须一致。',
    },
  });
}

if (["yh", "fygs", "hbos", "td", "hnxk"].includes(TOOL_PREFIX)) {
  registerMonitorTools(server, { z, makeClient, toolResult, errorResult, validateSql: validateReadOnlySql, toolPrefix: TOOL_PREFIX });
}

if (["yh", "fygs", "hbos", "td"].includes(TOOL_PREFIX)) {
  registerXxlJobTools(server, { z, makeClient, toolResult, errorResult, toolPrefix: TOOL_PREFIX, label: (await getProfile(PROFILE_ID)).hospital || TOOL_PREFIX });
}

if (FYGS_SLOT) {
  registerMqTools(server, {
    z, makeClient, toolResult, errorResult, toolPrefix: "fygs",
    scope: {
      fixed: true,
      defaultEnvCode: FYGS_PRODUCTION_A.envCode,
      envCodes: [FYGS_PRODUCTION_A.envCode],
      clusters: { A: FYGS_PRODUCTION_A.envCode },
      invalidMessage: "富阳 MQ 仅支持富阳骨伤生产 A 集群（fygs-prd）。",
    },
  });
  registerFygsLogTools(server, { z, makeClient, toolResult, errorResult });
  registerFygsTraceTools(server, { z, makeClient, toolResult, errorResult });
}

registerSafeTool(
  "zy_matrix_envs",
  {
    description: "List Matrix data-query environments available to the current account.",
    inputSchema: {
      username: z.string().optional(),
      password: z.string().optional(),
      refresh: z.boolean().default(false),
    },
  },
  async (args) => {
    const client = await makeClient(args);
    const envs = await listCachedEnvironments(client, { refresh: args.refresh });
    return toolResult({ envs }, `Found ${envs.length} environments.`);
  }
);

registerSafeTool(
  "zy_matrix_instances",
  {
    description: "List Matrix instances for an environment and cluster type.",
    inputSchema: {
      username: z.string().optional(),
      password: z.string().optional(),
      envCode: z.string().optional(),
      clusterProperty: z.string().optional(),
      refresh: z.boolean().default(false),
    },
  },
  async (args) => {
    const client = await makeClient(args);
    const instances = await listCachedInstances(client, {
      envCode: args.envCode,
      clusterProperty: args.clusterProperty,
      refresh: args.refresh,
    });
    return toolResult({ instances }, `Found ${instances.length} instances.`);
  }
);

registerSafeTool(
  "zy_matrix_databases",
  {
    description: "List databases for a Matrix instance.",
    inputSchema: {
      username: z.string().optional(),
      password: z.string().optional(),
      instanceId: z.number().int().optional(),
      instanceName: z.string().optional(),
      envCode: z.string().optional(),
      refresh: z.boolean().default(false),
    },
  },
  async (args) => {
    const client = await makeClient(args);
    const target = await resolveInstanceTarget(client, {
      instanceId: args.instanceId,
      instanceName: args.instanceName,
      envCode: args.envCode,
      dbCode: args.dbCode,
    });
    const databases = await listCachedDatabases(client, {
      instanceId: target.instanceId,
      refresh: args.refresh,
    });
    return toolResult({ databases }, `Found ${databases.length} databases.`);
  }
);

registerSafeTool(
  "zy_matrix_tables",
  {
    description: "List tables in a Matrix database.",
    inputSchema: {
      username: z.string().optional(),
      password: z.string().optional(),
      instanceId: z.number().int().optional(),
      instanceName: z.string().optional(),
      envCode: z.string().optional(),
      dbCode: z.string(),
      refresh: z.boolean().default(false),
    },
  },
  async (args) => {
    const client = await makeClient(args);
    const target = await resolveInstanceTarget(client, {
      instanceId: args.instanceId,
      instanceName: args.instanceName,
      envCode: args.envCode,
      dbCode: args.dbCode,
    });
    const dbCode = await resolveDatabaseCode({ dbCode: args.dbCode });
    const tables = await listCachedTables(client, target.instanceId, dbCode, {
      refresh: args.refresh,
    });
    return toolResult({ tables }, `Found ${tables.length} tables.`);
  }
);

registerSafeTool(
  "zy_matrix_fields",
  {
    description: "List columns and metadata for a Matrix table.",
    inputSchema: {
      username: z.string().optional(),
      password: z.string().optional(),
      instanceId: z.number().int().optional(),
      instanceName: z.string().optional(),
      envCode: z.string().optional(),
      dbCode: z.string(),
      tableCode: z.string(),
      refresh: z.boolean().default(false),
    },
  },
  async (args) => {
    const client = await makeClient(args);
    const target = await resolveInstanceTarget(client, {
      instanceId: args.instanceId,
      instanceName: args.instanceName,
      envCode: args.envCode,
      dbCode: args.dbCode,
    });
    const dbCode = await resolveDatabaseCode({ dbCode: args.dbCode });
    const fields = await listCachedFields(
      client,
      target.instanceId,
      dbCode,
      args.tableCode,
      { refresh: args.refresh }
    );
    return toolResult({ fields }, `Found ${fields.length} fields.`);
  }
);

registerSafeTool(
  "zy_matrix_find_databases",
  {
    description: "Search databases across Matrix instances by exact, suffix, prefix, or contains match.",
    inputSchema: {
      username: z.string().optional(),
      password: z.string().optional(),
      keyword: z.string(),
      envCode: z.string().optional(),
      clusterProperty: z.string().optional(),
      instanceId: z.number().int().optional(),
      instanceName: z.string().optional(),
      instanceNames: z.array(z.string()).optional(),
      maxInstances: z.number().int().min(1).max(50).optional(),
      limit: z.number().int().min(1).max(100).default(20),
      refresh: z.boolean().default(false),
    },
  },
  async (args) => {
    const client = await makeClient(args);
    const { instances, coverage } = await listInstancesForSearch(client, args);
    const matches = (await mapWithConcurrency(instances, async (instance) => {
      const instanceId = instance.InstanceId || instance.id;
      const databases = await listCachedDatabases(client, {
        instanceId,
        refresh: args.refresh,
      });
      return databases.flatMap((database) => {
        const dbCode = getDbCode(database);
        const score = rankMatch(dbCode, args.keyword);
        if (score >= 0) {
          return [{
            instanceId,
            instanceName: instance.InstanceName || instance.name || String(instanceId),
            dbCode,
            score,
          }];
        }
        return [];
      });
    })).flat();

    matches.sort((left, right) => right.score - left.score || left.dbCode.localeCompare(right.dbCode));
    const results = matches.slice(0, args.limit).map(({ score, ...rest }) => rest);
    return toolResult(
      { matches: results, coverage },
      `Found ${results.length} database matches across ${coverage.searched.length} instances.`
    );
  }
);




registerSafeTool(
  "zy_matrix_describe_table",
  {
    description: "Describe a Matrix table with field metadata and an optional small sample of rows.",
    inputSchema: {
      username: z.string().optional(),
      password: z.string().optional(),
      instanceId: z.number().int().optional(),
      instanceName: z.string().optional(),
      envCode: z.string().optional(),
      dbCode: z.string(),
      tableCode: z.string(),
      sampleRows: z.number().int().min(0).max(20).default(0),
      refresh: z.boolean().default(false),
    },
  },
  async (args) => {
    const client = await makeClient(args);
    const target = await resolveInstanceTarget(client, {
      instanceId: args.instanceId,
      instanceName: args.instanceName,
      envCode: args.envCode,
      dbCode: args.dbCode,
    });
    const dbCode = await resolveDatabaseCode({ dbCode: args.dbCode });
    const fields = await listCachedFields(
      client,
      target.instanceId,
      dbCode,
      args.tableCode,
      { refresh: args.refresh }
    );
    let sampleRows = [];
    if (args.sampleRows > 0) {
      const quotedTable = `\`${String(args.tableCode).replace(/`/g, "``")}\``;
      const sql = applySelectLimit(`SELECT * FROM ${quotedTable}`, args.sampleRows);
      sampleRows = await client.queryRows({
        envCode: args.envCode,
        instanceId: target.instanceId,
        dbCode,
        sqlContent: sql,
      });
    }
    const result = {
      instanceId: target.instanceId,
      instanceName: target.instanceName,
      dbCode,
      tableCode: args.tableCode,
      fields,
      sampleRows,
    };
    if (!fields.length) {
      result.diagnostics = {
        code: "EMPTY_FIELDS",
        message: "Matrix returned no fields for this table in the resolved instance/db.",
        hint: "该表可能不在此实例/库；可调用 locate_table 确认可查询位置。",
      };
    }
    return toolResult(result, `Found ${fields.length} fields and ${sampleRows.length} sample rows.`);
  }
);


registerSafeTool(
  "zy_matrix_warm_metadata_cache",
  {
    description: "Preload Matrix metadata into the local file cache so later sessions can read metadata from disk.",
    inputSchema: {
      username: z.string().optional(),
      password: z.string().optional(),
      envCode: z.string().optional(),
      clusterProperty: z.string().optional(),
      instancePatterns: z.array(z.string()).optional(),
      includeTables: z.boolean().default(true),
      includeFields: z.boolean().default(false),
      maxInstances: z.number().int().min(1).max(100).optional(),
      maxDatabases: z.number().int().min(1).max(500).optional(),
      maxTables: z.number().int().min(1).max(2000).optional(),
      refresh: z.boolean().default(false),
    },
  },
  async (args) => {
    const client = await makeClient(args);
    const summary = await warmMetadataCache(client, {
      envCode: args.envCode,
      clusterProperty: args.clusterProperty,
      instancePatterns: args.instancePatterns || (await getProfile(PROFILE_ID)).locateInstances,
      allInstances: Boolean(FIXED_SCOPE),
      includeTables: args.includeTables,
      includeFields: args.includeFields,
      maxInstances: args.maxInstances,
      maxDatabases: args.maxDatabases,
      maxTables: args.maxTables,
      refresh: args.refresh,
    });
    return toolResult(summary, `Warmed ${summary.tables} tables and ${summary.fields} fields.`);
  }
);

registerSafeTool(
  "zy_matrix_clear_metadata_cache",
  {
    description: "Clear the local Matrix metadata cache for environments, instances, databases, tables, and fields.",
    inputSchema: {},
  },
  async () => {
    await clearMetadataCache();
    const result = { ok: true };
    return toolResult(result, "Metadata cache cleared.");
  }
);

registerCoreTools({register:registerSafeTool,z,makeClient,toolResult,resolveInstanceTarget,resolveDatabaseCode,getSearchConfig:loadLocateConfig});

const transport = new StdioServerTransport();
await server.connect(transport);
