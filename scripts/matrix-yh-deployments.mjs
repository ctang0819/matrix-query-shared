import { MatrixQueryError } from './matrix-client.mjs';
import { resolveLogEnv } from './matrix-logs.mjs';

export async function queryYhDeployments(client, args) {
  if (client.baseUrl?.replace(/\/$/, '') !== 'http://matrix.hzyhyy.cn') {
    throw new MatrixQueryError('发布记录工具仅支持余杭一院 Matrix。', {code: 'OUT_OF_SCOPE'});
  }
  const envCode = resolveLogEnv(args);
  const { appCode, pageIndex = 1, pageSize = 10 } = args;
  const query = new URLSearchParams({ envCode, appCode, pageIndex, pageSize });
  const response = await client.request(`/v1/appManage/app/deployRecord?${query}`);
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
  return {
    target: { envCode, appCode, cluster: envCode === 'yhyy' ? 'A' : 'B' },
    rows, pageInfo: {pageIndex, pageSize, total}, backendReturned: allRows.length,
    hasMore, complete: pageIndex === 1 && !hasMore && allRows.length === expected,
  };
}

export function registerYhDeploymentsTool(server, {z, makeClient, toolResult, errorResult}) {
  server.registerTool('yh_matrix_deployments', {
    description: '分页查询余杭指定应用的发布记录，返回时间、版本和发布状态。默认 A 集群。',
    inputSchema: {
      appCode: z.string().trim().min(1).max(512),
      cluster: z.enum(['A', 'B']).optional(),
      envCode: z.enum(['yhyy', 'yhyy-clusterb']).optional(),
      pageIndex: z.number().int().min(1).max(100000).default(1),
      pageSize: z.number().int().min(1).max(50).default(10),
    },
    annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false},
  }, async args => {
    try {
      resolveLogEnv(args);
      return toolResult(await queryYhDeployments(await makeClient({}), args), '余杭 Matrix 应用发布记录');
    } catch (error) {
      return errorResult(error);
    }
  });
}
