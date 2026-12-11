import { MatrixQueryError } from './matrix-client.mjs';
import { measureQueryStage } from './matrix-query-timing.mjs';

export async function traceApi(client, operation, params) {
  if (!['envs', 'info'].includes(operation)) {
    throw new MatrixQueryError('仅支持链路环境和详情查询。', { code: 'TRACE_OPERATION_FORBIDDEN' });
  }
  const suffix = params ? '?' + new URLSearchParams(params) : '';
  const response = await measureQueryStage('matrixRequestMs', () =>
    client.request(client.apiPrefix + '/trafficMap/tracing/' + operation + suffix));
  if (!response.ok || response.json?.success !== true) {
    throw new MatrixQueryError(response.json?.errorMsg || response.json?.message || '链路查询失败 (HTTP ' + response.status + ')', { code: 'TRACE_QUERY_FAILED' });
  }
  return response.json.data ?? null;
}
