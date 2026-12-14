import { MatrixQueryError } from './matrix-client.mjs';
import { measureQueryStage } from './matrix-query-timing.mjs';

export function resolveLogEnv({ cluster, envCode } = {}, options = {}) {
  const normalized = envCode?.replace(/\s+/g, '');
  const clusters = options.clusters || { A: 'yhyy', B: 'yhyy-clusterb' };
  const envCodes = options.envCodes || Object.values(clusters);
  const defaultEnvCode = options.defaultEnvCode || 'yhyy';
  const mapped = cluster ? clusters[cluster] : null;
  if ((normalized && !envCodes.includes(normalized)) || (mapped && normalized && mapped !== normalized)) {
    throw new MatrixQueryError(options.invalidMessage || '日志集群参数冲突或环境不支持；A=yhyy，B=yhyy-clusterb。', { code: 'INVALID_LOG_ENV' });
  }
  return mapped || normalized || defaultEnvCode;
}

function toSeconds(value) {
  if (typeof value === 'number' || /^\d+(\.\d+)?$/.test(value)) {
    const n = Number(value);
    return Math.floor(n >= 1e12 ? n / 1000 : n);
  }
  // Matrix local timestamps use China Standard Time, independent of the host timezone.
  const text = String(value).trim();
  const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(text)
    ? text.replace(' ', 'T') + '+08:00' : text;
  return Math.floor(Date.parse(iso) / 1000);
}

export function buildLogRequest(args = {}, now = Date.now(), options = {}) {
  const envCode = resolveLogEnv(args, options);
  if ((args.startTime == null) !== (args.endTime == null)) throw new MatrixQueryError('startTime 和 endTime 必须一起提供。', { code: 'INVALID_LOG_TIME' });
  const end = args.endTime == null ? Math.floor(now / 1000) : toSeconds(args.endTime);
  const start = args.startTime == null ? end - (args.lastMinutes ?? 5) * 60 : toSeconds(args.startTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) throw new MatrixQueryError('日志时间范围无效。', { code: 'INVALID_LOG_TIME' });
  const filterIs = ['appCode', 'podName', 'traceId'].filter(key => args[key]).map(key => `${key}:${args[key]}`);
  filterIs.push(`envCode:${envCode}`);
  return { envCode, indexMode: args.indexMode || 'error_log', startTime: String(start), endTime: String(end), filterIs, ...(args.message ? { message: args.message } : {}) };
}

export async function logApi(client, endpoint, body) {
  const response = await measureQueryStage('matrixRequestMs', () => client.request(
    `${client.apiPrefix}/logManage/logSearch/${endpoint}`, body ? {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    } : {}));
  if (!response.ok || response.json?.success !== true) {
    throw new MatrixQueryError(response.json?.errorMsg || response.json?.message || `日志接口失败 (HTTP ${response.status})`, { code: 'LOG_QUERY_FAILED' });
  }
  return response.json.data;
}

function cleanHighlight(value) {
  return typeof value === 'string' ? value.replace(/<span\b[^>]*>/gi, '').replace(/<\/span>/gi, '') : value;
}

export function logOutputSchema(z) {
  return {
    detail: z.enum(['summary', 'full']).default('summary').describe('默认返回日志摘要。需要完整异常堆栈或原始字段时使用 full。'),
    limit: z.number().int().min(1).max(1000).optional().describe('默认摘要 10 条，完整模式 50 条。'),
    offset: z.number().int().min(0).default(0),
  };
}

const summaryFields = ['time', 'timestamp', '@timestamp', '__time__', 'logTime', 'level', 'appCode', 'podName', 'traceId', 'message'];
const mqIdentityFields = ['topicName', 'topic', 'msgId', 'messageId'];
// A trace ID is only usable when it is a single whitespace-free token. Some
// log platforms pack a pipe-delimited payload into the traceId column, and such
// a value must never be turned into a lookup.
export const usableTraceId = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/\s/.test(value);

function refinementFor(rows, filters, nextWindows) {
  const addFilters = ['traceId', 'podName', 'appCode', 'message'].filter(key => !filters[key]);
  const sampleCandidates = {};
  for (const key of ['appCode', 'podName']) {
    if (filters[key]) continue;
    const counts = new Map();
    for (const row of rows) {
      const value = cleanHighlight(row[key]);
      if (typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(value)) {
        counts.set(value, (counts.get(value) ?? 0) + 1);
      }
    }
    if (counts.size) sampleCandidates[key] = [...counts]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 3).map(([value, sampleHits]) => ({value, sampleHits}));
  }
  return {
    strategy: nextWindows.length ? 'split_window_or_filter' : 'narrow_by_clue',
    addFilters,
    ...(Object.keys(sampleCandidates).length ? {sampleCandidates} : {}),
    note: '按故障线索选择过滤条件。样本候选只来自当前批次，收窄后只代表新的筛选范围。',
  };
}

export async function queryLogs(client, args, options = {}) {
  const request = buildLogRequest(args, Date.now(), options);
  const detail = args.detail ?? 'summary';
  const offset = args.offset ?? 0;
  // The backend `size` cap is 1000 and there is no server-side offset, so rows
  // past 1000 in one window are unreachable; fail fast instead of returning a
  // silent empty page after following this tool's own offset continuation.
  if (offset >= 1000) {
    throw new MatrixQueryError('单时间窗日志最多取回前 1000 条（后端 size 上限）。请缩小时间窗，或加 appCode/podName/关键词 过滤后重新查询。', { code: 'LOG_OFFSET_BEYOND_CAP' });
  }
  const limit = args.limit ?? (detail === 'full' ? 50 : 10);
  // The backend honors `size` (verified live) but has no server-side offset,
  // so fetch exactly the rows this page needs. Backends that ignore `size`
  // (SLS environments) still work through the local slice below.
  const fetchSize = Math.min(offset + limit, 1000);
  const data = await logApi(client, 'query', { ...request, size: fetchSize });
  let shellProbe = null;
  if (Array.isArray(data?.logs) && data.logs.length === 0 && typeof options.shellFallback === 'function') {
    const fallback = await options.shellFallback({ client, args, request });
    if (fallback?.logs?.length) return { ...fallback, indexResult: { target: { envCode: request.envCode, indexMode: request.indexMode }, total: data.total ?? 0 } };
    // 兜底跑过但没有产出时保留诊断，避免"索引空"和"shell 通道失败"无法区分。
    if (fallback) shellProbe = { pods: fallback.shellPods ?? [], errors: fallback.shellErrors ?? [] };
  }
  if (!Array.isArray(data?.logs)) throw new MatrixQueryError('日志接口未返回 logs 数组。', { code: 'INVALID_LOG_RESPONSE' });
  const page = data.logs.slice(offset, offset + limit);
  const logs = page.map(row => {
    if (detail === 'full') return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, cleanHighlight(value)]));
    const fields = options.includeMqIdentity ? [...summaryFields, ...mqIdentityFields] : summaryFields;
    const summary = Object.fromEntries(fields.filter(key => ['string', 'number'].includes(typeof row[key]))
      .map(key => [key, cleanHighlight(row[key])]));
    for (const key of Object.keys(summary)) {
      const value = summary[key];
      const maxLength = key === 'message' ? 600 : 512;
      if (typeof value === 'string' && value.length > maxLength) {
        if (key === 'traceId' || mqIdentityFields.includes(key)) delete summary[key];
        else summary[key] = value.slice(0, maxLength) + '…';
        if (key === 'message') summary.messageTruncated = true;
      }
    }
    return summary;
  });
  const hasMore = offset + logs.length < data.logs.length;
  const cluster = options.clusterLabels?.[request.envCode] || (request.envCode === 'yhyy' ? 'A' : request.envCode === 'yhyy-clusterb' ? 'B' : null);
  const {envCode, indexMode, startTime, endTime} = request;
  const filters = Object.fromEntries(['appCode', 'podName', 'traceId', 'message'].filter(key => args[key]).map(key => [key, args[key]]));
  const timeRange = {startTime, endTime, timezone: 'Asia/Shanghai'};
  const total = data.total ?? null;
  const reportedTotal = total !== null && total !== '' && Number.isSafeInteger(Number(total)) && Number(total) >= 0 ? Number(total) : null;
  const backendHasMore = reportedTotal === null || reportedTotal < data.logs.length
    ? null : reportedTotal > data.logs.length;
  // The backend honors `size`: reaching the requested fetch size with a larger
  // total means this runtime capped the page, so the continuation is offset
  // pagination rather than a narrower window. A short or oversized batch means
  // the backend caps or ignores `size` and keeps the old window-split advice.
  const serverCapped = backendHasMore === true && data.logs.length === fetchSize && offset < fetchSize;
  // Overlap the midpoint by one second because the backend's end-boundary
  // inclusion rule has not been verified. Keep each window's coverage separate.
  const start = Number(startTime), end = Number(endTime);
  const midpoint = Math.floor((start + end) / 2);
  const nextWindows = backendHasMore === true && !serverCapped && end - start >= 4 ? [
    {startTime, endTime: String(midpoint + 1)},
    {startTime: String(midpoint), endTime},
  ] : [];
  const moreRows = (hasMore || serverCapped) && logs.length > 0;
  const nextOffset = moreRows ? offset + logs.length : null;
  const traceIds = new Set(logs.map(row => typeof row.traceId === 'string' ? row.traceId.trim() : '')
    .filter(usableTraceId));
  const nextActions = [];
  if (options.toolPrefix) {
    for (const traceId of [...traceIds].slice(0, 3)) {
      nextActions.push({tool: `${options.toolPrefix}_matrix_trace`, arguments: {envCode, traceId}});
    }
    if ((hasMore || serverCapped) && nextOffset !== null && nextOffset < 1000) {
      nextActions.push({tool: `${options.toolPrefix}_matrix_logs`, arguments: {envCode, indexMode, startTime, endTime, ...filters, detail, limit, offset: nextOffset}});
    }
  }
  return {
    target: {envCode, ...(cluster ? {cluster} : {}), indexMode},
    timeRange, filters, detail, logs, total, backendReturned: data.logs.length,
    returned: logs.length, offset, hasMore, nextOffset,
    ...(detail === 'full' ? {histograms: data.histograms ?? []} : {}),
    ...(indexMode === 'error_log' && offset === 0 && !data.logs.some(row => usableTraceId(typeof row.traceId === 'string' ? cleanHighlight(row.traceId).trim() : null)) ? {
      logStoreHint: {indexMode: 'app_log', purpose: '查请求入口或 traceId 时，使用原时间窗和适用的业务线索。先确认目标环境支持该日志库。'},
    } : {}),
    coverage: {
      complete: backendHasMore === false && !hasMore && offset === 0,
      pagination: serverCapped ? 'request-capped' : 'backend-batch-slice',
      backendHasMore,
      backendTotal: reportedTotal,
      backendReturned: data.logs.length,
      requested: {startTime, endTime, timezone: 'Asia/Shanghai', fetchSize},
      returned: {offset, limit: logs.length},
      ...(backendHasMore === true ? {
        reason: serverCapped ? 'request_capped' : 'backend_more_rows',
        refinement: refinementFor(data.logs, filters, nextWindows),
      } : {}),
      ...(nextWindows.length ? {nextWindows, windowOverlapSeconds: 1} : {}),
      ...(backendHasMore === null ? {reason: 'backend_total_unknown'} : {}),
      ...(serverCapped ? {note: '本次按请求条数截取（size=offset+limit，单窗上限 1000 条）。需要更多日志时提高 limit 或用 offset 续页，也可以按线索收窄查询。'} : {}),
      ...(backendHasMore === true && !serverCapped ? {note: nextWindows.length
        ? '后端只返回部分日志。按故障线索加筛选条件，或查询更小的时间窗。'
        : '后端只返回部分日志，时间窗已无法继续安全拆分。按故障线索收窄查询。'} : {}),
      ...(backendHasMore === null ? {note: '后端返回的总数缺失或不一致，查询覆盖范围未知。'} : {}),
    },
    ...(nextActions.length ? {nextActions} : {}),
    ...(shellProbe ? {shellProbe} : {}),
  };
}

// Verified against the live backend: the raw-DSL path ignores the body's
// startTime/endTime, `@timestamp` ranges take epoch milliseconds, and text
// fields only aggregate through their `.keyword` subfield.
const LOG_STATS_FIELDS = { appCode: 'appCode.keyword', podName: 'podName.keyword', level: 'level.keyword' };

export function logStatsSchema(z, target = {}) {
  return {
    ...target, indexMode: z.string().min(1).default('error_log'),
    startTime: z.union([z.string(), z.number()]).optional().describe('与 endTime 一起提供；Unix秒/毫秒、ISO 或北京时间 YYYY-MM-DD HH:mm:ss'),
    endTime: z.union([z.string(), z.number()]).optional(),
    lastMinutes: z.number().int().min(1).max(43200).default(30),
    groupBy: z.enum(Object.keys(LOG_STATS_FIELDS)).default('appCode').describe('terms 聚合维度'),
    message: z.string().optional().describe('全文关键词，可选'),
    appCode: z.string().optional(), podName: z.string().optional(), traceId: z.string().optional(),
    intervalSeconds: z.number().int().min(60).max(86400).optional().describe('时间直方图步长，默认按窗口自动取，60 的倍数'),
    size: z.number().int().min(1).max(20).default(10).describe('terms 分组 Top N'),
  };
}

export async function queryLogStats(client, args, options = {}) {
  if (args.groupBy !== undefined && !LOG_STATS_FIELDS[args.groupBy]) {
    throw new MatrixQueryError(`groupBy 仅支持 ${Object.keys(LOG_STATS_FIELDS).join('、')}。`, { code: 'INVALID_ARGUMENT' });
  }
  const request = buildLogRequest(args, Date.now(), options);
  const startMs = Number(request.startTime) * 1000;
  const endMs = Number(request.endTime) * 1000;
  const windowSeconds = Math.max(1, Math.floor((endMs - startMs) / 1000));
  const intervalSeconds = args.intervalSeconds ?? Math.max(60, Math.ceil(windowSeconds / 120 / 60) * 60);
  const termFilters = [];
  for (const key of ['appCode', 'podName', 'traceId', 'envCode']) {
    const value = key === 'envCode' ? request.envCode : args[key];
    if (value) termFilters.push({ term: { [`${key}.keyword`]: value } });
  }
  const query = { bool: { filter: [{ range: { '@timestamp': { gte: startMs, lte: endMs } } }, ...termFilters] } };
  if (args.message) query.bool.filter.push({ match: { message: args.message } });
  const dsl = {
    size: 0, track_total_hits: true, query,
    aggs: {
      group: { terms: { field: LOG_STATS_FIELDS[args.groupBy ?? 'appCode'], size: args.size ?? 10 } },
      timeline: { date_histogram: { field: '@timestamp', fixed_interval: `${intervalSeconds}s` } },
    },
  };
  const data = await logApi(client, 'searchEsByBodyString', { ...request, searchBodyString: JSON.stringify(dsl) });
  let raw = data;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = null; } }
  if (!raw || typeof raw !== 'object' || !raw.hits) throw new MatrixQueryError('日志聚合接口未返回 ES 结果。', { code: 'INVALID_LOG_RESPONSE' });
  const total = typeof raw.hits.total === 'number' ? raw.hits.total : raw.hits.total?.value ?? null;
  const bucketsOf = key => (raw.aggregations?.[key]?.buckets ?? []).map(bucket => ({
    value: typeof bucket.key === 'number' ? bucket.key : String(bucket.key),
    count: bucket.doc_count ?? 0,
  }));
  const groups = bucketsOf('group');
  const histogram = bucketsOf('timeline');
  const filters = Object.fromEntries(['appCode', 'podName', 'traceId', 'message', 'groupBy'].filter(key => args[key]).map(key => [key, args[key]]));
  const { envCode, indexMode, startTime, endTime } = request;
  return {
    target: { envCode, ...(options.clusterLabels?.[envCode] ? {cluster: options.clusterLabels[envCode]} : {}), indexMode },
    timeRange: { startTime, endTime, timezone: 'Asia/Shanghai' },
    filters, intervalSeconds, total,
    groups: { field: args.groupBy ?? 'appCode', buckets: groups },
    histogram: { field: '@timestamp', buckets: histogram },
    coverage: {
      complete: true,
      note: '服务端 ES 聚合，一次请求返回分组计数与时间直方图，不拉取日志行。仅 EFK 日志环境支持；SLS 环境会返回后端错误。直方图只含非空桶。',
      ...(raw._shards?.failed ? { shardFailures: raw._shards.failed } : {}),
    },
  };
}

export function registerScopedLogTools(server, { z, makeClient, toolResult, errorResult, toolPrefix, label, scope }) {  const target = {
    ...(scope.clusters && Object.keys(scope.clusters).length ? { cluster: z.enum(Object.keys(scope.clusters)).optional() } : {}),
    envCode: z.string().optional(),
  };
  const register = (suffix, description, inputSchema, handler) => server.registerTool(`${toolPrefix}_matrix_${suffix}`, {
    description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async args => {
    try { return toolResult(await handler(await makeClient({}), args), `${label} Matrix 日志查询结果`); }
    catch (error) { return errorResult(error); }
  });
  register('log_stores', `列出${label}可查询的日志库。`, target, async (client, args) => {
    const envCode = resolveLogEnv(args, scope);
    return { envCode, stores: await logApi(client, `indexModeList?envCode=${encodeURIComponent(envCode)}`) };
  });
  register('logs', `查询${label}应用日志，可按 appCode、Pod、traceId 和关键词过滤。`, {
    ...target, indexMode: z.string().min(1).default('error_log'), appCode: z.string().optional(),
    podName: z.string().optional(), traceId: z.string().optional(), message: z.string().optional(),
    startTime: z.union([z.string(), z.number()]).optional(), endTime: z.union([z.string(), z.number()]).optional(),
    lastMinutes: z.number().int().min(1).max(43200).default(5), ...logOutputSchema(z),
  }, (client, args) => queryLogs(client, args, { ...scope, toolPrefix }));
  register('log_stats', `服务端聚合${label}日志：按维度分组计数并输出时间直方图，不返回日志行；适合先看错误分布再决定拉哪些日志。`, {
    ...logStatsSchema(z, target),
  }, (client, args) => queryLogStats(client, args, { ...scope, toolPrefix }));
}
