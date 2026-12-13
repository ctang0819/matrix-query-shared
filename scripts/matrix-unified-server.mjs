import { readFile } from 'node:fs/promises';
import { archiveContextSchema, archiveDescription, createDiagnosisArchive } from './matrix-diagnosis-archive.mjs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { CARD_RESOURCE_URI, CONSOLE_RESOURCE_URI, getCardHtml, getConsoleHtml } from './matrix-app-ui.mjs';
import { z } from 'zod';
import { buildLogRequest, usableTraceId } from './matrix-logs.mjs';
import { createBackends, nativeMqCall } from './matrix-unified-adapters.mjs';
import { fail, profiles, readTarget, resolveTarget } from './matrix-unified-targets.mjs';
import { queryZyLogs } from './matrix-zy-logs.mjs';
import { analyzeTrace } from './matrix-trace-analysis.mjs';
import { elapsedMs } from './matrix-query-timing.mjs';
import { annotateUnsearchedAllowlist, summarizeMqCluster } from './matrix-unified-result.mjs';
import { deriveFindings, logLevelCounts } from './matrix-findings.mjs';
import { INCIDENT_PROFILES } from './matrix-incident.mjs';
import { recordUsage } from './matrix-usage.mjs';

const archive = createDiagnosisArchive();
const backends = createBackends({preload: process.env.MATRIX_UNIFIED_TEST_PRELOAD});
const stableDiscoveryTtlMs = {
  envs: 60_000,
  log_stores: 60_000,
  mq_instances: 60_000,
  mq_topics: 15_000,
  deployments: 30_000,
  monitor_clusters: 60_000,
  monitor_datasources: 60_000,
};
const stableDiscoveryCache = new Map();
const stableDiscoveryInflight = new Map();
const prewarmEnabled = process.env.MATRIX_PREWARM === 'true' || process.env.MATRIX_PREWARM === '1';
const prewarmedProfiles = new Set();
const server = new Server({name: 'matrix-query', version: '0.2.0'}, {capabilities: {tools: {}, resources: {}}});
const readonly = {readOnlyHint: true, destructiveHint: false, openWorldHint: false};
const targetSchema = {type: 'object', required: ['profile'], additionalProperties: false, properties: {
  profile: {type: 'string', enum: Object.keys(profiles)},
  envCode: {type: 'string'},
  cluster: {type: 'string', enum: ['A', 'B']},
}};
const reserved = new Set(['target', 'hospital', 'username', 'password', 'envCode', 'cluster']);
const describe = (suffix, description, properties = {}, required = ['target']) => ({
  name: 'matrix_' + suffix, description, annotations: readonly,
  inputSchema: {type: 'object', properties: {target: targetSchema, ...properties}, required, additionalProperties: false},
});
const time = {anyOf: [{type: 'string'}, {type: 'number'}]};
const string = {type: 'string', minLength: 1, maxLength: 512};
const logGoalSchema = {type: 'string', enum: ['request', 'error'],
  description: '按排查目的选日志库。request 查请求入口或 traceId，error 查异常栈。显式 indexMode 优先。'};

function logArgsForGoal(profile, args) {
  const {logGoal, ...logArgs} = args;
  if (logGoal === undefined) return logArgs;
  if (!logGoalSchema.enum.includes(logGoal)) fail('INVALID_ARGUMENT', 'logGoal 必须为 request 或 error。');
  if (logArgs.indexMode === undefined) {
    logArgs.indexMode = logGoal === 'error' ? 'error_log' : profile === 'zy' ? 'api_log' : 'app_log';
  }
  return logArgs;
}

const investigative = {
  logGoal: logGoalSchema,
  appCode: string, podName: string, traceId: string, keyword: string, topicName: string, msgId: string, indexMode: string,
  startTime: time, endTime: time, lastMinutes: {type: 'integer', minimum: 1, maximum: 60},
  includeDeployments: {type: 'boolean'}, compareClusters: {type: 'boolean'},
  followTraces: {type: 'boolean', description: '跟随日志里的 traceId 取链路摘要。默认 false：日志与 Pod 立即返回，链路按 nextActions 单独调用可省一次 1 秒级阻塞。'},
};
const archiveContextInput = z.toJSONSchema(archiveContextSchema, {target: 'draft-7'});
delete archiveContextInput.$schema;

const baseTools = [
  {
    name: 'matrix_diagnosis_archive', description: archiveDescription,
    annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: false},
    inputSchema: {type: 'object', additionalProperties: false, required: ['confirmation', 'callIds'], properties: {
      confirmation: {const: 'user_confirmed'},
      callIds: {type: 'array', minItems: 1, maxItems: 100, items: {type: 'string'}},
      summary: {type: 'string', maxLength: 4000},
      context: archiveContextInput,
    }},
  },
  {...describe('targets', '列出本机配置的 Matrix 医院、默认环境和 A/B 集群。', {}, []),
    inputSchema: {type: 'object', additionalProperties: false}},
  describe('capabilities', '查询指定连接或环境的工具路由和能力状态。账号权限以实际查询为准。'),
  describe('health', '检查适配器、认证/环境、日志、MQ，以及可选 Pod 终端和 Arthas 状态。', {
    appCode: string,
    podName: string,
  }),
  describe('pod_candidates', '按应用从最近日志中发现可用于后续 Pod 登录校验的完整 Pod 名称。结果只读且可能不覆盖没有产生日志的 Pod。', {
    appCode: string,
    indexMode: {type: 'string', minLength: 1, maxLength: 120},
    lastMinutes: {type: 'integer', minimum: 1, maximum: 60},
  }),
  describe('investigate', '根据应用、日志关键词、traceId、MQ 或故障时间汇总只读排查证据。默认只查日志、MQ 与 Pod；传 followTraces:true 才额外跟随日志里的 traceId 取 1 条链路摘要。', investigative),
];

// Profile-specific tool references inside descriptions (e.g. "须从
// hbos_matrix_mq_instances 获取") would otherwise turn one identical parameter
// into N anyOf variants. Normalize the prefix so structurally equal schemas
// dedupe into a single definition.
function canonicalizeSchema(schema) {
  if (Array.isArray(schema)) return schema.map(canonicalizeSchema);
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 1) {
    // A union of same-typed `const` literals is just an enum written the long
    // way (zod z.union(z.literal(...))); collapse it to one compact variant.
    const consts = schema.anyOf.map(item => (Object.keys(item).length === 2 && typeof item.const !== 'undefined' ? item : null));
    if (consts.every(Boolean) && new Set(consts.map(item => item.type)).size === 1) {
      return {type: consts[0].type, enum: consts.map(item => item.const),
        ...(schema.description ? {description: schema.description} : {})};
    }
  }
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    out[key] = key === 'description' && typeof value === 'string'
      ? value.replace(/(^|[^a-z])(?:yh|hbos|fygs|td|wz|hnxk|zy)_matrix_/g, '$1matrix_')
      : canonicalizeSchema(value);
  }
  return out;
}

// Structural fingerprint that ignores descriptions, so variants differing only
// in wording merge instead of accumulating as anyOf alternatives.
const schemaKey = schema => JSON.stringify(schema, (key, value) => key === 'description' ? undefined : value);

// Model-called tools whose structuredContent the app card renders visually.
const APP_CARD_TOOLS = new Set(['trace', 'logs', 'monitor_current_alerts', 'monitor_alert_records', 'investigate']);
const appEntrypoints = [{type: 'global'}, {type: 'thread'}];
const appConsoleTool = {
  name: 'matrix_app_console', title: '排查台',
  description: '打开 Matrix 排查台：实时告警时间线、链路查询和快速排查面板。无需参数。',
  annotations: readonly,
  inputSchema: {type: 'object', additionalProperties: false},
  _meta: {ui: {resourceUri: CONSOLE_RESOURCE_URI, visibility: ['app']}, 'qoder/ui': {entrypoints: appEntrypoints}},
};

function buildToolList() {  const routes = new Map();
  for (const [profile, entries] of Object.entries(routeCatalog)) {
    for (const [name, tool] of entries) {
      // These are unified base tools, not provider-routed operations.
      if (name === 'incident_investigate' || name === 'diagnosis_archive') continue;
      if (!routes.has(name)) routes.set(name, []);
      routes.get(name).push({profile, tool});
    }
  }
  const mq = {
    mq_topics: {topicName: string, pageIndex: {type: 'integer', minimum: 1}, pageSize: {type: 'integer', minimum: 1, maximum: 100}},
    mq_messages: {
      searchWay: {enum: ['topicName', 'msgId', 'msgKey']}, topicName: string, msgId: string, msgKey: string, startTime: time, endTime: time,
      pageIndex: {type: 'integer', minimum: 1}, pageSize: {type: 'integer', minimum: 1, maximum: 100},
    },
    mq_message: {topicName: string, msgId: string, includeBody: {type: 'boolean'}},
  };
  const list = [...baseTools, ...[...routes].sort(([left], [right]) => left.localeCompare(right)).map(([name, choices]) => {
    const properties = {};
    const contributors = new Map();
    for (const {profile, tool} of choices) {
      for (const [key, schema] of Object.entries(tool.inputSchema.properties || {})) {
        if (reserved.has(key) || (mq[name] && ['keyword', 'limit', 'offset', 'topic', 'messageId', 'startMs', 'endMs', 'key'].includes(key))) continue;
        if (!contributors.has(key)) contributors.set(key, new Set());
        contributors.get(key).add(profile);
        const {default: unused, ...valid} = canonicalizeSchema(schema);
        const fingerprint = schemaKey(valid);
        if (!properties[key]) properties[key] = valid;
        else if (schemaKey(properties[key]) === fingerprint) {
          // Same structure seen twice; keep the variant that carries wording.
          if (!properties[key].description && valid.description) properties[key] = valid;
        } else {
          const alternatives = properties[key].anyOf || [properties[key]];
          if (!alternatives.some(item => schemaKey(item) === fingerprint)) {
            properties[key] = {anyOf: [...alternatives, valid]};
          }
        }
      }
    }
    Object.assign(properties, mq[name]);
    if (name === 'logs') Object.assign(properties, {
      logGoal: logGoalSchema,
      instanceName: {type: 'string', minLength: 1, maxLength: 120,
        description: '浙一专用；其他连接会拒绝该参数。省略时并发查询所选集群全部匹配实例，指定时只查该实例。'},
    });
    if (name === 'trace') Object.assign(properties, {
      detail: {enum: ['summary', 'focused', 'full'], description: 'summary: bounded error/slow span and service statistics; focused: selected span details; full: original call tree (default).'},
      focus: {...string, description: 'Exact span id, serviceCode or endpointName for focused mode.'},
      limit: {type: 'integer', minimum: 1, maximum: 50, description: 'Maximum entries per diagnostic list, default 10.'},
    });
    if (name === 'mq_cluster') Object.assign(properties, {
      detail: {enum: ['summary', 'full'], default: 'summary',
        description: 'summary: broker 名称、地址和关键指标；full: 完整 brokerServer 配置。'},
    });
    for (const [key, profiles] of contributors) {
      if (profiles.size === choices.length || !properties[key]) continue;
      const note = `仅 ${[...profiles].sort().join('/')} 可用；其他连接会拒绝该参数。`;
      const current = properties[key];
      properties[key] = {...current, description: current.description ? `${current.description} ${note}` : note};
    }
    const required = [...(choices[0].tool.inputSchema.required || [])]
      .filter(key => Object.hasOwn(properties, key) && choices.every(choice => choice.tool.inputSchema.required?.includes(key)));
    if (name === 'mq_messages' || name === 'mq_message') required.push('topicName');
    if (name === 'mq_message') required.push('msgId');
    const descriptions = {
      query: '执行有返回行数限制的只读 SQL。', logs: '按时间和线索检索应用或错误日志。浙一需 appCode，默认经 Publish 并发读取集群匹配实例的近期文件尾部，结果覆盖不完整。',
      trace: '按完整 traceId 查询链路，支持 summary、focused、full 三种详情模式。', deployments: '按应用查询发布记录。',
      mq_message: '按 Topic 和消息 ID 查询消息详情及可用的消费轨迹。',
      mq_messages: '按 Topic、时间范围、消息 ID 或 Key 查询 MQ 消息。以环境能力为准。',
    };
    const built = {...describe(name, descriptions[name] || choices[0].tool.description, properties, [...new Set(['target', ...required])]),
      annotations: choices.some(({tool}) => tool.annotations?.readOnlyHint === false) ? {destructiveHint: false} : readonly};
    return built;
  }), appConsoleTool];
  // App cards attach last so both routed and base tools (investigate) get one.
  return list.map(tool => APP_CARD_TOOLS.has(tool.name.slice(7)) && !tool._meta
    ? {...tool, _meta: {ui: {resourceUri: CARD_RESOURCE_URI}}} : tool);
}

const routeCatalog = JSON.parse(await readFile(new URL('./matrix-unified-catalog.json', import.meta.url), 'utf8'));
const toolList = buildToolList();

// Qoder synthesizes a text block from structuredContent for successful results
// and Codex serializes structuredContent for the model (both verified against
// the shipping clients), so success payloads skip the duplicate JSON text.
// Error results are different: Qoder renders error tool results from the
// content text blocks and ignores structuredContent there, so the serialized
// error must ride along as text or the model only sees the archiveCallId.
const toolResult = (data, isError = false) => ({
  ...(isError ? {isError: true} : {}),
  content: isError ? [{type: 'text', text: JSON.stringify(data)}] : [],
  structuredContent: data,
});

function errorStatus(error) {
  const signature = [error?.code, error?.message].filter(Boolean).join(' ');
  // `unsupported` means the connection does not expose the capability at all.
  // A rejected cluster/environment/argument is a request error: reporting it as
  // `unsupported` makes callers conclude the tool is missing for this hospital.
  if (/UNSUPPORTED_CAPABILITY/.test(signature)) return 'unsupported';
  if (/\b403\b|permission|forbidden|权限不足|无权限|没有权限|未授权/i.test(signature)) return 'permission_denied';
  return 'error';
}

// Each entry warms a different backend host. `envs` validates the session;
// `log_stores` and `monitor_clusters` open the log platform and Grafana
// connections. Without them the first real logs/monitor call pays that setup
// itself: measured 1469ms median cold vs 345ms when the hosts were warm.
const PREWARM_OPERATIONS = ['envs', 'log_stores', 'monitor_clusters'];

function prewarm(profile, backend) {
  if (!prewarmEnabled || prewarmedProfiles.has(profile) || !backend.routes.has('envs')) return;
  prewarmedProfiles.add(profile);
  // Run after the capabilities response leaves; this validates the session and
  // populates the discovery cache without delaying the caller.
  setTimeout(() => {
    const operations = PREWARM_OPERATIONS.filter(operation => backend.routes.has(operation));
    void Promise.allSettled(operations.map(operation => invoke(operation, {profile}, {}, undefined, backend)))
      .then(results => {
        // A failed envs probe means the profile is not usable yet; let a later
        // capabilities call try again instead of caching the failure.
        if (results[0]?.status === 'rejected') prewarmedProfiles.delete(profile);
      });
  }, 0);
}

// A hint is only useful if calling it will not answer `unsupported`.
function filterRoutedActions(actions, operations) {
  if (!Array.isArray(actions)) return actions ?? [];
  return actions.filter(action => typeof action?.tool === 'string' &&
    operations.has(action.tool.replace(/^matrix_/, '')));
}

function translateActions(data, profile, requestedTarget) {
  if (!Array.isArray(data?.nextActions)) return data;
  const prefix = profile + '_matrix_';
  return {...data, nextActions: data.nextActions.map(action => {
    if (typeof action.tool !== 'string' || !action.tool.startsWith(prefix)) return action;
    const args = action.arguments;
    if (!args || typeof args !== 'object') return action;
    const {envCode, cluster, ...remaining} = args;
    const suffix = action.tool.slice(prefix.length);
    const target = suffix.startsWith('monitor_') && suffix !== 'monitor_pods'
      ? {profile} : {profile, ...(cluster ? {cluster} : {}), ...(envCode ? {envCode} : {})};
    if (!envCode && !cluster && suffix === 'monitor_pods' && requestedTarget.cluster) target.cluster = requestedTarget.cluster;
    return {...action, tool: 'matrix_' + suffix, arguments: {...remaining, target}};
  })};
}

// Capability hints (targets.*.discoveryTool and friends) come from the per-profile
// backend, so they carry that backend's own tool names. Callers of the unified
// server can only call matrix_* tools, so rewrite the hints to match.
function translateToolNames(value, profile) {
  const prefix = profile + '_matrix_';
  if (typeof value === 'string') return value.startsWith(prefix) ? 'matrix_' + value.slice(prefix.length) : value;
  if (Array.isArray(value)) return value.map(item => translateToolNames(item, profile));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, translateToolNames(item, profile)]));
  }
  return value;
}

async function invoke(operation, requestedTarget, args, signal, backend, options = {}) {
  const startedAt = options.startedAt ?? new Date().toISOString();
  const started = options.started ?? performance.now();
  const evidence = (source, extra = {}) => ({
    source,
    startedAt,
    fetchedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - started),
    ...extra,
  });
  const {profile} = readTarget(requestedTarget);
  if (operation === 'logs') args = logArgsForGoal(profile, args);
  if (profile === 'zy' && operation === 'logs') {
    if (args.podName !== undefined) fail('INVALID_ARGUMENT', '浙一日志按应用实例读取文件，不支持 podName。');
    const target = resolveTarget(requestedTarget, operation);
    const payload = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
    const data = await queryZyLogs(target, payload, signal);
    return {target, status: data.successfulHosts === 0 ? 'error' : 'partial', data, evidence: evidence('zy_publish_ssh')};
  }
  const adapterState = backends.state(profile);
  const adapterStarted = performance.now();
  backend ??= await backends.get(profile);
  const adapterMs = elapsedMs(adapterStarted);
  let tool = backend.routes.get(operation);
  if (!tool) fail('UNSUPPORTED_CAPABILITY', '当前连接未接入 ' + operation + '。');
  const target = resolveTarget(requestedTarget, operation, backend.manifest.targets?.sql?.defaultEnvCode);
  const properties = tool.inputSchema.properties || {};
  const payload = Object.fromEntries(Object.entries(args).filter(([key, value]) => !reserved.has(key) && value !== undefined));
  let mqClusterDetail = 'full';
  if (operation === 'mq_cluster') {
    mqClusterDetail = payload.detail ?? 'summary';
    if (!['summary', 'full'].includes(mqClusterDetail)) fail('INVALID_ARGUMENT', 'MQ 集群详情模式必须为 summary 或 full。');
    delete payload.detail;
  }
  if (operation === 'trace') {
    const {detail = 'full', focus, limit = 10} = payload;
    if (!['summary', 'focused', 'full'].includes(detail) || !Number.isInteger(limit) || limit < 1 || limit > 50 ||
        (detail === 'focused' && (typeof focus !== 'string' || !focus.trim() || focus.length > 512))) {
      fail('INVALID_ARGUMENT', '链路详情模式或 focused 筛选参数无效。');
    }
    delete payload.detail; delete payload.focus; delete payload.limit;
  }
  if (operation === 'mq_messages' && !payload.searchWay) payload.searchWay = 'topicName';
  if (operation === 'mq_messages' && profile !== 'hnxk' && payload.searchWay === 'topicName'
      && (payload.startTime != null || payload.endTime != null)) {
      const window = buildLogRequest(payload);
      const local = sec => new Date(Number(sec) * 1000 + 28800000).toISOString().slice(0, 19).replace('T', ' ');
      payload.startTime = local(window.startTime);
      payload.endTime = local(window.endTime);
  }
  let callArgs = payload;
  if (profile === 'hnxk' && !tool.name.startsWith('hnxk_matrix_')) {
    ({tool, args: callArgs} = nativeMqCall(operation, target, payload, backend));
  } else {
    if (operation === 'mq_message') delete callArgs.includeBody;
    const unknown = Object.keys(callArgs).find(key => !Object.hasOwn(properties, key));
    if (unknown) fail('INVALID_ARGUMENT', '该工具在所选连接上不支持参数 ' + unknown + '。');
    const legacyCompare = operation === 'incident_investigate' && payload.compareClusters;
    if (!legacyCompare && Object.hasOwn(properties, 'envCode') && target.envCode) callArgs.envCode = target.envCode;
    if (!legacyCompare && target.cluster && Object.hasOwn(properties, 'cluster')) callArgs.cluster = target.cluster;
    if (profile === 'yh' && operation === 'monitor_pods' && target.envCode) {
      if (callArgs.namespace && callArgs.namespace !== target.envCode) fail('TARGET_CONFLICT', 'namespace 与所选集群不一致。');
      callArgs.namespace = target.envCode;
    }
    if (profile === 'fygs' && operation === 'monitor_pods' && target.envCode) {
      const fygsNamespaces = Object.values(profiles.fygs.clusters ?? {});
      if (callArgs.namespace && fygsNamespaces.includes(callArgs.namespace) &&
          callArgs.namespace !== target.envCode) fail('TARGET_CONFLICT', 'namespace 与所选集群不一致。');
      callArgs.namespace ??= target.envCode;
    }
  }
  callArgs = Object.fromEntries(Object.entries(callArgs).filter(([, value]) => value !== undefined));
  const forceRefresh = args.refresh === true;
  const cacheTtlMs = stableDiscoveryTtlMs[operation];
  const cacheArgs = {...callArgs};
  delete cacheArgs.refresh;
  const cacheKey = cacheTtlMs ? JSON.stringify([profile, operation, target, cacheArgs]) : null;
  let cacheHit = false;
  let cacheAgeMs = null;
  let coalesced = false;
  let response;
  if (cacheKey && !forceRefresh) {
    const cached = stableDiscoveryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      response = cached.response;
      cacheHit = true;
      cacheAgeMs = Math.max(0, Date.now() - cached.storedAt);
    } else {
      stableDiscoveryCache.delete(cacheKey);
    }
  }
  if (!response && !forceRefresh && cacheKey && stableDiscoveryInflight.has(cacheKey)) {
    response = await stableDiscoveryInflight.get(cacheKey);
    cacheHit = true;
    coalesced = true;
  }
  const callStarted = performance.now();
  if (!response) {
    const request = backend.provider.call(tool.name, callArgs, {timeout: options.timeoutMs ?? 50000, signal});
    if (cacheKey) stableDiscoveryInflight.set(cacheKey, request);
    try {
      response = await request;
      if (cacheKey && !response.isError) {
        const storedAt = Date.now();
        stableDiscoveryCache.set(cacheKey, {response, storedAt, expiresAt: storedAt + cacheTtlMs});
      }
    } finally {
      if (cacheKey) stableDiscoveryInflight.delete(cacheKey);
    }
  }
  const providerRoundTripMs = elapsedMs(callStarted);
  const processingStarted = performance.now();
  const timingEvidence = () => {
    if (!['trace', 'trace_search', 'trace_rank', 'logs'].includes(operation)) return {};
    const provider = response._meta?.matrixQueryTiming;
    return {timing: {
      adapterState, adapterMs, providerRoundTripMs,
      ...(provider ? {provider} : {}),
      resultProcessingMs: elapsedMs(processingStarted),
    }};
  };
  const callEvidence = () => evidence(tool.name, {
    ...(cacheHit ? {cacheHit: true, ...(cacheAgeMs !== null ? {cacheAgeMs} : {}), ...(coalesced ? {coalesced: true} : {})} : {}),
    ...(cacheTtlMs ? {cacheTtlMs} : {}),
    ...timingEvidence(),
  });
  let data = response.structuredContent;
  if (data == null && Array.isArray(response.content)) {
    for (const block of [...response.content].reverse()) {
      if (block.type !== 'text') continue;
      try {
        const parsed = JSON.parse(block.text);
        if (parsed !== null && typeof parsed === 'object') { data = parsed; break; }
      } catch {}
    }
  }
  if (response.isError) {
    const raw = data?.error;
    const error = raw && typeof raw === 'object' ? raw : {code: 'QUERY_FAILED',
      message: typeof raw === 'string' ? raw : response.content?.find(block => block.type === 'text')?.text || 'Matrix 查询失败。'};
    return {target, status: errorStatus(error), error, evidence: callEvidence()};
  }
  if (data == null) data = {content: response.content};
  if (operation === 'mq_cluster' && mqClusterDetail !== 'full' && data?.data?.brokerServer) {
    data = summarizeMqCluster(data);
  }
  if (operation === 'trace') data = analyzeTrace(data, args);
  if (operation === 'mq_message' && profile !== 'hnxk' && args.includeBody === false && data.data) {
    const {body: omitted, messageBody: omittedMessage, ...summary} = data.data;
    data = {...data, data: summary};
  }
  if (operation === 'incident_investigate') {
    data = translateActions(data, profile, requestedTarget);
    if (data.clusters) {
      data.clusters = Object.fromEntries(Object.entries(data.clusters).map(([key, value]) =>
        [key, translateActions(value, profile, {profile, cluster: key})]));
    }
  } else data = translateActions(data, profile, requestedTarget);
  data = annotateUnsearchedAllowlist(data);
  const status = data?.found === false || data?.topicMatch?.status === 'no_match' ? 'no_match' :
    data?.complete === false || data?.coverage?.complete === false || data?.truncated === true || data?.hasMore === true ? 'partial' :
    (operation === 'logs' && Array.isArray(data?.logs) && data.logs.length === 0) ? 'no_match' : 'ok';
  return {
    target: operation === 'incident_investigate' && payload.compareClusters ? {profile} : target,
    status,
    data,
    evidence: callEvidence(),
  };
}

function supportedOperations(backend, target) {
  const operations = new Set(backend.routes.keys());
  if (target.profile === 'zy') operations.add('logs');
  return operations;
}

function capabilityMap(backend, target) {
  const operations = supportedOperations(backend, target);
  return [...operations].filter(name => name !== 'incident_investigate').sort().map(operation => {
    let supported = true;
    try { resolveTarget(target, operation, backend.manifest.targets?.sql?.defaultEnvCode); }
    catch { supported = false; }
    return {tool: 'matrix_' + operation, supported, permission: 'unverified',
      ...(target.profile === 'zy' && operation === 'logs' ? {source: 'zy_publish_ssh', clusters: ['A', 'B']} : {})};
  });
}

async function investigate(target, args, signal, backend) {
  const {profile} = readTarget(target);
  args = logArgsForGoal(profile, args);
  const textParameters = ['appCode', 'podName', 'traceId', 'keyword', 'topicName', 'msgId', 'indexMode'];
  for (const key of textParameters) {
    if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].trim() || args[key].length > 512)) {
      fail('INVALID_ARGUMENT', key + ' 格式无效。');
    }
  }
  const {appCode, podName, traceId, keyword, topicName, msgId, indexMode, compareClusters, includeDeployments} = args;
  const followTraces = args.followTraces === true;
  if (args.lastMinutes !== undefined && (!Number.isInteger(args.lastMinutes) || args.lastMinutes < 1 || args.lastMinutes > 60)) {
    fail('INVALID_ARGUMENT', 'lastMinutes 必须在 1 到 60 分钟之间。');
  }
  for (const key of ['compareClusters', 'includeDeployments', 'followTraces']) {
    if (args[key] !== undefined && typeof args[key] !== 'boolean') fail('INVALID_ARGUMENT', key + ' 必须为布尔值。');
  }
  if (msgId && !topicName) fail('INCIDENT_TOPIC_REQUIRED', '查询消息 ID 时需要 Topic。');
  if (includeDeployments && !appCode) fail('INCIDENT_APP_REQUIRED', '关联发布记录时需要 appCode。');
  if (![appCode, podName, traceId, keyword, topicName, args.startTime].some(value => value != null)) {
    fail('INCIDENT_SCOPE_REQUIRED', '请提供故障线索或明确时间段。');
  }
  if (compareClusters && (target.cluster || target.envCode)) fail('TARGET_CONFLICT', 'A/B 对比时请省略单集群和环境码。');
  const range = buildLogRequest({startTime: args.startTime, endTime: args.endTime, lastMinutes: args.lastMinutes});
  if (Number(range.endTime) - Number(range.startTime) > 3600) fail('INCIDENT_WINDOW_TOO_LARGE', '一次排查最多一小时。');
  if (INCIDENT_PROFILES.includes(profile)) return invoke('incident_investigate', target, args, signal, backend);
  if (compareClusters && !profiles[profile].clusters?.B) fail('OUT_OF_SCOPE', '当前排查流程未接入该连接的 A/B 环境。');
  const window = {startTime: range.startTime, endTime: range.endTime, timezone: 'Asia/Shanghai'};
  const scopes = compareClusters ? ['A', 'B'].map(cluster => ({profile, cluster})) : [target];

  async function collect(scope) {
    const timeoutMs = {
      logs: 12000,
      trace: 12000,
      trace_search: 10000,
      log_stats: 10000,
      mq_subscriptions: 10000,
      mq_message: 15000,
      monitor_pods: 8000,
      deployments: 8000,
    };
    async function step(operation, params) {
      const startedAt = new Date().toISOString();
      const started = performance.now();
      let outcome;
      try {
        outcome = await invoke(operation, scope, params, signal, backend, {timeoutMs: timeoutMs[operation]});
      } catch (error) {
        if (signal?.aborted) throw error;
        outcome = {target: scope, status: errorStatus(error), error: {code: error.code || 'QUERY_FAILED', message: error.message}};
      }
      return {source: operation, ...outcome, startedAt, durationMs: Math.round(performance.now() - started)};
    }
    const logs = step('logs', {
      appCode, podName, traceId, message: keyword || (!traceId ? msgId || topicName : undefined),
      indexMode, startTime: window.startTime, endTime: window.endTime, limit: 15,
    });
    const steps = [logs];
    const planSteps = ['logs'];
    // A supplied trace ID is already a precise key; query it in parallel with logs.
    if (traceId) { steps.push(step('trace', {traceId, detail: 'summary'})); planSteps.push('trace'); }
    // Error distribution and the slowest error traces are independent of the
    // log rows, so they join the first parallel batch when the profile routes
    // them. Without them a caller has to think of the follow-ups itself.
    const toBeijing = seconds => new Date(Number(seconds) * 1000 + 28800000).toISOString().slice(0, 19).replace('T', ' ');
    if (!traceId && backend.routes.has('trace_search')) {
      steps.push(step('trace_search', {traceState: 'ERROR', startTime: toBeijing(window.startTime), endTime: toBeijing(window.endTime), pageSize: 3}));
      planSteps.push('trace_search');
    }
    if (backend.routes.has('log_stats')) {
      steps.push(step('log_stats', {indexMode: indexMode ?? 'error_log', startTime: toBeijing(window.startTime), endTime: toBeijing(window.endTime), groupBy: 'appCode', size: 5}));
      planSteps.push('log_stats');
    }
    if (topicName) { steps.push(step('mq_subscriptions', {kind: 'topic', topicName})); planSteps.push('mq_subscriptions'); }
    if (msgId) { steps.push(step('mq_message', {topicName, msgId})); planSteps.push('mq_message'); }
    if (appCode || podName) { steps.push(step('monitor_pods', {keyword: podName || appCode, pageSize: 20})); planSteps.push('monitor_pods'); }
    if (includeDeployments) { steps.push(step('deployments', {appCode, pageSize: 5})); planSteps.push('deployments'); }
    const logResult = await logs;
    const traceIds = [...new Set([traceId, ...(logResult.data?.logs || []).map(row => row.traceId)]
      .map(value => typeof value === 'string' ? value.trim() : value)
      .filter(usableTraceId))];
    // Derived traces only start after logs return, so following them adds their
    // whole latency to every call. Off by default; nextActions carries the exact
    // matrix_trace calls so a caller that needs a chain pays for one it names.
    const followLimit = followTraces ? 1 : 0;
    const alreadyStarted = new Set(traceId ? [traceId] : []);
    for (const id of traceIds.slice(0, followLimit)) {
      if (!alreadyStarted.has(id)) {
        alreadyStarted.add(id);
        steps.push(step('trace', {traceId: id, detail: 'summary'}));
        planSteps.push('trace');
      }
    }
    const sources = await Promise.all(steps);
    const events = (logResult.data?.logs || []).flatMap(row => {
      for (const value of [row.time, row.timestamp, row['@timestamp'], row.__time__, row.logTime]) {
        if (value == null) continue;
        try {
          const point = Number(buildLogRequest({startTime: 0, endTime: value}).endTime);
          const date = new Date(point * 1000 + 28800000);
          if (Number.isFinite(date.valueOf())) return [{source: 'logs', time: date.toISOString().replace('Z', '+08:00'), traceId: row.traceId}];
        } catch {}
      }
      return [];
    }).sort((left, right) => left.time.localeCompare(right.time));
    const derivedCandidates = traceIds.slice(traceId ? 1 : 0);
    // "Omitted" means we meant to follow a candidate and could not. Declining
    // the follow-up is not an omission, so it is reported as available instead.
    const traceCandidatesOmitted = followTraces ? Math.max(0, derivedCandidates.length - followLimit) : 0;
    const logRows = logResult.data?.logs || [];
    const complete = sources.every(source => ['ok', 'no_match'].includes(source.status)) && traceCandidatesOmitted === 0 &&
      events.length === logRows.length;
    // complete=false alone cannot tell "a source failed" from "the log list is
    // capped at 15 of 40 rows". Name the cause so the caller does not have to
    // guess whether the evidence itself is untrustworthy.
    const reasons = [];
    if (sources.some(source => source.status === 'error')) reasons.push('source_error');
    if (sources.some(source => source.status === 'unsupported')) reasons.push('source_unsupported');
    if (sources.some(source => source.status === 'partial')) reasons.push('source_partial');
    if (logResult.data?.coverage?.complete === false) reasons.push('logs_paginated');
    if (traceCandidatesOmitted) reasons.push('trace_candidates_omitted');
    if (events.length !== logRows.length) reasons.push('timeline_incomplete');
    const rowsWithoutMessage = logRows.filter(row => typeof row.message !== 'string' || !row.message.trim()).length;
    const traceSearch = sources.find(source => source.source === 'trace_search');
    const mergedActions = [...(logResult.data?.nextActions || []), ...(traceSearch?.data?.nextActions || [])];
    const seenActions = new Set();
    const dedupedActions = mergedActions.filter(action => {
      const key = JSON.stringify(action);
      if (seenActions.has(key)) return false;
      seenActions.add(key);
      return true;
    });
    return {target: scope, plan: {strategy: 'clue_routed', steps: planSteps}, sources, timeline: events,
      findings: deriveFindings(sources), logLevels: logLevelCounts(logRows),
      coverage: {complete, reasons, traceCandidates: derivedCandidates.length, traceCandidatesOmitted,
        traceFollowUp: followTraces ? 'followed' : 'skipped',
        ...(traceSearch?.data?.total != null ? {errorTraceCandidates: traceSearch.data.total} : {}),
        // Some log platforms return no message column at all (wz packs its
        // payload into traceId), so findings stay empty by data, not by failure.
        ...(rowsWithoutMessage ? {logRowsWithoutMessage: rowsWithoutMessage} : {})},
      nextActions: filterRoutedActions(dedupedActions, supportedOperations(backend, scope))};
  }
  const reports = await Promise.all(scopes.map(collect));
  const complete = reports.every(report => report.coverage.complete);
  return {target, status: complete ? 'ok' : 'partial', data: compareClusters
    ? {queryWindow: window, clusters: {A: reports[0], B: reports[1]}, coverage: {complete}}
    : {queryWindow: window, ...reports[0]}};
}

async function health(target, args, signal, backend) {
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const checks = {};
  const run = async (name, operation, params = {}) => {
    if (!backend.routes.has(operation)) {
      checks[name] = {status: 'unsupported', operation};
      return;
    }
    const started = performance.now();
    try {
      const result = await invoke(operation, target, params, signal, backend);
      checks[name] = {
        status: result.status,
        operation,
        target: result.target,
        durationMs: Math.round(performance.now() - started),
        ...(result.evidence ? {evidence: result.evidence} : {}),
        ...(result.error ? {error: result.error} : {}),
      };
    } catch (error) {
      checks[name] = {
        status: errorStatus(error),
        operation,
        durationMs: Math.round(performance.now() - started),
        error: {code: error.code || 'QUERY_FAILED', message: error.message},
      };
    }
  };
  checks.adapter = {
    status: 'ok',
    provider: backend.provider?.id || target.profile,
    providerKind: backend.provider?.kind || 'unknown',
    registeredToolCount: backend.manifest?.registeredToolCount ?? backend.tools.size,
  };
  const probes = [
    ['environment', 'envs', {}],
    ['logs', 'log_stores', {}],
    ['mq', 'mq_instances', {}],
  ];
  if (args.appCode && args.podName) {
    probes.push(
      ['podConnection', 'pod_connect', {appCode: args.appCode, podName: args.podName}],
      ['arthas', 'pod_arthas_check', {appCode: args.appCode, podName: args.podName}],
    );
  } else {
    checks.podConnection = {status: 'skipped', reason: '需要同时提供 appCode 和 podName'};
    checks.arthas = {status: 'skipped', reason: '需要同时提供 appCode 和 podName'};
  }
  // These probes are independent; running them together keeps health latency near the slowest check.
  await Promise.all(probes.map(([name, operation, params]) => run(name, operation, params)));
  const statuses = Object.values(checks).map(check => check.status);
  const status = statuses.includes('error') || statuses.includes('permission_denied') ? 'error'
    : statuses.includes('partial') || statuses.includes('unsupported') || statuses.includes('skipped') ? 'partial' : 'ok';
  const fetchedAt = new Date().toISOString();
  return {target, status, checks, checkedAt: fetchedAt, timezone: 'Asia/Shanghai',
    evidence: {source: 'unified-health', startedAt, fetchedAt, durationMs: Math.round(performance.now() - started)}};
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({tools: toolList}));
const APP_RESOURCES = [
  {uri: CARD_RESOURCE_URI, name: 'Matrix 查询结果', mimeType: 'text/html;profile=mcp-app'},
  {uri: CONSOLE_RESOURCE_URI, name: 'Matrix 排查台', mimeType: 'text/html;profile=mcp-app'},
];
server.setRequestHandler(ListResourcesRequestSchema, async () => ({resources: APP_RESOURCES}));
server.setRequestHandler(ReadResourceRequestSchema, async ({params}) => {
  const uri = params?.uri;
  if (uri === CARD_RESOURCE_URI) {
    return {contents: [{uri, mimeType: 'text/html;profile=mcp-app', text: getCardHtml(),
      _meta: {'qoder/ui': {availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'inline'}}}]};
  }
  if (uri === CONSOLE_RESOURCE_URI) {
    const profileList = Object.entries(profiles).map(([profile, config]) => ({profile, label: config.label}));
    return {contents: [{uri, mimeType: 'text/html;profile=mcp-app', text: getConsoleHtml(profileList),
      _meta: {'qoder/ui': {availableDisplayModes: ['fullscreen'], preferredDisplayMode: 'fullscreen'}}}]};
  }
  throw new Error('Resource not found: ' + uri);
});
async function handleToolInner(params, signal) {
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const {target, ...args} = params.arguments || {};
  const operation = params.name.startsWith('matrix_') ? params.name.slice(7) : '';
  if (operation === 'app_console') {
    return toolResult({
      app: 'console',
      note: '排查台已打开。可用面板：实时告警（monitor 工具）、链路查询（matrix_trace）、快速排查（investigate）。',
      profiles: Object.entries(profiles).map(([profile, config]) => ({profile, label: config.label})),
    });
  }
  try {    if (operation === 'diagnosis_archive') return toolResult(await archive.save(args));
    if (operation === 'targets') return toolResult({
      targets: Object.entries(profiles).map(([profile, config]) =>
        ({profile, label: config.label, defaultEnvCode: config.env, clusters: config.clusters || null})),
      note: 'clusters 为连接级 A/B；具体操作可用的集群以 matrix_capabilities 返回的 targets 为准。',
    });
    const {profile} = readTarget(target);
    if (operation === 'logs' || operation === 'trace') {
      const startedAt = new Date().toISOString();
      const started = performance.now();
      const result = await invoke(operation, target, args, signal, undefined, {startedAt, started});
      return toolResult(result, Boolean(result.error));
    }
    const backend = await backends.get(profile);
    if (operation === 'capabilities') {
      prewarm(profile, backend);
      return toolResult({target, tools: capabilityMap(backend, target),
        targets: backend.manifest?.targets ? translateToolNames(backend.manifest.targets, profile) : null,
        workflows: ['matrix_investigate'], permission: 'unverified'});
    }
    if (operation === 'health') return toolResult(await health(target, args, signal, backend));
    if (operation === 'investigate') return toolResult(await investigate(target, args, signal, backend));
    if (operation === 'pod_candidates') {
      const result = await invoke('logs', target, {appCode: args.appCode, indexMode: args.indexMode ?? 'error_log', lastMinutes: args.lastMinutes ?? 15, limit: 100}, signal, backend);
      const rows = result.data?.logs || [];
      const candidates = [...new Set(rows.map(row => row.podName).filter(name => typeof name === 'string' && name.startsWith(args.appCode + '-')))].map(podName => ({podName, appCode: args.appCode}));
      return toolResult({...result, data: {...result.data, candidates, discovery: 'recent_logs', coverage: {...(result.data?.coverage || {}), mayMissSilentPods: true}}}, Boolean(result.error));
    }
    const result = await invoke(operation, target, args, signal, backend);
    return toolResult(result, Boolean(result.error));
  } catch (error) {
    return toolResult({
      target,
      status: errorStatus(error),
      error: {code: error.code || 'QUERY_FAILED', message: error.message},
      evidence: {
        source: 'unified-router',
        startedAt,
        fetchedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - started),
      },
    }, true);
  }
}
async function handleTool(params, signal) {
  const started = performance.now();
  const result = await handleToolInner(params, signal);
  void recordUsage({
    tool: params.name,
    profile: params.arguments?.target?.profile,
    isError: result.isError === true,
    durationMs: performance.now() - started,
  });
  return result;
}
server.setRequestHandler(CallToolRequestSchema, async ({params}, {signal}) => {
  if (['matrix_diagnosis_archive', 'matrix_diagnosis_replay'].includes(params.name)) return handleTool(params, signal);
  return archive.record(params.name, params.arguments, () => handleTool(params, signal));
});

await server.connect(new StdioServerTransport());
server.onclose = () => { void backends.close(); };
process.stdin.on('end', () => { void backends.close(); });
