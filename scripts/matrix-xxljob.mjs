import { MatrixQueryError } from './matrix-client.mjs';
import { measureQueryStage } from './matrix-query-timing.mjs';

// Verified read-only XXL-Job console endpoints proxied by Matrix. Everything
// else on this controller is a write (trigger/start/stop/add/remove/update).
const READ_PATHS = new Set(['instance/list', 'jobInfo/pageList', 'jobLog/pageList', 'jobLog/logDetail']);

function fail(code, message) {
  throw new MatrixQueryError(message, { code });
}

export async function xxlApi(client, path, body, instanceCode) {
  if (!READ_PATHS.has(path)) fail('XXLJOB_OPERATION_FORBIDDEN', '仅支持 XXL-Job 只读查询接口。');
  const suffix = instanceCode ? `?instanceCode=${encodeURIComponent(instanceCode)}` : '';
  const response = await measureQueryStage('matrixRequestMs', () => client.request(
    `${client.apiPrefix}/middlewareManage/xxlJob/${path}${suffix}`,
    body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
  if (!response.ok || response.json?.success !== true) {
    fail('XXLJOB_QUERY_FAILED', response.json?.errorMsg || response.json?.message || `XXL-Job 接口失败 (HTTP ${response.status})`);
  }
  return response.json.data ?? null;
}

export async function xxlInstances(client) {
  const data = await xxlApi(client, 'instance/list');
  if (!Array.isArray(data)) fail('INVALID_XXLJOB_RESPONSE', 'XXL-Job 实例接口未返回数组。');
  return data.map(row => ({ instanceCode: row?.instanceCode ?? null, instanceName: row?.instanceName ?? null }))
    .filter(row => row.instanceCode);
}

export async function runXxlJobOperation(client, operation, args = {}) {
  const instanceCode = String(args.instanceCode ?? '').trim();
  if (!instanceCode) fail('INVALID_ARGUMENT', '缺少 instanceCode；先调用 xxljob_instances 获取。');
  const length = Math.min(args.length ?? 20, 100);
  const start = args.start ?? 0;
  if (operation === 'jobs') {
    const data = await xxlApi(client, 'jobInfo/pageList', {
      jobGroup: args.jobGroup ?? 0, triggerStatus: args.triggerStatus ?? -1,
      jobDesc: args.jobDesc ?? '', executorHandler: args.executorHandler ?? '', author: args.author ?? '',
      start, length,
    }, instanceCode);
    return normalizePage(data, length, row => ({
      id: row?.id ?? null,
      jobGroup: row?.jobGroup ?? null,
      jobDesc: row?.jobDesc ?? null,
      executorHandler: row?.executorHandler ?? null,
      scheduleType: row?.scheduleType ?? null,
      scheduleConf: row?.scheduleConf ?? null,
      triggerStatus: row?.triggerStatus ?? null,
      author: row?.author ?? null,
      addTime: row?.addTime ?? null,
    }), { instanceCode, start, filters: {
      ...(args.jobGroup ? {jobGroup: args.jobGroup} : {}),
      ...(args.triggerStatus !== undefined && args.triggerStatus !== -1 ? {triggerStatus: args.triggerStatus} : {}),
      ...(args.executorHandler ? {executorHandler: args.executorHandler} : {}),
      ...(args.jobDesc ? {jobDesc: args.jobDesc} : {}),
    } });
  }
  if (operation === 'job_logs') {
    const logStatus = args.logStatus ?? 0;
    if (![0, 1, 2, 3].includes(logStatus)) fail('INVALID_ARGUMENT', 'logStatus 仅支持 0=全部、1=成功、2=失败、3=运行中。');
    const filterTime = args.filterTime ?? '';
    if (filterTime && !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} - \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(filterTime)) {
      fail('INVALID_ARGUMENT', 'filterTime 需为 "YYYY-MM-DD HH:mm:ss - YYYY-MM-DD HH:mm:ss"（北京时间）。');
    }
    const data = await xxlApi(client, 'jobLog/pageList', {
      jobGroup: args.jobGroup ?? 0, jobId: args.jobId ?? 0, logStatus, filterTime, start, length,
    }, instanceCode);
    return normalizePage(data, length, row => ({
      logId: row?.id ?? null,
      jobId: row?.jobId ?? null,
      jobGroup: row?.jobGroup ?? null,
      executorHandler: row?.executorHandler ?? null,
      triggerTime: row?.triggerTime ?? null,
      triggerCode: row?.triggerCode ?? null,
      handleTime: row?.handleTime ?? null,
      handleCode: row?.handleCode ?? null,
      handleMsg: row?.handleMsg || undefined,
      executorAddress: row?.executorAddress ?? null,
      triggerMsg: typeof row?.triggerMsg === 'string' ? row.triggerMsg.replace(/<br\s*\/?>/gi, '\n').replace(/<span\b[^>]*>/gi, '').replace(/<\/span>/gi, '').trim() : row?.triggerMsg ?? null,
    }), { instanceCode, start, filters: {
      ...(args.jobId ? {jobId: args.jobId} : {}),
      ...(logStatus ? {logStatus} : {}),
      ...(filterTime ? {filterTime} : {}),
    } });
  }
  if (operation === 'log_detail') {
    for (const key of ['logId', 'executorAddress', 'triggerTime']) {
      if (!args[key]) fail('INVALID_ARGUMENT', `log_detail 需要提供 ${key}（来自 xxljob_job_logs 的行）。`);
    }
    // The xxl-job admin's logDetailCat expects triggerTime as epoch
    // milliseconds (verified live); log rows carry UTC ISO strings.
    const parsed = Date.parse(String(args.triggerTime).includes('T') || /^\d{4}-\d{2}-\d{2}T/.test(args.triggerTime)
      ? args.triggerTime : String(args.triggerTime).replace(' ', 'T') + '+08:00');
    const triggerTime = Number.isFinite(parsed) ? String(parsed) : String(args.triggerTime);
    const data = await xxlApi(client, 'jobLog/logDetail', {
      logId: args.logId, executorAddress: args.executorAddress, triggerTime,
      fromLineNum: args.fromLineNum ?? 0,
    }, instanceCode);
    return {
      target: { instanceCode }, logId: args.logId,
      ...(data ?? {}),
      coverage: '执行器滚动日志，fromLineNum 之后的内容；logId/executorAddress/triggerTime 来自 xxljob_job_logs 的同一行。',
    };
  }
  if (operation === 'failed_summary') {
    const pages = Math.min(args.pages ?? 3, 10);
    const length = Math.min(args.length ?? 50, 100);
    let filterTime = '';
    if (args.lastMinutes != null) {
      if (!Number.isInteger(args.lastMinutes) || args.lastMinutes < 1 || args.lastMinutes > 14400) {
        fail('INVALID_ARGUMENT', 'lastMinutes 需为 1-14400 的整数。');
      }
      const fmt = ms => new Date(ms + 8 * 3_600_000).toISOString().replace('T', ' ').slice(0, 19);
      const now = Date.now();
      filterTime = `${fmt(now - args.lastMinutes * 60_000)} - ${fmt(now)}`;
    }
    const rows = [];
    let total = null;
    let hasMore = false;
    for (let page = 0; page < pages; page++) {
      const data = await xxlApi(client, 'jobLog/pageList', {
        jobGroup: 0, jobId: 0, logStatus: 2, filterTime, start: page * length, length,
      }, instanceCode);
      if (!Array.isArray(data?.dataSource)) fail('INVALID_XXLJOB_RESPONSE', 'XXL-Job 接口未返回 dataSource 数组。');
      rows.push(...data.dataSource);
      const totalRaw = data.pageInfo?.total;
      total = typeof totalRaw === 'number' || (typeof totalRaw === 'string' && /^\d+$/.test(totalRaw)) ? Number(totalRaw) : total;
      if (!data.dataSource.length || (total != null && (page + 1) * length >= total)) { hasMore = false; break; }
      hasMore = true;
    }
    const tasks = new Map();
    for (const row of rows) {
      const handler = row?.executorHandler || '(unknown)';
      const entry = tasks.get(handler) ?? { executorHandler: handler, jobIds: new Set(), count: 0, last: null };
      entry.count += 1;
      if (row?.jobId) entry.jobIds.add(row.jobId);
      const failed = row?.triggerCode !== 200 || row?.handleCode !== 200;
      const message = failed
        ? (row?.triggerCode !== 200 ? row?.triggerMsg : row?.handleMsg) ?? ''
        : '';
      const cleaned = typeof message === 'string' ? message.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim() : '';
      const candidate = {
        triggerTime: row?.triggerTime ?? null,
        code: row?.triggerCode !== 200 ? `trigger_${row?.triggerCode}` : `handle_${row?.handleCode}`,
        message: cleaned.slice(0, 300) || undefined,
        logId: row?.id ?? null,
        executorAddress: row?.executorAddress ?? null,
      };
      if (!entry.last || String(row?.triggerTime ?? '') > String(entry.last.triggerTime)) entry.last = candidate;
      tasks.set(handler, entry);
    }
    const list = [...tasks.values()]
      .map(({jobIds, last, ...rest}) => ({ ...rest, jobIds: [...jobIds].slice(0, 5), ...last }))
      .sort((a, b) => String(b.last?.triggerTime ?? b.triggerTime ?? '').localeCompare(String(a.last?.triggerTime ?? a.triggerTime ?? '')));
    return {
      target: { instanceCode },
      ...(filterTime ? {windowMinutes: args.lastMinutes} : {}),
      scanned: rows.length, tasks: list, returned: list.length,
      total,
      coverage: {
        complete: total != null && rows.length >= total,
        scannedPages: Math.min(pages, Math.ceil(rows.length / length) || 1),
        hasMore,
        note: '按 executorHandler 聚合最近的失败调度日志；complete=false 表示失败记录多于本次扫描页数，可加大 pages。last 的 message 是该任务最近一次失败摘要，logId/executorAddress 供 log_detail 深挖。',
      },
    };
  }
  fail('INVALID_XXLJOB_OPERATION', '未知 XXL-Job 操作。');
}

function normalizePage(data, length, mapRows, extra) {
  if (!data || !Array.isArray(data.dataSource)) fail('INVALID_XXLJOB_RESPONSE', 'XXL-Job 接口未返回 dataSource 数组。');
  const totalRaw = data.pageInfo?.total ?? data.recordsTotal ?? data.recordsFiltered ?? null;
  const total = typeof totalRaw === 'number' || (typeof totalRaw === 'string' && /^\d+$/.test(totalRaw)) ? Number(totalRaw) : null;
  const rows = data.dataSource.map(mapRows);
  return {
    ...extra, rows, returned: rows.length, start: extra.start ?? 0, length,
    total,
    coverage: {
      pagination: 'backend',
      complete: total != null && (extra.start ?? 0) + rows.length >= total,
      hasMore: total != null && (extra.start ?? 0) + rows.length < total,
      ...(total == null ? { reason: 'backend_total_unknown' } : {}),
    },
  };
}

export function registerXxlJobTools(server, { z, makeClient, toolResult, errorResult, toolPrefix = 'yh', label = 'Matrix' }) {
  const register = (suffix, description, inputSchema, handler) => server.registerTool(`${toolPrefix}_matrix_xxljob_${suffix}`, {
    description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async args => {
    try { return toolResult(await handler(await makeClient({}), args), `${label} XXL-Job 查询结果`); }
    catch (error) { return errorResult(error); }
  });
  const instanceCode = z.string().min(1).describe('XXL-Job 实例代码，来自 xxljob_instances；不是 MQ/SQL 实例 ID');
  const paging = { start: z.number().int().min(0).default(0), length: z.number().int().min(1).max(100).default(20) };
  register('instances', `列出 ${label} 可查询的 XXL-Job 实例（instanceCode）。`, {}, async client => ({ instances: await xxlInstances(client) }));
  register('jobs', `分页查询 ${label} 的定时任务定义，可按执行器、描述、状态筛选。`, {
    instanceCode, ...paging,
    jobGroup: z.number().int().optional().describe('执行器分组 ID，可选'),
    triggerStatus: z.union([z.literal(-1), z.literal(0), z.literal(1)]).default(-1).describe('-1=全部，0=停止，1=运行中'),
    jobDesc: z.string().optional().describe('任务描述模糊匹配'),
    executorHandler: z.string().optional().describe('执行器方法名模糊匹配'),
    author: z.string().optional(),
  }, (client, args) => runXxlJobOperation(client, 'jobs', args));
  register('job_logs', `分页查询 ${label} 的调度日志，可按任务、状态、时间段筛选；排查失败任务从这里开始。`, {
    instanceCode, ...paging,
    jobId: z.number().int().optional().describe('任务 ID，来自 xxljob_jobs'),
    logStatus: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).default(0).describe('0=全部，1=成功，2=失败，3=运行中'),
    filterTime: z.string().optional().describe('"YYYY-MM-DD HH:mm:ss - YYYY-MM-DD HH:mm:ss"，北京时间，可选'),
  }, (client, args) => runXxlJobOperation(client, 'job_logs', args));
  register('log_detail', `读取 ${label} 单次调度的执行器滚动日志（失败任务的报错堆栈在这里）。`, {
    instanceCode,
    logId: z.number().int().describe('调度日志 ID，来自 xxljob_job_logs'),
    executorAddress: z.string().min(1).describe('执行器地址，来自 xxljob_job_logs 同一行'),
    triggerTime: z.string().min(1).describe('触发时间，来自 xxljob_job_logs 同一行'),
    fromLineNum: z.number().int().min(0).default(0),
  }, (client, args) => runXxlJobOperation(client, 'log_detail', args));
  register('failed_summary', `聚合 ${label} 最近的失败调度：按执行器汇总失败次数、最近失败时间和错误摘要，值班巡检"现在有哪些任务在挂"用这一个工具。`, {
    instanceCode,
    lastMinutes: z.number().int().min(1).max(14400).optional().describe('只统计最近多少分钟的失败，默认全部最新记录'),
    pages: z.number().int().min(1).max(10).default(3).describe('扫描的分页数，每页 length 条'),
    length: z.number().int().min(1).max(100).default(50),
  }, (client, args) => runXxlJobOperation(client, 'failed_summary', args));
}
