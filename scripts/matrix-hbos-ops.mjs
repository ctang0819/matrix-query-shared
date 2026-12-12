import { logApi, logOutputSchema, logStatsSchema, queryLogStats, queryLogs } from './matrix-logs.mjs';
import { traceApi, registerTraceDiscoveryTools } from './matrix-traces.mjs';
import { registerMqTools } from './matrix-mq.mjs';
import { MatrixQueryError } from './matrix-client.mjs';
import { HBOS_TEST } from './matrix-hbos-scope.mjs';

export const HBOS_MQ_INSTANCE = 'hbos-test MQ';

export function registerHbosOpsTools(server, deps) {
  const { z, makeClient, toolResult, errorResult } = deps;
  const { envCode, envName } = HBOS_TEST;
  const scope = { fixed: true, defaultEnvCode: envCode, envCodes: [envCode], clusters: {},
    invalidMessage: 'HBOS 查询仅支持 hbos-test。' };
  const target = { envCode: z.literal(envCode).optional() };
  const time = z.union([z.string(), z.number()]).optional();
  const register = (suffix, description, inputSchema, handler) => server.registerTool('hbos_matrix_' + suffix, {
    description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async args => {
    try { return toolResult(await handler(await makeClient({}), args), 'HBOS 测试 Matrix 查询结果'); }
    catch (error) { return errorResult(error); }
  });
  register('log_stores', '列出 hbos-test 可查询的日志库。', target, async client => ({
    envCode, stores: await logApi(client, 'indexModeList?' + new URLSearchParams({ envCode })),
  }));
  register('logs', '查询 hbos-test 日志，可按 traceId、appCode、podName、消息和时间过滤。默认 app_log 最近 5 分钟。', {
    ...target, indexMode: z.string().min(1).default('app_log'), appCode: z.string().optional(),
    podName: z.string().optional(), traceId: z.string().optional(), message: z.string().optional(),
    startTime: time, endTime: time, lastMinutes: z.number().int().min(1).max(43200).default(5),
    ...logOutputSchema(z),
  }, (client, args) => queryLogs(client, args, { ...scope, toolPrefix: 'hbos' }));
  register('log_stats', '服务端聚合 hbos-test 日志：按维度分组计数并输出时间直方图，不返回日志行；适合先看错误分布再决定拉哪些日志。', {
    ...target, ...logStatsSchema(z),
  }, (client, args) => queryLogStats(client, args, { ...scope, toolPrefix: 'hbos' }));
  register('trace_envs', '确认 HBOS1.0测试基准环境是否可用于链路追踪。', {}, async client => {
    const result = await traceApi(client, 'envs');
    if (!Array.isArray(result?.envs)) throw new MatrixQueryError('链路接口未返回环境列表。', { code: 'INVALID_TRACE_RESPONSE' });
    return { envs: result.envs.filter(env => env.envCode === envCode) };
  });
  register('trace', '按完整 traceId 查询 HBOS1.0测试基准环境的链路详情和调用树。', {
    ...target, traceId: z.string().trim().min(1).max(512),
  }, async (client, args) => {
    const trace = await traceApi(client, 'info', { envCode, traceID: args.traceId });
    return { target: { envCode, envName }, traceId: args.traceId, found: trace != null, trace };
  });
  registerTraceDiscoveryTools(server, {
    z, register, toolPrefix: 'hbos',
    resolveEnv: () => envCode,
    target,
  });
  registerMqTools(server, { ...deps, toolPrefix: 'hbos', scope: { ...scope, fixedInstanceName: HBOS_MQ_INSTANCE } });
}
