import { MatrixQueryError } from './matrix-client.mjs';
import { buildLogRequest, queryLogs, queryLogStats } from './matrix-logs.mjs';
import { resolveMqInstance, mqApi } from './matrix-mq.mjs';
import { monitorResources } from './matrix-monitor.mjs';
import { traceApi, searchTraces } from './matrix-traces.mjs';
import { analyzeTrace } from './matrix-trace-analysis.mjs';
import { logErrorFindings, logLevelCounts } from './matrix-findings.mjs';
import { queryDeployments } from './matrix-deployments.mjs';
import { scopes } from './matrix-unified-targets.mjs';

const MAX_FOLLOWUPS = 2;
// One followed trace is enough to show where the time went; a second costs
// another second of blocking on the same serialized path.
const TRACE_FOLLOWUPS = 1;
const LOG_LIMIT = 15;
const POD_LIMIT = 20;
const TIMEZONE = 'Asia/Shanghai';

// Hospitals whose deep incident workflow is registered and routed. Fuyang MQ
// is wired for cluster A only (matching its fixed child MQ scope), so a
// cluster-B run reports MQ as an unsupported source instead of failing.
export const INCIDENT_PROFILES = ['yh', 'fygs', 'td'];
// Hospitals with a verified deployRecord source; strict response validation
// keeps a schema drift on any hospital from producing wrong rows.
export const DEPLOYMENT_PROFILES = ['yh', 'fygs', 'td'];

function incidentScope(profile) {
  const scope = scopes[profile];
  if (!scope) throw new MatrixQueryError('未知的排查连接配置。', {code: 'OUT_OF_SCOPE'});
  const clusters = scope.clusters ?? {A: scope.env};
  return {
    ...scope,
    clusters,
    label: scope.label,
    log: {
      defaultEnvCode: scope.env,
      clusters,
      clusterLabels: Object.fromEntries(Object.entries(clusters).map(([key, value]) => [value, key])),
      invalidMessage: `「${scope.label}」日志集群参数冲突或环境不支持；` +
        Object.entries(clusters).map(([key, value]) => `${key}=${value}`).join('，') + '。',
    },
  };
}

function token(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:%-]{1,512}$/.test(value) ? value : undefined;
}

function logMessageIdentity(row) {
  // Only follow a Topic and message ID present together on one log entry.
  const message = String(row.message || '');
  const read = (fields, values) => {
    // Truncation can cut an identifier in half. Conflicting values are ambiguous.
    const matches = row.messageTruncated ? [] : [...message.matchAll(new RegExp(
      `(?:^|[^\\w])(?:${fields})["']?\\s*[:=]\\s*["']?([a-zA-Z0-9_.:%-]+)`, 'gi',
    ))].map(match => match[1]);
    const distinct = [...new Set([...values, ...matches].filter(value => value != null && value !== ''))];
    return distinct.length === 1 ? token(distinct[0]) : undefined;
  };
  const topicName = read('topicName|topic', [row.topicName, row.topic]);
  const msgId = read('msgId|messageId', [row.msgId, row.messageId]);
  return topicName && msgId ? { topicName, msgId } : null;
}

function timestamp(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const raw = String(value).trim();
  if (/^\d{10}(?:\.\d+)?$/.test(raw)) return Number(raw) * 1000;
  if (/^\d{13}$/.test(raw)) return Number(raw);
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(raw)) return null;
  const iso = raw.replace(' ', 'T');
  const ms = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : iso + '+08:00');
  return Number.isFinite(ms) ? ms : null;
}

function beijingTime(ms) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().replace(/Z$/, '+08:00');
}

// Tongde-style profiles keep MQ in a separate environment namespace
// (apps -> middleware); profiles without a mapping run MQ in the same
// environment, and those with a fixed-A MQ scope (Fuyang) have no cluster B.
function mqClustersOf(profile) {
  const scope = scopes[profile];
  if (scope.mq?.clusters) return scope.mq.clusters;
  return profile === 'fygs' ? {A: scope.clusters.A} : scope.clusters ?? {A: scope.env};
}

function mqEnvOf(profile, envCode) {
  const scope = scopes[profile];
  const key = Object.keys(scope.clusters ?? {}).find(name => scope.clusters[name] === envCode);
  if (!key) return envCode;
  return mqClustersOf(profile)[key] ?? null;
}

function mqScopeOf(profile) {
  const clusters = mqClustersOf(profile);
  return {
    clusters,
    defaultEnvCode: clusters.A,
    clusterLabels: Object.fromEntries(Object.entries(clusters).map(([key, value]) => [value, key])),
    invalidMessage: `「${scopes[profile].label}」MQ 集群参数冲突或环境不支持；` +
      Object.entries(clusters).map(([key, value]) => `${key}=${value}`).join('，') + '。',
  };
}

function windowFor(args, profile) {
  if (args.msgId && !args.topicName) {
    throw new MatrixQueryError('按消息 ID 排查时需要提供 Topic。', { code: 'INCIDENT_TOPIC_REQUIRED' });
  }
  if (![args.appCode, args.podName, args.traceId, args.keyword, args.topicName].some(Boolean) && args.startTime == null && args.endTime == null) {
    throw new MatrixQueryError('请提供应用、Pod、traceId、消息 Topic、日志关键词或明确的故障时间范围。', { code: 'INCIDENT_SCOPE_REQUIRED' });
  }
  if (args.compareClusters && (args.cluster || args.envCode || args.mqInstanceId)) {
    throw new MatrixQueryError('A/B 对比会分别解析两边的目标，请省略单集群和 MQ 实例参数。', {code: 'INCIDENT_COMPARE_CONFLICT'});
  }
  if (args.includeDeployments && !args.appCode) {
    throw new MatrixQueryError('关联发布记录需要提供应用 appCode。', {code: 'INCIDENT_APP_REQUIRED'});
  }
  const range = buildLogRequest(args, Date.now(), incidentScope(profile).log);
  if (Number(range.endTime) - Number(range.startTime) > 3600) {
    throw new MatrixQueryError('一次故障排查最多查询一小时，请缩小时间范围。', { code: 'INCIDENT_WINDOW_TOO_LARGE' });
  }
  return range;
}

export async function investigateIncident(client, args, profile, range = windowFor(args, profile), signal = AbortSignal.timeout(20000)) {
  const scope = incidentScope(profile);
  const tool = profile + '_matrix_';
  const scopedClient = {
    baseUrl: client.baseUrl,
    apiPrefix: client.apiPrefix,
    request(path, options) {
      signal.throwIfAborted();
      return client.request(path, { ...options, signal });
    },
  };
  const { envCode, startTime, endTime } = range;
  const followTraces = args.followTraces === true;
  const cluster = scope.log.clusterLabels[envCode] ?? 'A';
  const window = {envCode, startTime, endTime};
  const sources = [];
  const nextActions = [];
  const tasks = [];

  async function collect(source, target, run) {
    const item = { source, target, status: 'ok', startedAt: new Date().toISOString() };
    const started = performance.now();
    sources.push(item);
    try {
      item.result = await run();
      if (item.result.complete === false) item.status = 'partial';
      if (item.result.found === false) item.status = 'no_match';
      if (source === 'logs' && Array.isArray(item.result.logs) && item.result.logs.length === 0 &&
          item.result.coverage?.complete === true) item.status = 'no_match';
    } catch (error) {
      item.status = 'error';
      item.error = { code: signal.aborted ? 'INCIDENT_TIMEOUT' : error.code || 'INCIDENT_QUERY_FAILED', message: error.message };
    } finally {
      item.durationMs = Math.round(performance.now() - started);
    }
    return item.result;
  }

  // A capability that this hospital has not wired for the selected cluster is
  // reported, not silently dropped, so coverage stays explainable.
  function recordUnsupported(source, message) {
    sources.push({source, target: {cluster}, status: 'unsupported', startedAt: new Date().toISOString(),
      durationMs: 0, error: {code: 'OUT_OF_SCOPE', message}});
  }

  const filters = {
    ...window, appCode: args.appCode, podName: args.podName, traceId: args.traceId,
    message: args.keyword || (!args.traceId && (args.msgId || args.topicName)) || undefined,
  };
  const indexes = args.indexMode ? [args.indexMode] : args.traceId ? ['error_log', 'app_log'] : ['error_log'];
  const logsTask = Promise.all(indexes.map(indexMode => collect('logs', {indexMode}, async () => {
    const result = await queryLogs(scopedClient, { ...filters, indexMode, limit: LOG_LIMIT }, { toolPrefix: profile, includeMqIdentity: true });
    return { ...result, complete: result.coverage.complete };
  })));
  // Error distribution and the slowest error traces are independent of the log
  // rows, so they run in the first parallel batch. They turn "where is it
  // failing and since when" into part of the first response instead of a
  // follow-up the caller has to think of.
  const beijing = seconds => new Date(Number(seconds) * 1000 + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
  tasks.push(collect('log_stats', {indexMode: 'error_log'}, async () => {
    const result = await queryLogStats(scopedClient, {
      startTime: beijing(window.startTime), endTime: beijing(window.endTime),
      indexMode: 'error_log', groupBy: 'appCode', size: 5,
    }, { clusterLabels: scope.log.clusterLabels });
    return {...result, found: result.total > 0, complete: true};
  }));
  if (!args.traceId) {
    tasks.push(collect('trace_search', {}, async () => {
      const result = await searchTraces(scopedClient, {
        traceState: 'ERROR', startTime: beijing(window.startTime), endTime: beijing(window.endTime), pageSize: 3,
      }, { envCode, cluster, toolPrefix: profile });
      return {...result, found: result.total > 0};
    }));
  }

  const traceIds = new Set();
  const traceCandidates = new Set();
  const messagePairs = new Map();
  // `follow` is false for trace IDs harvested from log rows: those queries can
  // only start after the log response, so following them adds their full
  // latency to every call. nextActions still names the calls to make instead.
  function addTrace(traceId, {follow = followTraces} = {}) {
    if (!traceId || traceCandidates.has(traceId)) return;
    traceCandidates.add(traceId);
    const call = {envCode, traceId};
    if (!follow) { nextActions.push({tool: tool + 'trace', arguments: call}); return; }
    traceIds.add(traceId);
    if (traceIds.size > TRACE_FOLLOWUPS) {
      if (traceIds.size === TRACE_FOLLOWUPS + 1) nextActions.push({tool: tool + 'trace', arguments: call});
      return;
    }
    tasks.push(collect('trace', {traceId}, async () => {
      const data = await traceApi(scopedClient, 'info', {envCode, traceID: traceId});
      return {found: data != null, traceId,
        startTime: data?.startTime ?? data?.trace?.startTime ?? null,
        ...(data == null ? {} : {summary: analyzeTrace({found: true, trace: data}, {detail: 'summary'}).summary})};
    }));
    nextActions.push({tool: tool + 'trace', arguments: call});
  }

  const mqEnvCode = mqEnvOf(profile, envCode);
  const mqTarget = mqEnvCode ? {envCode: mqEnvCode, instanceId: args.mqInstanceId} : null;
  let mqInstance;
  const getMqInstance = () => (mqInstance ??= resolveMqInstance(scopedClient, mqTarget, mqScopeOf(profile)));
  function addMessage(pair) {
    if (!pair || !mqTarget) return;
    const key = JSON.stringify([pair.topicName, pair.msgId]);
    if (messagePairs.has(key)) return;
    messagePairs.set(key, pair);
    if (messagePairs.size > MAX_FOLLOWUPS) {
      if (messagePairs.size === MAX_FOLLOWUPS + 1) nextActions.push({tool: tool + 'mq_message', arguments: {...mqTarget, ...pair}});
      return;
    }
    tasks.push(collect('mq_message', pair, async () => {
      const instance = await getMqInstance();
      const {data} = await mqApi(scopedClient, 'message', {instanceId: instance.id, ...pair});
      const tracks = data?.messageTrackList;
      return {
        found: data != null, instanceId: instance.id, ...pair,
        bornTimestamp: data?.bornTimestamp ?? data?.bornTime ?? null,
        storeTimestamp: data?.storeTimestamp ?? data?.storeTime ?? null,
        tracks: Array.isArray(tracks) ? tracks.slice(0, 10).map(track => ({
          group: track.consumerGroup, status: track.trackType, error: track.exceptionDesc?.slice?.(0, 300),
        })) : [],
        complete: data != null && Array.isArray(tracks) && tracks.length <= 10,
      };
    }));
    nextActions.push({tool: tool + 'mq_message', arguments: {...mqTarget, ...pair}});
  }

  if (args.includeDeployments) {
    if (!DEPLOYMENT_PROFILES.includes(profile)) {
      recordUnsupported('deployments', `「${scope.label}」未接入发布记录查询。`);
    } else {
      const target = {envCode, appCode: args.appCode};
      tasks.push(collect('deployments', target, () => queryDeployments(scopedClient, {...target, pageSize: 5}, profile)));
      nextActions.push({tool: tool + 'deployments', arguments: target});
    }
  }
  if (!mqTarget) {
    recordUnsupported('mq', `「${scope.label}」MQ 未接入集群 ${cluster}。`);
  }
  addTrace(args.traceId, {follow: true});
  if (args.msgId) addMessage({topicName: args.topicName, msgId: args.msgId});
  if (args.topicName && mqTarget) {
    tasks.push(collect('mq_subscriptions', {topicName: args.topicName}, async () => {
      const instance = await getMqInstance();
      const {data} = await mqApi(scopedClient, 'topic/subDetail', {instanceId: instance.id, topicName: args.topicName});
      if (!Array.isArray(data?.groups)) {
        throw new MatrixQueryError('MQ 订阅接口未返回 groups 数组。', {code: 'INVALID_MQ_RESPONSE'});
      }
      return {
        instanceId: instance.id, totalGroups: data.groups.length,
        groups: data.groups.slice(0, 10).map(group => ({
          groupId: group.groupId,
          delay: group.Delay ?? group.delay ?? null,
          lastConsumeTime: group.LastConsumeTime ?? group.lastConsumeTime ?? null,
        })),
        complete: data.groups.length <= 10,
      };
    }));
    nextActions.push({tool: tool + 'mq_subscriptions', arguments: {...mqTarget, kind: 'topic', topicName: args.topicName}});
  }

  function addPods(keyword, exact) {
    tasks.push(collect('pods', {namespace: envCode, keyword, exact}, async () => {
      const result = await monitorResources(scopedClient, 'pod', {namespace: envCode, keyword, pageSize: POD_LIMIT});
      const rows = exact ? result.rows.filter(row => row.name === keyword) : result.rows;
      const complete = result.complete && !result.hasMore;
      return { ...result, rows, complete, ...(complete && rows.length === 0 ? {found: false} : {}) };
    }));
    nextActions.push({tool: tool + 'monitor_pods', arguments: {namespace: envCode, keyword}});
  }

  if (args.podName || args.appCode) addPods(args.podName || args.appCode, Boolean(args.podName));
  const logResults = await logsTask;
  const logs = logResults.flatMap(result => result?.logs || []);
  for (const log of logs) {
    addTrace(token(log.traceId));
    const pair = logMessageIdentity(log);
    if (pair && (!args.topicName || pair.topicName === args.topicName) && (!args.msgId || pair.msgId === args.msgId)) {
      addMessage(pair);
    }
  }
  if (!args.podName && !args.appCode) {
    const pods = [...new Set(logs.map(row => token(row.podName)).filter(Boolean))];
    if (pods.length === 1) addPods(pods[0], true);
  }
  await Promise.all(tasks);
  for (const result of logResults) {
    nextActions.push(...(result?.nextActions || []).filter(next => next.tool === tool + 'logs'));
  }

  const timeline = [];
  const findings = [];
  let eventsWithoutTime = 0;
  function addEvent(source, event, raw, details) {
    const ms = (Array.isArray(raw) ? raw : [raw]).map(timestamp).find(value => value !== null);
    if (ms === undefined) {
      eventsWithoutTime++;
      return;
    }
    timeline.push({source, event, timeMs: ms, time: beijingTime(ms), ...details});
  }
  for (const item of sources) {
    const result = item.result;
    if (!result) continue;
    if (item.source === 'logs') {
      result.logs.forEach((row, rowIndex) => addEvent('logs', 'log',
        [row.time, row.timestamp, row['@timestamp'], row.__time__, row.logTime],
        {indexMode: item.target.indexMode, rowIndex, traceId: row.traceId, podName: row.podName, level: row.level}));
    }
    if (item.source === 'deployments') {
      for (const row of result.rows) {
        const ms = timestamp(row.deployedTime);
        if (ms === null || (ms >= Number(startTime) * 1000 && ms <= Number(endTime) * 1000)) {
          addEvent('deployments', 'deployment_started', row.deployedTime,
            {deployId: row.deployId, appCode: row.appCode, status: row.status});
        }
      }
    }
    if (item.source === 'trace' && result.found) addEvent('trace', 'trace_started', result.startTime, item.target);
    if (item.source === 'trace_search' && result.found) {
      for (const found of result.traces ?? []) {
        addEvent('trace_search', 'error_trace', [found.startMs], {
          traceId: found.traceId, durationMs: found.durationMs,
          endpoint: found.endpointNames?.[0], isError: found.isError,
        });
      }
    }
    if (item.source === 'mq_subscriptions') {
      for (const group of result.groups) {
        if (Number(group.delay) > 0) findings.push({type: 'mq_backlog', ...item.target, ...group});
      }
    }
    if (item.source === 'pods' && args.podName) {
      for (const pod of result.rows) {
        if (Number(pod.RestartNum) > 0) {
          findings.push({type: 'pod_restarts', podName: pod.name, restartCount: Number(pod.RestartNum), observedAt: result.fetchedAt});
        }
      }
    }
    if (item.source === 'mq_message' && result.found) {
      for (const track of result.tracks) {
        if (track.error?.trim()) findings.push({type: 'mq_track_error', ...item.target, ...track});
      }
      addEvent('mq_message', 'message_born', result.bornTimestamp, item.target);
      addEvent('mq_message', 'message_stored', result.storeTimestamp, item.target);
    }
  }
  // Group repeated ERROR/FATAL rows the same way the unified path does, so the
  // caller does not have to diff stack traces by eye on any hospital.
  findings.push(...logErrorFindings(logs));
  timeline.sort((a, b) => a.timeMs - b.timeMs);
  const traceCandidatesOmitted = followTraces ? Math.max(0, traceIds.size - TRACE_FOLLOWUPS) : 0;
  const messageCandidatesOmitted = Math.max(0, messagePairs.size - MAX_FOLLOWUPS);
  // Same vocabulary as the unified path, so a caller reads one contract.
  const reasons = [];
  if (sources.some(item => item.status === 'error')) reasons.push('source_error');
  if (sources.some(item => item.status === 'unsupported')) reasons.push('source_unsupported');
  if (sources.some(item => item.status === 'partial')) reasons.push('source_partial');
  if (traceCandidatesOmitted) reasons.push('trace_candidates_omitted');
  if (messageCandidatesOmitted) reasons.push('message_candidates_omitted');
  if (eventsWithoutTime) reasons.push('timeline_incomplete');
  return {
    target: {cluster, envCode},
    queryWindow: {startTime: beijingTime(Number(startTime) * 1000), endTime: beijingTime(Number(endTime) * 1000), timezone: TIMEZONE},
    sources, timeline, findings, nextActions, logLevels: logLevelCounts(logs),
    coverage: {
      complete: !traceCandidatesOmitted && !messageCandidatesOmitted && !eventsWithoutTime &&
        sources.every(item => item.status === 'ok' || item.status === 'no_match'),
      traceCandidatesOmitted, messageCandidatesOmitted, eventsWithoutTime, reasons,
      traceFollowUp: followTraces ? 'followed' : 'skipped',
      scope: '仅覆盖本次查询来源。时间范围用于日志筛选，Trace 和 MQ 按 ID 查询，Pod 为读取时的快照。发布记录只查最近 5 条，窗口内的发布进入时间线。',
    },
  };
}

export function registerIncidentTool(server, { z, makeClient, toolResult, errorResult, profile }) {
  const scope = incidentScope(profile);
  const tool = profile + '_matrix_';
  const clue = () => z.string().trim().min(1).max(512).optional();
  const time = z.union([z.string(), z.number()]).optional();
  server.registerTool(tool + 'incident_investigate', {
    description: `${scope.label}只读故障排查。按应用、Pod、traceId、Topic、日志关键词或明确时间段关联日志、链路、MQ 和 Pod 监控，返回北京时间线及各来源的覆盖状态。订单号可作为日志关键词。`,
    inputSchema: {
      includeDeployments: z.boolean().default(false).describe('有 appCode 时附带最近 5 条发布记录。'),
      followTraces: z.boolean().default(false).describe('跟随日志里的 traceId 取 1 条链路摘要。默认 false：日志与 Pod 立即返回，链路按 nextActions 单独调用。'),
      compareClusters: z.boolean().default(false).describe('在相同时间段分别查询 A/B 集群。省略 cluster、envCode、mqInstanceId。'),
      cluster: z.enum(['A', 'B']).optional(),
      envCode: z.enum(Object.values(scope.clusters)).optional(),
      appCode: clue(), podName: clue(), traceId: clue(), keyword: clue(), topicName: clue(), msgId: clue(),
      indexMode: clue(), mqInstanceId: z.union([z.string().trim().min(1), z.number().int().positive()]).optional(),
      startTime: time, endTime: time, lastMinutes: z.number().int().min(1).max(60).default(5),
    },
    annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false},
  }, async (args, extra) => {
    try {
      const range = windowFor(args, profile);
      const client = await makeClient({});
      const timeout = AbortSignal.timeout(20000);
      const signal = extra?.signal ? AbortSignal.any([timeout, extra.signal]) : timeout;
      if (!args.compareClusters) {
        return toolResult(await investigateIncident(client, args, profile, range, signal), `${scope.label} Matrix 故障排查结果`);
      }
      const reports = await Promise.all(Object.values(scope.clusters).map(envCode =>
        investigateIncident(client, args, profile, { ...range, envCode }, signal)));
      const [A, B] = reports;
      return toolResult({
        queryWindow: A.queryWindow,
        clusters: {A, B},
        coverage: {complete: A.coverage.complete && B.coverage.complete},
      }, `${scope.label} Matrix A/B 集群故障排查结果`);
    } catch (error) {
      return errorResult(error);
    }
  });
}
