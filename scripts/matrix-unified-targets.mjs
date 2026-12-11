import { MatrixQueryError } from './matrix-client.mjs';

export const profiles = {
  yh: { label: '余杭一院', env: 'yhyy', clusters: {A: 'yhyy', B: 'yhyy-clusterb'} },
  hbos: { label: 'HBOS 测试', env: 'hbos-test', fixedSql: true },
  fygs: { label: '富阳骨伤', env: 'fygs-prd', clusters: {A: 'fygs-prd', B: 'fygs-prd-clusterb'}, fixedSql: true },
  td: { label: '同德医院', env: 'apps', clusters: {A: 'apps', B: 'apps-clusterb'}, fixedSql: true },
  zy: { label: '浙一', env: 'zy-prd', configurable: true },
  wz: { label: '万载', env: 'wzyy-prd', logClusters: {A: 'wzyy-prd', B: 'wzyy-prd-clusterb'}, configurable: true },
  hnxk: { label: '湖南胸科', env: 'hnxk', logClusters: {A: 'hnxk', B: 'hnxk-clusterb'}, configurable: true },
};

export function fail(code, message) {
  throw new MatrixQueryError(message, {code});
}

export function readTarget(value) {
  if (!value || typeof value !== 'object' || !Object.hasOwn(profiles, value.profile)) {
    fail('INVALID_TARGET', '请从 matrix_targets 选择连接配置。');
  }
  if (Object.keys(value).some(key => !['profile', 'cluster', 'envCode'].includes(key))) {
    fail('INVALID_TARGET', 'target 仅接受 profile、cluster 和 envCode。');
  }
  if (value.cluster !== undefined && !['A', 'B'].includes(value.cluster)) {
    fail('INVALID_TARGET', 'cluster 只能为 A 或 B。');
  }
  if (value.envCode !== undefined && (typeof value.envCode !== 'string' || !/^[\w.-]{1,120}$/.test(value.envCode))) {
    fail('INVALID_TARGET', 'envCode 格式无效。');
  }
  return value;
}

export function resolveTarget(input, operation, defaultEnv) {
  const {profile, cluster, envCode} = readTarget(input);
  const config = profiles[profile];
  if (profile === 'zy' && operation === 'logs') {
    if (envCode && envCode !== config.env) fail('OUT_OF_SCOPE', '浙一文件日志使用生产环境，请使用 A/B 选择集群。');
    return {profile, envCode: config.env, cluster: cluster || 'A'};
  }
  const mq = operation.startsWith('mq_');
  const trace = operation === 'trace' || operation === 'trace_envs';
  const podAccess = operation.startsWith('arthas_') ||
    ['pod_connect', 'pod_arthas_check', 'pod_login'].includes(operation);
  const pods = operation === 'monitor_pods';
  const monitor = operation.startsWith('monitor_');
  const sql = /^(envs|instances|databases|tables|fields|query|find_|locate_|inspect_|describe_|warm_|clear_)/.test(operation);
  const fallback = config.configurable ? defaultEnv || config.env : config.env;
  if (profile === 'hnxk' && mq) {
    if (envCode) fail('OUT_OF_SCOPE', '湖南胸科 MQ 使用 A/B 集群，请省略 SQL 环境码。');
    return {profile, cluster: cluster || 'A'};
  }
  if (operation === 'diagnosis_replay') {
    if (cluster || envCode) fail('OUT_OF_SCOPE', '排查回放按连接汇总本次会话的查询记录。');
    return {profile, scope: 'session-history'};
  }
  if (monitor && !pods) {
    if (cluster || envCode) fail('OUT_OF_SCOPE', '此监控工具按医院监控集群查询，请使用 clusterId。');
    return {profile, scope: 'hospital-monitoring'};
  }
  if (pods && profile === 'fygs') {
    if (cluster || envCode) fail('OUT_OF_SCOPE', '富阳 Pod 监控请用明确的 namespace 参数。');
    return {profile, scope: 'hospital-monitoring'};
  }

  let clusters = ((operation === 'logs' || operation === 'log_stores') && config.logClusters) || config.clusters;
  let extra = [];
  let mappedInput = envCode;
  if (profile === 'td' && mq) {
    clusters = {A: 'middleware', B: 'middleware-clusterb'};
    extra = ['cfdata'];
    mappedInput = config.clusters && Object.keys(config.clusters).find(key => config.clusters[key] === envCode);
    mappedInput = clusters[mappedInput] || envCode;
  }
  if ((sql && config.fixedSql) || (profile === 'fygs' && !trace && !podAccess &&
      operation !== 'logs' && operation !== 'log_stores') || profile === 'hbos') {
    clusters = config.clusters ? {A: config.clusters.A} : undefined;
  }
  if (cluster && !clusters?.[cluster]) fail('OUT_OF_SCOPE', '此能力在所选集群不可用。');
  if (cluster && mappedInput && clusters[cluster] !== mappedInput) fail('TARGET_CONFLICT', 'cluster 与 envCode 不一致。');
  const env = mappedInput || clusters?.[cluster || 'A'] || fallback;
  const known = [...Object.values(clusters || {}), ...extra, fallback];
  if (!known.includes(env) && !(sql && (config.configurable || profile === 'yh'))) {
    fail('OUT_OF_SCOPE', '此能力在所选环境不可用。');
  }
  const selected = cluster || Object.keys(clusters || {}).find(key => clusters[key] === env);
  return {profile, envCode: env, ...(selected ? {cluster: selected} : {})};
}
