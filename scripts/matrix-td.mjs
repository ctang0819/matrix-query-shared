import { traceApi, registerTraceDiscoveryTools } from './matrix-traces.mjs';
import { logApi, logOutputSchema, logStatsSchema, queryLogStats, queryLogs, resolveLogEnv } from './matrix-logs.mjs';
import { createShellLogFallback } from './matrix-log-shell-fallback.mjs';
import { registerMqTools } from './matrix-mq.mjs';

export const TD_SQL = Object.freeze({
  baseUrl: 'http://matrix-tdyy.cfuture.shop', envCode: 'apps', envName: '同德医院 apps', clusterProperty: 'mysql',
});
export const TD_PROXY = Object.freeze({ scheme: 'socks5h', host: '192.118.100.67', port: 1080 });
const appScope = {
  defaultEnvCode: 'apps', clusters: { A: 'apps', B: 'apps-clusterb' },
  clusterLabels: { apps: 'A', 'apps-clusterb': 'B' },
  invalidMessage: '同德日志与链路仅支持 A=apps、B=apps-clusterb；cluster 和 envCode 同时提供时须一致。',
};
const mqScope = {
  defaultEnvCode: 'middleware', clusters: { A: 'middleware', B: 'middleware-clusterb' },
  envCodes: ['middleware', 'middleware-clusterb', 'cfdata'],
  invalidMessage: '同德 MQ 支持 A=middleware、B=middleware-clusterb 及数据底座 cfdata。',
};

export function registerTdTools(server, dependencies) {
  const { z, makeClient, toolResult, errorResult } = dependencies;
  const target = { cluster: z.enum(['A','B']).optional(), envCode: z.enum(['apps','apps-clusterb']).optional() };
  const register = (suffix, description, inputSchema, handler) => server.registerTool('td_matrix_' + suffix, {
    description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async args => {
    try { return toolResult(await handler(await makeClient({}), args), '同德 Matrix 只读查询结果'); }
    catch (error) { return errorResult(error); }
  });
  register('log_stores', '发现同德日志库；默认 A 集群。', target, async (client, args) => {
    const envCode = resolveLogEnv(args, appScope);
    return { envCode, stores: await logApi(client, 'indexModeList?' + new URLSearchParams({ envCode })) };
  });
  const time = z.union([z.string(), z.number()]).optional();
  register('logs', '按 traceId、appCode、podName 或消息内容查询同德日志。默认 A 集群 error_log 最近 5 分钟。', {
    ...target, indexMode: z.string().min(1).default('error_log'), appCode: z.string().optional(),
    podName: z.string().optional(), traceId: z.string().optional(), message: z.string().optional(),
    startTime: time, endTime: time, lastMinutes: z.number().int().min(1).max(43200).default(5),
    ...logOutputSchema(z),
  }, (client, args) => queryLogs(client, args, {
    ...appScope, toolPrefix: 'td',
    shellFallback: createShellLogFallback({ clusterLabels: appScope.clusterLabels }),
  }));
  register('log_stats', '服务端聚合同德日志：按维度分组计数并输出时间直方图，不返回日志行；适合先看错误分布再决定拉哪些日志。', {
    ...target, ...logStatsSchema(z),
  }, (client, args) => queryLogStats(client, args, { ...appScope, toolPrefix: 'td' }));
  register('trace_envs', '列出同德链路追踪环境。', {}, async client => ({ envs: (await traceApi(client, 'envs'))?.envs ?? [] }));
  register('trace', '按完整 traceId 查询同德链路详情和调用树。默认 A 集群。', {
    ...target, traceId: z.string().trim().min(1).max(512),
  }, async (client, args) => {
    const envCode = resolveLogEnv(args, appScope);
    const trace = await traceApi(client, 'info', { envCode, traceID: args.traceId });
    return { target: { envCode, cluster: appScope.clusterLabels[envCode] }, traceId: args.traceId, found: trace != null, trace };
  });
  registerTraceDiscoveryTools(server, {
    z, register, toolPrefix: 'td',
    resolveEnv: args => resolveLogEnv(args, appScope),
    target,
    clusterLabel: envCode => appScope.clusterLabels[envCode],
  });
  registerMqTools(server, { ...dependencies, toolPrefix: 'td', scope: mqScope });
}
