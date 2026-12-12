import { MatrixQueryError } from './matrix-client.mjs';
import { buildLogRequest } from './matrix-logs.mjs';

const MONITOR_SCOPES = {
  fygs: { baseUrl: 'http://matrix-fygs.seenew.info:180', clusterName: '富阳骨伤', label: '富阳' },
  yh: { baseUrl: 'http://matrix.hzyhyy.cn', clusterName: '余杭一院', label: '余杭' },
  hbos: { baseUrl: 'http://matrix.cfuture.shop', clusterName: 'Hbos-test', label: 'HBOS 测试' },
  td: { baseUrl: 'http://matrix-tdyy.cfuture.shop', clusterName: '省立同德', label: '同德医院' },
  hnxk: { baseUrl: 'http://matrix-hnxk.cfuture.shop', clusterName: '湖南胸科', label: '湖南胸科' },
};

function monitorScope(client) {
  const scope = Object.values(MONITOR_SCOPES).find(scope => scope.baseUrl === client.baseUrl.replace(/\/$/, ''));
  if (!scope) throw new MatrixQueryError('当前 Matrix 连接未接入医院监控。', { code: 'OUT_OF_SCOPE' });
  return scope;
}
const RESOURCE_PATHS = new Set([
  'cluster', 'centralDashboard', 'resource/clusterTotal', 'resource/node',
  'resource/pod', 'resource/podNamespace', 'resource/clusterAlertInfo',
  'graphTable/list', 'graphTable/category/name/list', 'graphDatasource/list',
  'inspection/list', 'alertCenter/currentAlerts/list', 'alertrecord/list',
  ...['Cpu', 'Mem', 'Disk', 'Load', 'IO', 'File', 'Socket', 'NetWork'].map(name => `resource/node${name}`),
]);

function sanitizeAlertLabels(labels) {
  return Object.fromEntries(Object.entries(labels || {}).filter(([key]) =>
    !/token|password|secret|phone|receiver/i.test(key)));
}

async function requestJson(client, path, body) {
  monitorScope(client);
  const response = await client.request(path, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = response.json;
  if (!response.ok || !data || data.success === false || data.status === 'error') {
    throw new MatrixQueryError(data?.errorMsg || data?.message || data?.error || `监控接口失败 (HTTP ${response.status})`, {
      code: response.status === 403 ? 'MONITOR_PERMISSION_DENIED' : 'MONITOR_QUERY_FAILED',
    });
  }
  return data;
}

export async function monitorApi(client, endpoint, params = {}) {
  if (!RESOURCE_PATHS.has(endpoint)) throw new Error('Unsupported monitor endpoint.');
  const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined));
  const result = await requestJson(client, `/v1/monitorManage/${endpoint}?${query}`);
  if (result.success !== true) throw new Error('Invalid Matrix monitor response.');
  return result.data;
}

export async function resolveMonitorCluster(client, args = {}) {
  const scope = monitorScope(client);
  const clusters = await monitorApi(client, 'cluster');
  const matches = clusters.filter(cluster => cluster.clusterName === scope.clusterName &&
    (args.clusterId === undefined || Number(cluster.id) === args.clusterId));
  if (matches.length !== 1) {
    throw new MatrixQueryError(`请选择${scope.clusterName}监控集群。`, { code: 'OUT_OF_SCOPE' });
  }
  return { clusterId: matches[0].id, clusterName: matches[0].clusterName };
}

function stamp(target) {
  return { target, fetchedAt: new Date().toISOString(), timezone: 'Asia/Shanghai' };
}

export function monitorTimeRange(args = {}) {
  const range = buildLogRequest(args);
  return { start: Number(range.startTime), end: Number(range.endTime) };
}

export async function monitorResources(client, kind, args = {}) {
  const target = await resolveMonitorCluster(client, args);
  const data = await monitorApi(client, `resource/${kind}`, {
    clusterId: target.clusterId, pageIndex: args.pageIndex ?? 1, pageSize: args.pageSize ?? 50,
    keyword: args.keyword, ...(kind === 'pod' ? { namespace: args.namespace } : {}),
  });
  if (!data?.pageInfo || (data.dataSource !== null && !Array.isArray(data.dataSource))) throw new Error('Invalid monitor resource response.');
  const rows = (data.dataSource || []).flatMap(row => Object.entries(row).map(([name, values]) => ({
    ...(kind === 'node' ? { ip: name } : { name }), ...values,
  })));
  return {
    ...stamp(target), rows, pageInfo: data.pageInfo,
    backendReturned: rows.length,
    complete: rows.length === Math.max(0, Math.min(data.pageInfo.pageSize,
      data.pageInfo.total - (data.pageInfo.pageIndex - 1) * data.pageInfo.pageSize)),
    hasMore: data.pageInfo.pageIndex * data.pageInfo.pageSize < data.pageInfo.total,
    units: kind === 'node'
      ? { cpuCoreNum: 'cores', cpuUsageRate: '%', memoryTotal: 'GB', memoryUsageRate: '%', diskTotal: 'GB', diskUsageRate: '%', load: '5m load' }
      : { CpuLimit: 'cores', Cpu: '%', MemLimit: 'MB', Wss: '%', Rss: '%', Disk: 'MB' },
    coverage: '后端分页。complete=false 表示本页明细少于分页声明数量，不能视为全部资源。fetchedAt 为本次读取时间；指标采集时间由后端决定。',
  };
}

function boardSummary(board) {
  return {
    graphUuid: board.graphUuid, name: board.graphName, category: board.graphType,
    datasourceId: board.dsUuid, datasourceName: board.dsName, datasourceType: board.dsType,
    url: board.url,
  };
}

const BOARD_CACHE_TTL_MS = 60_000;
const boardCache = new Map();

async function findBoard(client, target, graphUuid) {
  const key = `${client.baseUrl}|${target.clusterId}`;
  let cached = boardCache.get(key);
  if (!cached || Date.now() >= cached.expiresAt) {
    const data = await monitorApi(client, 'graphTable/list', { clusterCode: target.clusterId, pageIndex: 1, pageSize: -1 });
    if (!Array.isArray(data?.dataSource) || !data.pageInfo) throw new Error('Invalid dashboard list response.');
    cached = { rows: data.dataSource, expiresAt: Date.now() + BOARD_CACHE_TTL_MS };
    boardCache.set(key, cached);
  }
  const match = cached.rows.find(board => board.graphUuid === graphUuid);
  if (!match) throw new MatrixQueryError('该大盘不在所选监控集群中。', { code: 'MONITOR_DASHBOARD_NOT_FOUND' });
  return match;
}

function flattenPanels(panels = []) {
  return panels.flatMap(panel => [panel, ...flattenPanels(panel.panels || [])]);
}

async function loadDashboard(client, target, graphUuid) {
  const board = await findBoard(client, target, graphUuid);
  const result = await requestJson(client, `/grafana/api/dashboards/uid/${encodeURIComponent(graphUuid)}`);
  if (!result.dashboard || !Array.isArray(result.dashboard.panels)) throw new Error('Invalid Grafana dashboard response.');
  return { board, dashboard: result.dashboard };
}

async function listDatasources(client, target) {
  const data = await monitorApi(client, 'graphDatasource/list', { clusterCode: target.clusterId, pageSize: -1 });
  if (!Array.isArray(data?.dataSource)) throw new Error('Invalid monitor datasource response.');
  return data.dataSource.map(source => ({
    id: String(source.uuid), name: source.name, type: source.type,
  }));
}

async function resolveDatasource(client, target, args) {
  const sources = await listDatasources(client, target);
  const matches = sources.filter(source =>
    (args.datasourceId === undefined || source.id === String(args.datasourceId)) &&
    (args.datasourceName === undefined || source.name === args.datasourceName));
  if (matches.length !== 1) {
    throw new MatrixQueryError('数据源需唯一匹配，请先查询 monitor_datasources。', {
      code: 'MONITOR_DATASOURCE_AMBIGUOUS', candidates: sources,
    });
  }
  if (!/^\d+$/.test(matches[0].id)) throw new Error('Unsupported datasource ID.');
  return matches[0];
}

function regexEscape(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function interpolateMonitorQuery(text, variables, type) {
  return text.replace(/\$\{([\w-]+)(?::(\w+))?\}|\[\[([\w-]+)(?::(\w+))?\]\]|\$([\w-]+)/g,
    (token, braced, format, bracketed, bracketFormat, bare) => {
      const name = braced || bracketed || bare;
      const style = format || bracketFormat;
      if (type === 'mysql' && /^__(time|unixEpoch)/.test(name)) return token;
      if (!Object.hasOwn(variables, name) || variables[name] === undefined || variables[name] === null) {
        throw new MatrixQueryError(`请提供大盘变量 ${name}。`, { code: 'MONITOR_VARIABLE_REQUIRED' });
      }
      const value = variables[name];
      const values = Array.isArray(value) ? value : [value];
      if (type === 'mysql') {
        // Dashboard SQL is stored by Matrix. Values cannot introduce SQL syntax.
        if (values.some(item => !/^[\p{L}\p{N}_ .:/@-]*$/u.test(String(item)))) {
          throw new Error(`SQL 大盘变量 ${name} 含不支持的字符。`);
        }
        if (style === 'sqlstring' || style === 'singlequote' || Array.isArray(value)) {
          return values.map(item => `'${item}'`).join(',');
        }
        return String(value);
      }
      if (style === 'raw') return values.join(',');
      if (style === 'csv') return values.join(',');
      if (type === 'elasticsearch' || style === 'lucene') {
        if (value === '*') return '*';
        const quoted = values.map(item => `"${String(item).replace(/[\\"]/g, '\\$&')}"`);
        return quoted.length === 1 ? quoted[0] : `(${quoted.join(' OR ')})`;
      }
      if (style === 'regex' || Array.isArray(value)) return `(${values.map(regexEscape).join('|')})`;
      return String(value).replace(/[\\"']/g, '\\$&');
    });
}

function interpolateTarget(value, variables, type) {
  if (typeof value === 'string') return interpolateMonitorQuery(value, variables, type);
  if (Array.isArray(value)) return value.map(item => interpolateTarget(item, variables, type));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolateTarget(item, variables, type)]));
  }
  return value;
}

export function trimMonitorResults(results, limit) {
  let truncated = false;
  const trimmed = Object.fromEntries(Object.entries(results).map(([refId, result]) => {
    const series = (result.series || []).slice(0, limit).map(series => {
      truncated ||= (series.points?.length || 0) > limit;
      return { ...series, points: series.points?.slice(0, limit) };
    });
    const tables = (result.tables || []).slice(0, limit).map(table => {
      truncated ||= (table.rows?.length || 0) > limit;
      return { ...table, rows: table.rows?.slice(0, limit) };
    });
    truncated ||= (result.series?.length || 0) > limit || (result.tables?.length || 0) > limit;
    return [refId, { ...result, series, tables }];
  }));
  return { results: trimmed, truncated };
}

export async function queryMonitorPanel(client, args, validateSql) {
  const target = await resolveMonitorCluster(client, args);
  const [{ board, dashboard }, sources] = await Promise.all([
    loadDashboard(client, target, args.graphUuid),
    listDatasources(client, target),
  ]);
  const panel = flattenPanels(dashboard.panels).find(panel => panel.id === args.panelId);
  if (!panel) throw new Error('大盘中没有该 panelId。');
  const time = monitorTimeRange(args);
  const intervalMs = Math.max(1000, Math.ceil((time.end - time.start) / (args.maxDataPoints ?? 300)) * 1000);
  const defaults = Object.fromEntries((dashboard.templating?.list || [])
    .filter(variable => variable.current?.value !== undefined && variable.current.value !== '$__all')
    .map(variable => [variable.name, variable.current.value]));
  const variables = {
    ...defaults, ...args.variables,
    __interval: `${intervalMs / 1000}s`, __interval_ms: intervalMs,
    __rate_interval: `${Math.max(intervalMs / 1000 + 60, 240)}s`,
    __range: `${time.end - time.start}s`, __range_s: time.end - time.start,
    __range_ms: (time.end - time.start) * 1000, __from: time.start * 1000, __to: time.end * 1000,
  };
  const queries = (panel.targets || []).filter(query => !query.hide && (!args.refId || query.refId === args.refId)).map(query => {
    const reference = query.datasource || panel.datasource || board.dsName;
    const referenceName = typeof reference === 'object' ? reference.uid : reference;
    const source = sources.find(source => source.id === referenceName || source.name === referenceName ||
      ((referenceName?.startsWith('$') || !referenceName) && source.id === String(board.dsUuid)));
    if (!source || !['prometheus', 'elasticsearch', 'mysql'].includes(source.type)) {
      throw new Error(`面板数据源未唯一解析：${referenceName}。`);
    }
    const model = interpolateTarget(query, variables, source.type);
    if (source.type === 'mysql') {
      if (!model.rawSql || /\/\*!/.test(model.rawSql)) throw new Error('不支持该 SQL 面板。');
      // Check SQL syntax outside quoted literals so audit queries can count INSERT/UPDATE text.
      const syntax = model.rawSql.replace(/'(?:''|\\.|[^'\\])*'|"(?:""|\\.|[^"\\])*"/g, "''");
      validateSql(syntax.replace(/\btruncate\s*\(/gi, 'round('));
      if (!/^\s*select\b/i.test(syntax)) throw new Error('SQL 面板仅允许 SELECT。');
    }
    return { ...model, datasourceId: Number(source.id), intervalMs, maxDataPoints: args.maxDataPoints ?? 300 };
  });
  if (!queries.length) throw new Error('没有可查询的面板目标。请选择包含 targets 的面板。');
  const response = await requestJson(client, '/grafana/api/tsdb/query', {
    from: String(time.start * 1000), to: String(time.end * 1000), queries,
  });
  if (!response.results) throw new Error('Grafana 未返回面板查询结果。');
  const errors = Object.fromEntries(Object.entries(response.results).filter(([, result]) => result.error));
  const limited = trimMonitorResults(response.results, args.limit ?? 300);
  if (JSON.stringify(limited).length > 256000) throw new Error('面板结果过大，请缩短时间范围或降低 limit。');
  return {
    ...stamp(target), dashboard: boardSummary(board), panel: {
      id: panel.id, title: panel.title, unit: panel.fieldConfig?.defaults?.unit,
      yaxes: panel.yaxes, transformations: panel.transformations || [],
    }, timeRange: time, intervalMs, ...limited, errors,
    complete: !limited.truncated && Object.keys(errors).length === 0,
    coverage: 'Grafana 原始查询结果。series.points 为 [值, Unix毫秒]，面板 transformations 未在本地执行。',
  };
}

export async function queryMonitorMetrics(client, args) {
  const target = await resolveMonitorCluster(client, args);
  const source = await resolveDatasource(client, target, args);
  if (source.type !== 'prometheus') throw new Error('metrics 工具需选择 Prometheus 数据源；其他类型请用 panel_query。');
  const time = monitorTimeRange(args);
  const step = Math.max(args.stepSeconds ?? 60, Math.ceil((time.end - time.start) / 1000));
  const params = args.mode === 'instant'
    ? { query: args.query, time: time.end }
    : { query: args.query, start: time.start, end: time.end, step };
  const response = await requestJson(client, `/grafana/api/datasources/proxy/${source.id}/api/v1/${args.mode === 'instant' ? 'query' : 'query_range'}?${new URLSearchParams(params)}`);
  if (response.status !== 'success' || !Array.isArray(response.data?.result)) throw new Error('Invalid Prometheus response.');
  const limit = args.limit ?? 100;
  const isSeries = ['matrix', 'vector'].includes(response.data.resultType);
  const backendReturned = isSeries ? response.data.result.length : 1;
  return {
    ...stamp(target), datasource: source, timeRange: time, stepSeconds: step,
    resultType: response.data.resultType, result: isSeries ? response.data.result.slice(0, limit) : response.data.result,
    returned: Math.min(backendReturned, limit), backendReturned,
    truncated: backendReturned > limit, warnings: response.warnings || [],
    coverage: 'Prometheus 原始值和标签；时间戳为 Unix 秒，指标单位按表达式确定。每条序列最多约 1001 个时间点。',
  };
}

export function registerMonitorTools(server, { z, makeClient, toolResult, errorResult, validateSql, toolPrefix = 'fygs' }) {
  const scope = MONITOR_SCOPES[toolPrefix];
  if (!scope) throw new Error('Unsupported monitoring tool prefix.');
  const register = (suffix, description, inputSchema, handler) => server.registerTool(`${toolPrefix}_matrix_monitor_${suffix}`, {
    description: description.replaceAll('富阳骨伤', scope.clusterName).replaceAll('富阳', scope.label), inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async args => {
    try {
      const client = await makeClient({});
      if (monitorScope(client) !== scope) throw new MatrixQueryError('监控连接与医院不一致。', { code: 'OUT_OF_SCOPE' });
      return toolResult(await handler(client, args), `${scope.label} Matrix 监控查询结果`);
    }
    catch (error) { return errorResult(error); }
  });
  const cluster = { clusterId: z.number().int().positive().optional().describe('监控集群 ID，来自 monitor_clusters；与 SQL/MQ 实例 ID 独立') };
  const page = { pageIndex: z.number().int().min(1).default(1), pageSize: z.number().int().min(1).max(100).default(50) };
  const time = {
    startTime: z.union([z.string(), z.number()]).optional().describe('与 endTime 一起提供；Unix秒/毫秒、ISO 或北京时间 YYYY-MM-DD HH:mm:ss'),
    endTime: z.union([z.string(), z.number()]).optional(),
    lastMinutes: z.number().int().min(1).max(43200).default(60),
  };
  register('clusters', '列出富阳骨伤监控集群，监控集群范围包括多个 Namespace。', {}, async client => {
    const target = await resolveMonitorCluster(client);
    return { ...stamp(target), clusters: [target] };
  });
  register('overview', '查询富阳监控大盘的 CPU、内存、磁盘总量及使用率，节点、Pod、Deployment 和告警数量。', cluster, async (client, args) => {
    const target = await resolveMonitorCluster(client, args);
    return { ...stamp(target), overview: await monitorApi(client, 'resource/clusterTotal', { clusterId: target.clusterId }),
      units: { clusterSumCpu: 'cores', clusterSumMemory: 'GB', clusterSumDisk: 'GB', clusterAvgCpu: '%', clusterAvgMemory: '%', clusterAvgDisk: '%' } };
  });
  register('nodes', '分页查询富阳节点 CPU、内存、磁盘和 5m 负载。keyword 筛选主机名或 IP。', { ...cluster, ...page, keyword: z.string().optional() },
    (client, args) => monitorResources(client, 'node', args));
  register('pods', '分页查询富阳 Pod 的 CPU、WSS/RSS、重启次数和所在节点，支持 namespace/keyword 筛选。', {
    ...cluster, ...page, keyword: z.string().optional(), namespace: z.string().optional(),
  }, (client, args) => monitorResources(client, 'pod', args));
  register('namespaces', '列出富阳监控大盘的 Pod Namespace。', cluster, async (client, args) => {
    const target = await resolveMonitorCluster(client, args);
    return { ...stamp(target), namespaces: await monitorApi(client, 'resource/podNamespace', { clusterId: target.clusterId }) };
  });
  register('slow_sql_reports', '查询每日巡检报告清单：昨日慢 SQL 总数、告警总数和报告 xlsx 下载链接。慢 SQL 明细在报告文件内。', {
    ...cluster,
    startTime: z.string().optional().describe('开始日期 YYYY-MM-DD，默认 7 天前（北京时间）'),
    endTime: z.string().optional().describe('结束日期 YYYY-MM-DD，默认今天'),
  }, async (client, args) => {
    const target = await resolveMonitorCluster(client, args);
    const beijingDate = ms => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
    const end = args.endTime ?? beijingDate(Date.now());
    const start = args.startTime ?? beijingDate(Date.now() - 6 * 86_400_000);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || end < start) {
      throw new MatrixQueryError('日期需为 YYYY-MM-DD 且结束不早于开始。', { code: 'INVALID_ARGUMENT' });
    }
    const data = await monitorApi(client, 'inspection/list', { clusterId: target.clusterId, startTime: start, endTime: end });
    const reports = (Array.isArray(data) ? data : []).map(row => ({
      id: row?.id ?? null,
      generatedAt: row?.gmtCreate ?? null,
      slowSqlTotal: row?.yesterdaySlowSqlTotal ?? null,
      alertTotal: row?.yesterdayalertTotal ?? null,
      brief: row?.brief === 1,
      downloadUrl: row?.downloadUrl ?? null,
      remark: row?.remark || undefined,
    }));
    return {
      ...stamp(target), range: { start, end }, reports, returned: reports.length,
      note: '报告由后端每日定时巡检任务生成；slowSqlTotal/alertTotal 是生成时统计的"昨日"数量，慢 SQL 明细（SQL 文本、执行次数、耗时）在 downloadUrl 的 xlsx 内。',
    };
  });
  register('node_history', '查询富阳监控大盘节点详情的 CPU、内存、磁盘、负载、IO、文件、Socket 或网络历史指标。', {
    ...cluster, ...time, nodeIP: z.string().min(1),
    metric: z.enum(['Cpu', 'Mem', 'Disk', 'Load', 'IO', 'File', 'Socket', 'NetWork']),
    limit: z.number().int().min(1).max(1000).default(300),
  }, async (client, args) => {
    const target = await resolveMonitorCluster(client, args);
    const timeRange = monitorTimeRange(args);
    const data = await monitorApi(client, `resource/node${args.metric}`, {
      clusterId: target.clusterId, nodeIP: args.nodeIP, startTime: timeRange.start, endTime: timeRange.end,
    });
    let truncated = false;
    const missingSeries = [];
    const series = Object.fromEntries(Object.entries(data).map(([key, points]) => {
      if (points === null) {
        missingSeries.push(key);
        return [key, null];
      }
      if (!Array.isArray(points)) throw new Error('Invalid node history response.');
      truncated ||= points.length > args.limit;
      return [key, points.slice(0, args.limit)];
    }));
    return { ...stamp(target), nodeIP: args.nodeIP, metric: args.metric, timeRange, series, truncated, missingSeries,
      complete: !truncated && missingSeries.length === 0,
      coverage: '节点历史原始数据，时间点为 [Unix秒, 值]。单位按指标名称及 Matrix 页面口径确定。' };
  });
  register('alerts', '读取富阳监控大盘中的集群告警信息。', cluster, async (client, args) => {
    const target = await resolveMonitorCluster(client, args);
    const data = await monitorApi(client, 'resource/clusterAlertInfo', { clusterId: target.clusterId });
    const alerts = data.flatMap(row => Object.entries(row).map(([name, alert]) => ({
      name, activeAt: alert.activeAt, description: alert.description,
      labels: sanitizeAlertLabels(alert.labels),
    })));
    return { ...stamp(target), alerts };
  });
  register('current_alerts', '查询当前未恢复的实时告警（告警中心 currentAlerts），巡检和事件开局的平台侧视角。', cluster, async (client, args) => {
    const target = await resolveMonitorCluster(client, args);
    const data = await monitorApi(client, 'alertCenter/currentAlerts/list', { clusterId: target.clusterId });
    const rows = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];
    const alerts = rows.map(row => ({
      alertname: row?.alertname ?? null,
      description: row?.description ?? null,
      alertTime: row?.alertTime ?? row?.activeAt ?? row?.startsAt ?? null,
      state: row?.state ?? null,
      labels: sanitizeAlertLabels(row?.labels),
    }));
    return { ...stamp(target), alerts, returned: alerts.length,
      note: '仅当前未恢复告警的实时快照；空结果不代表该时段没有历史告警，历史请用 alert_records。' };
  });
  register('alert_records', '分页查询告警历史记录，可按应用、级别、状态等过滤；记录含 traceId 时可直接接链路和日志查询。大表环境（如 hbos-test）首查可能需要 20 秒以上，属正常，不要按超时重试。', {
    appCode: z.string().optional().describe('应用编码'),
    envCode: z.string().optional().describe('环境编码（如 yhyy）'),
    clusterName: z.string().optional().describe('k8s 集群名'),
    alertName: z.string().optional(),
    level: z.string().optional().describe('告警级别，如 warning/critical'),
    status: z.string().optional().describe('告警状态，如 firing/resolved'),
    alertType: z.string().optional(),
    ...page,
  }, async (client, args) => {
    const pageIndex = args.pageIndex ?? 1;
    const pageSize = args.pageSize ?? 50;
    const data = await monitorApi(client, 'alertrecord/list', {
      pageIndex, pageSize,
      appCode: args.appCode, envCode: args.envCode, clusterName: args.clusterName,
      alertName: args.alertName, level: args.level, status: args.status, alertType: args.alertType,
    });
    if (!data?.pageInfo || (data.dataSource !== null && !Array.isArray(data.dataSource))) {
      throw new Error('Invalid alert record response.');
    }
    const records = (data.dataSource || []).map(row => ({
      id: row?.id ?? null, alertName: row?.alertName ?? null, appCode: row?.appCode ?? null,
      envCode: row?.envCode ?? null, clusterName: row?.clusterName ?? null,
      level: row?.level ?? null, status: row?.status ?? null, alertType: row?.alertType ?? null,
      startTime: row?.startTime || null, endTime: row?.endTime || null,
      instance: row?.instance ?? null,
      message: typeof row?.message === 'string' ? row.message.slice(0, 500) : row?.message ?? null,
      traceId: row?.traceId || null,
    }));
    const total = typeof data.pageInfo.total === 'number' ? data.pageInfo.total : Number(data.pageInfo.total) || null;
    const firstTrace = records.find(row => row.traceId);
    const nextActions = firstTrace && toolPrefix
      ? [{ tool: `${toolPrefix}_matrix_trace`, arguments: { traceId: firstTrace.traceId, ...(firstTrace.envCode ? { envCode: firstTrace.envCode } : {}) } }]
      : [];
    return {
      records, total, returned: records.length, pageIndex, pageSize,
      hasMore: total != null && pageIndex * pageSize < total,
      coverage: { pagination: 'backend', complete: total != null && pageIndex * pageSize >= total },
      note: 'message 截断到 500 字符；traceId 非空时可直接用 trace 工具查调用树、用 logs 工具按 traceId 关键字查日志。',
      ...(nextActions.length ? { nextActions } : {}),
    };
  });
  register('dashboards', '分页发现基础监控大盘，返回 graphUuid、分类、数据源和链接。', {
    ...cluster, ...page, keyword: z.string().optional(), category: z.string().optional(),
  }, async (client, args) => {
    const target = await resolveMonitorCluster(client, args);
    const data = await monitorApi(client, 'graphTable/list', { clusterCode: target.clusterId, pageIndex: args.pageIndex,
      pageSize: args.pageSize, keyword: args.keyword, graphType: args.category });
    return { ...stamp(target), dashboards: data.dataSource.map(boardSummary), pageInfo: data.pageInfo,
      hasMore: data.pageInfo.pageIndex * data.pageInfo.pageSize < data.pageInfo.total };
  });
  register('dashboard', '读取基础监控大盘的面板 ID、指标表达式、单位、变量和图表转换定义。', {
    ...cluster, graphUuid: z.string().min(1),
  }, async (client, args) => {
    const target = await resolveMonitorCluster(client, args);
    const { board, dashboard } = await loadDashboard(client, target, args.graphUuid);
    return { ...stamp(target), dashboard: boardSummary(board), variables: dashboard.templating?.list || [],
      panels: flattenPanels(dashboard.panels).map(panel => ({ id: panel.id, title: panel.title, type: panel.type,
        datasource: panel.datasource, targets: panel.targets || [], fieldConfig: panel.fieldConfig,
        yaxes: panel.yaxes, transformations: panel.transformations || [] })) };
  });
  register('datasources', '列出富阳基础监控数据源的 ID、名称和类型。', cluster, async (client, args) => {
    const target = await resolveMonitorCluster(client, args);
    return { ...stamp(target), datasources: await listDatasources(client, target) };
  });
  register('metrics', '通过富阳 Grafana 查询 Prometheus 当前值或历史趋势。query 使用 PromQL，变量须替换为实际值。', {
    ...cluster, ...time, datasourceId: z.string().optional(), datasourceName: z.string().optional(),
    query: z.string().min(1).max(16000), mode: z.enum(['instant', 'range']).default('range'),
    stepSeconds: z.number().int().min(1).max(86400).default(60), limit: z.number().int().min(1).max(100).default(100),
  }, queryMonitorMetrics);
  register('label_values', '查询 Prometheus 标签值，用于发现大盘的主机、实例、job 等变量选项。selector 使用具体指标选择器。', {
    ...cluster, ...time, datasourceId: z.string().optional(), datasourceName: z.string().optional(),
    label: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/), selector: z.string().optional(),
    limit: z.number().int().min(1).max(1000).default(100),
  }, async (client, args) => {
    const target = await resolveMonitorCluster(client, args);
    const source = await resolveDatasource(client, target, args);
    if (source.type !== 'prometheus') throw new Error('标签值查询需选择 Prometheus 数据源。');
    const timeRange = monitorTimeRange(args);
    const query = new URLSearchParams({ start: timeRange.start, end: timeRange.end });
    if (args.selector) query.set('match[]', args.selector);
    const response = await requestJson(client, `/grafana/api/datasources/proxy/${source.id}/api/v1/label/${encodeURIComponent(args.label)}/values?${query}`);
    if (response.status !== 'success' || !Array.isArray(response.data)) throw new Error('Invalid Prometheus label response.');
    return { ...stamp(target), datasource: source, timeRange, values: response.data.slice(0, args.limit),
      backendReturned: response.data.length, truncated: response.data.length > args.limit };
  });
  register('panel_query', '按已保存的面板目标查询 Prometheus、Elasticsearch 或 MySQL 监控数据。先用 dashboard 查看变量与 panelId。', {
    ...cluster, ...time, graphUuid: z.string().min(1), panelId: z.number().int(), refId: z.string().optional(),
    variables: z.record(z.string(), z.union([z.string(), z.number(), z.array(z.string())])).optional(),
    maxDataPoints: z.number().int().min(1).max(1000).default(300), limit: z.number().int().min(1).max(1000).default(300),
  }, (client, args) => queryMonitorPanel(client, args, validateSql));
}

export const registerFygsMonitorTools = registerMonitorTools;
