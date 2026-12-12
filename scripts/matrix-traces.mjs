import { MatrixQueryError } from './matrix-client.mjs';
import { measureQueryStage } from './matrix-query-timing.mjs';

const API_OPERATIONS = new Set(['envs', 'info', 'search', 'analyzeRankList', 'application/list', 'application/endpoint/list']);

export async function traceApi(client, operation, params) {
  if (!API_OPERATIONS.has(operation)) {
    throw new MatrixQueryError('仅支持链路环境、服务、详情、搜索和榜单查询。', { code: 'TRACE_OPERATION_FORBIDDEN' });
  }
  // application/* live beside the tracing/* routes, not under them.
  const base = operation.startsWith('application/') ? '/trafficMap/' : '/trafficMap/tracing/';
  const suffix = params ? '?' + new URLSearchParams(params) : '';
  const response = await measureQueryStage('matrixRequestMs', () =>
    client.request(client.apiPrefix + base + operation + suffix));
  if (!response.ok || response.json?.success !== true) {
    throw new MatrixQueryError(response.json?.errorMsg || response.json?.message || '链路查询失败 (HTTP ' + response.status + ')', { code: 'TRACE_QUERY_FAILED' });
  }
  return response.json.data ?? null;
}

const beijing = ms => new Date(ms + 8 * 3_600_000).toISOString().replace('T', ' ').slice(0, 19);
const DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function traceTimeRange(args = {}, now = Date.now()) {
  const invalid = message => { throw new MatrixQueryError(message, { code: 'INVALID_TRACE_TIME' }); };
  if (args.startTime != null || args.endTime != null) {
    if (args.startTime == null || args.endTime == null) invalid('startTime 和 endTime 必须一起提供。');
    if (!DATETIME.test(String(args.startTime)) || !DATETIME.test(String(args.endTime))) {
      invalid('链路时间需为北京时间 YYYY-MM-DD HH:mm:ss。');
    }
    const start = Date.parse(String(args.startTime).replace(' ', 'T') + '+08:00');
    const end = Date.parse(String(args.endTime).replace(' ', 'T') + '+08:00');
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) invalid('链路时间范围无效：结束时间需晚于开始时间。');
    if (end - start > 24 * 3_600_000) invalid('链路单次查询最多 24 小时，请缩小时间范围。');
    return { start: String(args.startTime), end: String(args.endTime) };
  }
  const minutes = args.lastMinutes ?? 15;
  return { start: beijing(now - minutes * 60_000), end: beijing(now) };
}

function pageInfoTotal(data) {
  const total = data?.pageInfo?.total;
  const parsed = typeof total === 'number' || (typeof total === 'string' && /^\d+$/.test(total)) ? Number(total) : null;
  return parsed != null && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export async function searchTraces(client, args = {}, { envCode, cluster, toolPrefix } = {}) {
  const time = traceTimeRange(args);
  const traceState = args.traceState ?? 'ALL';
  const queryOrder = args.queryOrder ?? 'BY_DURATION';
  const pageIndex = args.pageIndex ?? 1;
  const pageSize = args.pageSize ?? 20;
  const params = { envCode, ...time, traceState, queryOrder, pageIndex, pageSize };
  if (args.appId) params.appID = args.appId;
  if (args.endpointName) params.endpoint = args.endpointName;
  const data = await traceApi(client, 'search', params);
  if (!Array.isArray(data?.dataSource)) throw new MatrixQueryError('链路搜索接口未返回 dataSource 数组。', { code: 'INVALID_TRACE_RESPONSE' });
  const traces = data.dataSource.map(row => ({
    traceId: Array.isArray(row?.traceIds) ? (row.traceIds[0] ?? null) : null,
    startMs: Number(row?.start) || null,
    durationMs: row?.duration ?? null,
    isError: row?.isError === true,
    endpointNames: Array.isArray(row?.endpointNames) ? row.endpointNames : [],
  }));
  const total = pageInfoTotal(data);
  const returned = traces.length;
  const firstTraceId = traces.find(row => row.traceId)?.traceId ?? null;
  const nextActions = [];
  if (toolPrefix && firstTraceId) {
    nextActions.push({ tool: `${toolPrefix}_matrix_trace`, arguments: { envCode, traceId: firstTraceId } });
  }
  return {
    target: { envCode, ...(cluster ? { cluster } : {}) },
    timeRange: { ...time, timezone: 'Asia/Shanghai' },
    filters: { traceState, queryOrder, ...(args.appId ? { appId: args.appId } : {}), ...(args.endpointName ? { endpointName: args.endpointName } : {}) },
    traces, total, returned, pageIndex, pageSize,
    coverage: {
      pagination: 'backend',
      complete: total != null && pageIndex * pageSize >= total,
      hasMore: total != null && pageIndex * pageSize < total,
      ...(total == null ? { reason: 'backend_total_unknown' } : {}),
    },
    ...(nextActions.length ? { nextActions } : {}),
  };
}

export async function traceRankList(client, args = {}, { envCode, cluster, toolPrefix } = {}) {
  const date = args.date ?? beijing(Date.now() - 24 * 3_600_000).slice(0, 10);
  if (!DATE.test(date)) throw new MatrixQueryError('date 需为 YYYY-MM-DD；榜单数据来自每日定时分析任务，通常只到前一天。', { code: 'INVALID_TRACE_TIME' });
  const pageIndex = args.pageIndex ?? 1;
  const pageSize = args.pageSize ?? 20;
  const params = { envCode, time: date, pageIndex, pageSize };
  if (args.serviceCode) params.serviceCode = args.serviceCode;
  if (args.endpoint) params.endpoint = args.endpoint;
  const data = await traceApi(client, 'analyzeRankList', params);
  if (!Array.isArray(data?.dataSource)) throw new MatrixQueryError('链路榜单接口未返回 dataSource 数组。', { code: 'INVALID_TRACE_RESPONSE' });
  const rows = data.dataSource.map(row => ({
    rank: row?.id ?? null,
    serviceCode: row?.serviceCode ?? null,
    endpoint: row?.endpoint ?? null,
    score: row?.score ?? null,
    complexity: row?.complexity ?? null,
    traceId: row?.traceId ?? null,
    percentiles: row?.expand?.percentiles ?? null,
  }));
  const total = pageInfoTotal(data);
  const firstTraceId = rows.find(row => row.traceId)?.traceId ?? null;
  const nextActions = [];
  if (toolPrefix && firstTraceId) {
    nextActions.push({ tool: `${toolPrefix}_matrix_trace`, arguments: { envCode, traceId: firstTraceId } });
  }
  return {
    target: { envCode, ...(cluster ? { cluster } : {}) },
    date,
    filters: { ...(args.serviceCode ? { serviceCode: args.serviceCode } : {}), ...(args.endpoint ? { endpoint: args.endpoint } : {}) },
    rows, total, returned: rows.length, pageIndex, pageSize,
    coverage: {
      pagination: 'backend',
      complete: total != null && pageIndex * pageSize >= total,
      hasMore: total != null && pageIndex * pageSize < total,
      ...(total === 0 ? { reason: 'rank_empty', note: '该环境榜单为空：每日链路分析定时任务可能未启用，或该日没有可分析数据。' } : {}),
    },
    note: '榜单数据由每日定时链路分析任务写入，通常只包含前一天的聚合结果；serviceCode/endpoint 为服务端包含匹配。',
    ...(nextActions.length ? { nextActions } : {}),
  };
}

export async function traceApplications(client, args = {}, { envCode, cluster, toolPrefix } = {}) {
  const time = traceTimeRange({ ...args, lastMinutes: args.lastMinutes ?? 1440 });
  const data = await traceApi(client, 'application/list', { envCode, ...time });
  if (!Array.isArray(data)) throw new MatrixQueryError('链路服务接口未返回数组。', { code: 'INVALID_TRACE_RESPONSE' });
  // The SkyWalking keyword filter returns zero rows for every non-empty
  // keyword (verified live), so filter locally over the full service list.
  const keyword = String(args.keyword ?? '').trim().toLowerCase();
  const apps = data
    .map(row => ({ appId: row?.key ?? null, name: row?.label ?? null, ...(row?.group ? {group: row.group} : {}) }))
    .filter(row => row.appId && row.name)
    .filter(row => !keyword || row.name.toLowerCase().includes(keyword));
  const limit = Math.min(args.limit ?? 50, 200);
  const returned = apps.slice(0, limit);
  return {
    target: { envCode, ...(cluster ? { cluster } : {}) },
    timeRange: { ...time, timezone: 'Asia/Shanghai' },
    ...(keyword ? { filters: { keyword } } : {}),
    applications: returned, total: apps.length, returned: returned.length,
    coverage: {
      complete: apps.length <= limit,
      pagination: 'none',
      note: 'appId 即 trace_search 的 appId。后端 keyword 过滤在 SkyWalking 侧不生效，已本地过滤；时间窗内的活跃服务才会出现。',
      ...(apps.length > limit ? { truncated: true, reason: 'local_filter_truncated' } : {}),
    },
  };
}

export async function traceEndpoints(client, args = {}, { envCode, cluster, toolPrefix } = {}) {
  if (!args.appId) {
    throw new MatrixQueryError('appId 必填：先用 trace_apps 找到应用的 appId。', { code: 'INVALID_ARGUMENT' });
  }
  // The backend forwards a SkyWalking endpoint query; the service-level keyword
  // filter proved unreliable live, so fetch broadly and filter locally.
  const limit = Math.min(args.limit ?? 50, 200);
  const data = await traceApi(client, 'application/endpoint/list', {
    envCode, appID: args.appId, limit: 200,
  });
  if (!Array.isArray(data)) throw new MatrixQueryError('链路端点接口未返回数组。', { code: 'INVALID_TRACE_RESPONSE' });
  const keyword = String(args.keyword ?? '').trim().toLowerCase();
  const endpoints = data
    .map(row => ({ key: row?.key ?? null, name: row?.label ?? null }))
    .filter(row => row.key || row.name)
    .filter(row => !keyword || (row.name ?? '').toLowerCase().includes(keyword));
  const returned = endpoints.slice(0, limit);
  return {
    target: { envCode, ...(cluster ? { cluster } : {}) },
    appId: args.appId,
    ...(keyword ? { filters: { keyword } } : {}),
    endpoints: returned, total: endpoints.length, returned: returned.length,
    coverage: {
      complete: endpoints.length <= limit,
      pagination: 'none',
      note: 'key/name 即 trace_search 的 endpointName 候选；keyword 为本地包含过滤。',
      ...(endpoints.length > limit ? { truncated: true, reason: 'local_filter_truncated' } : {}),
    },
    ...(toolPrefix ? { nextActionsHint: `用 ${toolPrefix}_matrix_trace_search 配合 endpointName 精确过滤` } : {}),
  };
}

const paging = z => ({ pageIndex: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(100).default(20) });

/**
 * Registers `trace_search` and `trace_rank` through a profile's existing
 * `register(suffix, description, schema, handler)` helper. `handler` receives
 * `(client, args)`; the environment comes from `resolveEnv(args)`.
 */
export function registerTraceDiscoveryTools(server, { z, register, resolveEnv, target = {}, clusterLabel, toolPrefix }) {
  register('trace_apps', '列出时间窗内活跃的链路服务，返回 appId（供 trace_search 使用）；支持按名称本地过滤。', {
    ...target,
    keyword: z.string().optional().describe('服务名包含匹配（本地过滤，大小写不敏感）'),
    lastMinutes: z.number().int().min(1).max(43200).default(1440).describe('活跃时间窗，默认 24 小时'),
    startTime: z.string().optional().describe('北京时间 YYYY-MM-DD HH:mm:ss，与 endTime 一起提供'),
    endTime: z.string().optional(),
    limit: z.number().int().min(1).max(200).default(50),
  }, (client, args) => {
    const envCode = resolveEnv(args);
    return traceApplications(client, args, { envCode, cluster: clusterLabel?.(envCode), toolPrefix });
  });
  register('trace_search', '按时间窗、错误状态、应用或端点搜索链路，无需 traceId；默认最慢优先。找到 traceId 后用 trace 查调用树。', {
    ...target,
    startTime: z.string().optional().describe('北京时间 YYYY-MM-DD HH:mm:ss，与 endTime 一起提供'),
    endTime: z.string().optional(),
    lastMinutes: z.number().int().min(1).max(1440).default(15).describe('未提供起止时间时查询最近多少分钟'),
    traceState: z.enum(['ALL', 'SUCCESS', 'ERROR']).default('ALL'),
    queryOrder: z.enum(['BY_DURATION', 'BY_START_TIME']).default('BY_DURATION').describe('BY_DURATION 最慢优先'),
    appId: z.string().optional().describe('SkyWalking 服务 ID，可选'),
    endpointName: z.string().optional().describe('端点名称过滤，可选'),
    ...paging(z),
  }, (client, args) => {
    const envCode = resolveEnv(args);
    return searchTraces(client, args, { envCode, cluster: clusterLabel?.(envCode), toolPrefix });
  });
  register('trace_endpoints', '列出链路应用的端点（接口）清单，appId 必填（来自 trace_apps）；为 trace_search 的 endpointName 提供精确候选。', {
    ...target,
    appId: z.string().min(1).describe('SkyWalking 服务 ID，来自 trace_apps'),
    keyword: z.string().optional().describe('端点名包含匹配（本地过滤，大小写不敏感）'),
    limit: z.number().int().min(1).max(200).default(50),
  }, (client, args) => {
    const envCode = resolveEnv(args);
    return traceEndpoints(client, args, { envCode, cluster: clusterLabel?.(envCode), toolPrefix });
  });
  register('trace_rank', '查询每日预聚合的慢链路 Top 榜（含评分与分位耗时），按日期查询，默认前一天。', {
    ...target,
    date: z.string().optional().describe('YYYY-MM-DD，默认前一天；数据来自每日分析任务'),
    serviceCode: z.string().optional().describe('服务名包含匹配，可选'),
    endpoint: z.string().optional().describe('端点包含匹配，可选'),
    ...paging(z),
  }, (client, args) => {
    const envCode = resolveEnv(args);
    return traceRankList(client, args, { envCode, cluster: clusterLabel?.(envCode), toolPrefix });
  });
}
