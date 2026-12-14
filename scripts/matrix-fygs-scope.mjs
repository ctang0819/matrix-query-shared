import { traceApi, registerTraceDiscoveryTools } from './matrix-traces.mjs';
import { logApi, logOutputSchema, logStatsSchema, queryLogStats, queryLogs, resolveLogEnv } from "./matrix-logs.mjs";
import { createShellLogFallback } from "./matrix-log-shell-fallback.mjs";
import { MatrixQueryError } from "./matrix-client.mjs";
import { listCachedInstances } from "./matrix-metadata-cache.mjs";

export const FYGS_PRODUCTION_A = Object.freeze({
  baseUrl: "http://matrix-fygs.seenew.info:180",
  envName: "富阳骨伤生产A集群",
  envCode: "fygs-prd",
  clusterProperty: "mysql",
});

export const FYGS_LOG_CLUSTERS = Object.freeze({
  A: FYGS_PRODUCTION_A.envCode,
  B: "fygs-prd-clusterb",
});

const logScope = {
  clusters: FYGS_LOG_CLUSTERS,
  defaultEnvCode: FYGS_PRODUCTION_A.envCode,
  clusterLabels: { [FYGS_LOG_CLUSTERS.A]: 'A', [FYGS_LOG_CLUSTERS.B]: 'B' },
  invalidMessage: '富阳日志支持 A=fygs-prd、B=fygs-prd-clusterb；cluster 与 envCode 须一致。',
};

export function registerFygsLogTools(server, { z, makeClient, toolResult, errorResult }) {
  const register = (name, description, inputSchema, handler) => server.registerTool(name, {
    description,
    inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async args => {
    try {
      const client = await makeClient({});
      return toolResult(await handler(client, args), '富阳 Matrix 日志查询结果');
    } catch (error) {
      return errorResult(error);
    }
  });
  register('fygs_matrix_log_stores', '列出富阳骨伤生产可查询日志库，默认 A 集群。', {
    envCode: z.string().optional().describe('fygs-prd 或 fygs-prd-clusterb'),
    cluster: z.enum(['A', 'B']).optional().describe('A=fygs-prd，B=fygs-prd-clusterb'),
  }, (client, args) => {
    const envCode = resolveLogEnv(args, logScope);
    return logApi(client, `indexModeList?envCode=${encodeURIComponent(envCode)}`)
      .then(stores => ({ envCode, cluster: logScope.clusterLabels[envCode], stores }));
  });
  register('fygs_matrix_logs', '按 traceId、appCode、podName 或消息内容查询富阳 Matrix 日志，A/B 集群可切换。默认查询 error_log 最近 5 分钟。', {
    envCode: z.string().optional().describe('fygs-prd 或 fygs-prd-clusterb'),
    cluster: z.enum(['A', 'B']).optional().describe('A=fygs-prd，B=fygs-prd-clusterb'),
    indexMode: z.string().min(1).default('error_log'),
    appCode: z.string().optional(), podName: z.string().optional(), traceId: z.string().optional(), message: z.string().optional(),
    startTime: z.union([z.string(), z.number()]).optional().describe('与 endTime 一起提供；Unix 秒/毫秒或 ISO 时间，本地 YYYY-MM-DD HH:mm:ss 按北京时间'),
    endTime: z.union([z.string(), z.number()]).optional(),
    lastMinutes: z.number().int().min(1).max(43200).default(5),
    ...logOutputSchema(z),
  }, (client, args) => queryLogs(client, args, {
    ...logScope, toolPrefix: 'fygs',
    shellFallback: createShellLogFallback({ clusterLabels: logScope.clusterLabels }),
  }));
  register('fygs_matrix_log_stats', '服务端聚合富阳日志：按维度分组计数并输出时间直方图，不返回日志行；适合先看错误分布再决定拉哪些日志。', {
    envCode: z.string().optional().describe('fygs-prd 或 fygs-prd-clusterb'),
    cluster: z.enum(['A', 'B']).optional().describe('A=fygs-prd，B=fygs-prd-clusterb'),
    ...logStatsSchema(z),
  }, (client, args) => queryLogStats(client, args, { ...logScope, toolPrefix: 'fygs' }));
}

export function scopeFygsClient(client, defaultInstanceName, scope = FYGS_PRODUCTION_A) {
  const listEnvironments = client.listEnvironments.bind(client);
  client.listEnvironments = async () =>
    (await listEnvironments()).filter(({ envCode }) => envCode === scope.envCode);

  const listInstances = client.listInstances.bind(client);
  client.listInstances = ({ needFilter } = {}) =>
    listInstances({ ...scope, needFilter });

  client.resolveScopedInstance = async ({ instanceId, instanceName, refresh } = {}) => {
    const requestedName = instanceName ?? (instanceId === undefined ? defaultInstanceName : undefined);
    const instances = await listCachedInstances(client, { ...scope, refresh });
    const matches = instances.filter((instance) =>
      (instanceId === undefined || Number(instance.InstanceId ?? instance.id) === instanceId) &&
      (requestedName === undefined || (instance.InstanceName ?? instance.name) === requestedName)
    );
    if (matches.length !== 1) {
      throw new MatrixQueryError("Instance must match exactly one MySQL instance in " + scope.envName + ".", {
        code: "OUT_OF_SCOPE",
      });
    }
    return {
      instanceId: Number(matches[0].InstanceId ?? matches[0].id),
      instanceName: matches[0].InstanceName ?? matches[0].name,
      envCode: scope.envCode,
      source: scope.envCode,
    };
  };

  const querySql = client.querySql.bind(client);
  client.querySql = async (options) => {
    await client.resolveScopedInstance({ instanceId: options.instanceId });
    return querySql({ ...options, envCode: scope.envCode });
  };
}


export function registerFygsTraceTools(server, { z, makeClient, toolResult, errorResult }) {
  const scope = {
    defaultEnvCode: 'fygs-prd',
    clusters: { A: 'fygs-prd', B: 'fygs-prd-clusterb' },
    invalidMessage: '富阳链路仅支持 A=fygs-prd、B=fygs-prd-clusterb；cluster 和 envCode 须一致。',
  };
  const register = (suffix, description, inputSchema, handler) => server.registerTool('fygs_matrix_' + suffix, {
    description, inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async args => {
    try { return toolResult(await handler(await makeClient({}), args), '富阳 Matrix 链路查询结果'); }
    catch (error) { return errorResult(error); }
  });
  register('trace_envs', '列出富阳 Matrix 可查询的链路环境。', {}, async client => {
    const data = await traceApi(client, 'envs');
    if (!Array.isArray(data?.envs)) throw new MatrixQueryError('链路接口未返回环境列表。', { code: 'INVALID_TRACE_RESPONSE' });
    return { envs: data.envs.filter(env => Object.values(scope.clusters).includes(env.envCode)) };
  });
  register('trace', '按完整 traceId 查询富阳链路详情和调用树，默认 A 集群。', {
    traceId: z.string().trim().min(1).max(512),
    cluster: z.enum(['A','B']).optional(),
    envCode: z.enum(['fygs-prd','fygs-prd-clusterb']).optional(),
  }, async (client, args) => {
    const envCode = resolveLogEnv(args, scope);
    const trace = await traceApi(client, 'info', { envCode, traceID: args.traceId });
    return {
      target: { envCode, cluster: envCode === scope.clusters.A ? 'A' : 'B' },
      traceId: args.traceId, found: trace != null, trace,
    };
  });
  registerTraceDiscoveryTools(server, {
    z, register, toolPrefix: 'fygs',
    resolveEnv: args => resolveLogEnv(args, scope),
    target: {
      cluster: z.enum(['A','B']).optional(),
      envCode: z.enum(['fygs-prd','fygs-prd-clusterb']).optional(),
    },
    clusterLabel: envCode => envCode === scope.clusters.A ? 'A' : 'B',
  });
}
