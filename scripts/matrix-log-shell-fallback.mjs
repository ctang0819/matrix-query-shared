import { monitorResources } from './matrix-monitor.mjs';
import { runPodShellCommand } from './matrix-arthas.mjs';

async function listPodsByApp(client, { appCode }) {
  const podRows = [];
  let pageIndex = 1;
  let podsResult;
  do {
    podsResult = await monitorResources(client, 'pod', { keyword: appCode, pageIndex, pageSize: 100 });
    podRows.push(...(podsResult.rows || []));
    pageIndex++;
  } while (podsResult.hasMore === true);
  return podRows.map(row => row.name);
}

const quoteShell = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

// 当日志索引查不到结果时，退回到进入 Pod 用 shell 实时检索文件日志。
// clusterLabels 把日志 envCode 映射回 A/B 集群标签，供 Pod 终端路由使用。
export function createShellLogFallback({
  clusterLabels,
  listPods = listPodsByApp,
  runShell = runPodShellCommand,
}) {
  return async function shellLogFallback({ client, args, request }) {
    if (!args.appCode) return null;
    const cluster = clusterLabels[request.envCode] ?? 'A';
    let podNames;
    try {
      podNames = await listPods(client, { appCode: args.appCode });
    } catch {
      // 兜底尽力而为：列 Pod 失败（权限、monitor 集群解析等）时保留原索引空结果。
      return null;
    }
    const names = [...new Set(podNames.filter(name =>
      typeof name === 'string' && name.startsWith(args.appCode + '-') && (!args.podName || name === args.podName)))];
    if (!names.length) return null;
    const term = args.message || args.traceId || args.podName;
    const command = term
      ? `grep -R -n -F -- ${quoteShell(term)} /home/admin/logs /opt/logs /app/logs /var/log 2>/dev/null | tail -n 50`
      : `find /home/admin/logs /opt/logs /app/logs /var/log -type f 2>/dev/null -printf '%T@ %p\n' | sort -nr | head -n 5 | cut -d' ' -f2- | xargs -r -n1 tail -n 50`;
    const results = await Promise.allSettled(names.map(podName => runShell(client, { cluster, envCode: request.envCode, appCode: args.appCode, podName }, command)));
    const logs = [];
    const errors = [];
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status !== 'fulfilled') { errors.push({ podName: names[i], message: result.reason?.message || 'shell 查询失败' }); continue; }
      // grep 无匹配退出码 1 不算失败；其余非零退出码说明命令没正常执行。
      const exitCode = String(result.value?.exitCode ?? '0');
      if (exitCode !== '0' && exitCode !== '1') { errors.push({ podName: names[i], message: 'Pod shell 命令退出码 ' + exitCode }); continue; }
      for (const item of result.value.results || []) {
        if (item?.type !== 'dashboard' && item?.type !== 'result' && item?.type !== 'output') continue;
        const text = typeof item.body === 'string' ? item.body : typeof item.data === 'string' ? item.data : typeof item.content === 'string' ? item.content : Array.isArray(item.body) ? item.body.map(value => typeof value === 'string' ? value : value?.content || value?.text || '').join('\n') : null;
        if (typeof text !== 'string') continue;
        for (const line of text.split('\n').filter(Boolean)) logs.push({ podName: names[i], message: line, source: 'pod-shell' });
      }
    }
    return { target: { envCode: request.envCode, cluster }, timeRange: { startTime: request.startTime, endTime: request.endTime, timezone: 'Asia/Shanghai' }, filters: { appCode: args.appCode, ...(term ? { message: term } : {}) }, detail: args.detail || 'summary', logs: logs.slice(0, args.limit || 10), total: logs.length, backendReturned: logs.length, returned: Math.min(logs.length, args.limit || 10), offset: 0, hasMore: logs.length > (args.limit || 10), nextOffset: null, source: 'pod-shell-fallback', shellPods: names, shellErrors: errors, coverage: { complete: errors.length === 0, note: '日志索引无结果后，通过应用所有 Pod 的 shell 实时检索。' } };
  };
}
