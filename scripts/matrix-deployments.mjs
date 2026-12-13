import { MatrixQueryError } from './matrix-client.mjs';
import { resolveLogEnv } from './matrix-logs.mjs';
import { scopes } from './matrix-unified-targets.mjs';

// The deployRecord endpoint is part of the shared Matrix appManage module and
// was verified against every hospital in DEPLOYMENT_PROFILES. The strict
// response checks below keep a schema drift on one hospital from turning into
// silently wrong rows.
export async function queryDeployments(client, { envCode, appCode, pageIndex = 1, pageSize = 10 }, profile) {
  if (!envCode || !appCode) {
    throw new MatrixQueryError('发布记录查询需要 envCode 和 appCode。', {code: 'INVALID_ARGUMENT'});
  }
  const response = await client.request(`/v1/appManage/app/deployRecord?` +
    new URLSearchParams({ envCode, appCode, pageIndex, pageSize }));
  if (!response.ok || response.json?.success !== true) {
    throw new MatrixQueryError(response.json?.errorMsg || `发布记录查询失败 (HTTP ${response.status})`, {code: 'DEPLOY_QUERY_FAILED'});
  }
  const { dataSource, pageInfo } = response.json.data ?? {};
  const allRows = dataSource?.deployRecords;
  const total = Number(pageInfo?.total);
  if (!Array.isArray(allRows) || pageInfo?.total == null || !Number.isSafeInteger(total) || total < 0) {
    throw new MatrixQueryError('发布接口未返回预期的记录或分页信息。', {code: 'INVALID_DEPLOY_RESPONSE'});
  }
  // Matrix can perform a broad application match. Preserve exact application scope.
  const rows = allRows.filter(row => row.appCode === appCode).map(row => ({
    deployId: row.deployId ?? row.id,
    appCode: row.appCode,
    envs: row.envs,
    groupVersion: row.groupVersion,
    version: row.version,
    status: row.deployStatus,
    deployedTime: row.deployedTime,
    deployFinishTime: row.deployFinishTime,
  }));
  const hasMore = pageIndex * pageSize < total;
  const expected = Math.max(0, Math.min(pageSize, total - (pageIndex - 1) * pageSize));
  const clusters = scopes[profile]?.clusters;
  const cluster = clusters ? Object.keys(clusters).find(key => clusters[key] === envCode) : undefined;
  return {
    target: { envCode, appCode, ...(cluster ? {cluster} : {}) },
    rows, pageInfo: {pageIndex, pageSize, total}, backendReturned: allRows.length,
    hasMore, complete: pageIndex === 1 && !hasMore && allRows.length === expected,
  };
}

export function registerDeploymentsTool(server, {z, makeClient, toolResult, errorResult, profile}) {
  const scope = scopes[profile];
  if (!scope?.clusters) throw new Error('Unsupported deployments profile.');
  const clusters = scope.clusters;
  const logScope = {
    defaultEnvCode: scope.env,
    clusters,
    clusterLabels: Object.fromEntries(Object.entries(clusters).map(([key, value]) => [value, key])),
    invalidMessage: `「${scope.label}」发布记录集群参数冲突或环境不支持；` +
      Object.entries(clusters).map(([key, value]) => `${key}=${value}`).join('，') + '。',
  };
  server.registerTool(profile + '_matrix_deployments', {
    description: `分页查询${scope.label}指定应用的发布记录，返回时间、版本和发布状态。默认 A 集群。`,
    inputSchema: {
      appCode: z.string().trim().min(1).max(512),
      cluster: z.enum(['A', 'B']).optional(),
      envCode: z.enum(Object.values(clusters)).optional(),
      pageIndex: z.number().int().min(1).max(100000).default(1),
      pageSize: z.number().int().min(1).max(50).default(10),
    },
    annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false},
  }, async args => {
    try {
      const envCode = resolveLogEnv(args, logScope);
      return toolResult(
        await queryDeployments(await makeClient({}), {...args, envCode}, profile),
        `${scope.label} Matrix 应用发布记录`);
    } catch (error) {
      return errorResult(error);
    }
  });
}
