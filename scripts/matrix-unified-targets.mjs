import { MatrixQueryError } from './matrix-client.mjs';
import { KIND_OF, OPERATIONS } from './matrix-operations.mjs';

// Single source of truth for hospital routing.
//
// Every profile-specific rule lives in one of these entries instead of a branch
// in resolveTarget(): which clusters exist, which operations collapse to A, how
// MQ environments are mapped, and where Pod or log access is special-cased.
// Adding a hospital must only require adding an entry here.
//
// clusters / logClusters      connection-level A/B -> envCode mapping
// configurable                fallback may be the caller's defaultEnv; SQL accepts any envCode
// sql                         'any' (SQL accepts any env) | 'fixedA' (SQL collapses to A)
// routesFixedToA              non-SQL routes (MQ, deployments, discovery) collapse to A unless trace/Pod/logs
// alwaysFixedScope            every operation collapses to the single fixed environment (HBOS test)
// logs                        'publish-ssh' when logs bypass the Matrix API (ZY)
// pod                         'namespace' when Pod discovery uses hospital namespaces (FYGS)
// mq                          overrides MQ routing: clusters, extra envCodes, connection-env mapping,
//                             or clusterOnly when the backend has no SQL-style envCode at all
export const scopes = {
  yh: {
    label: '余杭一院', env: 'yhyy',
    clusters: {A: 'yhyy', B: 'yhyy-clusterb'},
    sql: 'any',
    // Monitoring namespaces follow the same A/B environment codes.
    monitorNamespaces: 'clusters',
  },
  hbos: {
    label: 'HBOS 测试', env: 'hbos-test',
    sql: 'fixedA', alwaysFixedScope: true,
  },
  fygs: {
    label: '富阳骨伤', env: 'fygs-prd',
    clusters: {A: 'fygs-prd', B: 'fygs-prd-clusterb'},
    sql: 'fixedA', routesFixedToA: true, pod: 'namespace',
  },
  td: {
    label: '同德医院', env: 'apps',
    clusters: {A: 'apps', B: 'apps-clusterb'},
    sql: 'fixedA',
    mq: {clusters: {A: 'middleware', B: 'middleware-clusterb'}, extra: ['cfdata'], mapFromConnectionEnv: true},
  },
  zy: {
    label: '浙一', env: 'zy-prd',
    configurable: true, logs: 'publish-ssh',
  },
  wz: {
    label: '万载', env: 'wzyy-prd',
    logClusters: {A: 'wzyy-prd', B: 'wzyy-prd-clusterb'}, configurable: true,
  },
  hnxk: {
    label: '湖南胸科', env: 'hnxk',
    logClusters: {A: 'hnxk', B: 'hnxk-clusterb'}, configurable: true,
    mq: {clusterOnly: true},
  },
};

// Compatibility projection: callers that only need the descriptive profile
// fields (clusters for A/B checks, fixedSql/configurable) keep working.
export const profiles = Object.fromEntries(Object.entries(scopes).map(([id, scope]) => [id, {
  label: scope.label,
  env: scope.env,
  ...(scope.clusters ? {clusters: scope.clusters} : {}),
  ...(scope.logClusters ? {logClusters: scope.logClusters} : {}),
  ...(scope.sql === 'fixedA' || scope.alwaysFixedScope ? {fixedSql: true} : {}),
  ...(scope.configurable ? {configurable: true} : {}),
}]));

export function fail(code, message) {
  throw new MatrixQueryError(message, {code});
}

export function readTarget(value) {
  if (!value || typeof value !== 'object' || !Object.hasOwn(scopes, value.profile)) {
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

// Routing classes come from the single operations table; string prefixes and
// regexes here used to be a second, silent copy of that knowledge.
function collapsesToA(scope, kind, operation) {
  if (scope.alwaysFixedScope) return true;
  if (kind === 'sql') return scope.sql === 'fixedA';
  // Incident comparison runs the same investigation once per cluster, so it
  // must resolve B even on routesFixedToA profiles.
  if (operation === 'incident_investigate') return false;
  return Boolean(scope.routesFixedToA) && kind !== 'trace' && kind !== 'pod' && kind !== 'logs';
}

export function resolveTarget(input, operation, defaultEnv) {
  const {profile, cluster, envCode} = readTarget(input);
  const scope = scopes[profile];
  const kind = KIND_OF(operation);
  const isPods = Boolean(OPERATIONS[operation]?.pods);
  const fallback = scope.configurable ? defaultEnv || scope.env : scope.env;

  // ZY reads files through Publish SSH, so logs select a cluster only.
  if (operation === 'logs' && scope.logs === 'publish-ssh') {
    if (envCode && envCode !== scope.env) fail('OUT_OF_SCOPE', '浙一文件日志使用生产环境，请使用 A/B 选择集群。');
    return {profile, envCode: scope.env, cluster: cluster || 'A'};
  }
  // The Hunan console MQ API takes a cluster and no SQL environment code.
  if (kind === 'mq' && scope.mq?.clusterOnly) {
    if (envCode) fail('OUT_OF_SCOPE', '湖南胸科 MQ 使用 A/B 集群，请省略 SQL 环境码。');
    return {profile, cluster: cluster || 'A'};
  }
  if (operation === 'diagnosis_replay') {
    if (cluster || envCode) fail('OUT_OF_SCOPE', '排查回放按连接汇总本次会话的查询记录。');
    return {profile, scope: 'session-history'};
  }
  // Hospital monitoring clusters are addressed by clusterId, not by envCode.
  if (kind === 'monitor' && !isPods) {
    if (cluster || envCode) fail('OUT_OF_SCOPE', '此监控工具按医院监控集群查询，请使用 clusterId。');
    return {profile, scope: 'hospital-monitoring'};
  }
  // XXL-Job is routed by instanceCode (some hospitals run unrelated instances
  // side by side), so A/B cluster selection does not apply.
  if (kind === 'jobs') {
    if (cluster || envCode) fail('OUT_OF_SCOPE', 'XXL-Job 按实例路由，请用 instanceCode 参数选择实例，target 无需 cluster。');
    return {profile, scope: 'xxljob'};
  }
  // FYGS pods are addressed by namespace; cluster/envCode select which one
  // (fygs-prd / fygs-prd-clusterb). Omitting both keeps manual namespace mode
  // for the remaining namespaces (middleware, cfdata, hdos, ...).
  if (isPods && scope.pod === 'namespace') {
    if (cluster && envCode && scope.clusters[cluster] !== envCode) {
      fail('TARGET_CONFLICT', 'cluster 与 envCode 不一致。');
    }
    if (!cluster && !envCode) return {profile, scope: 'hospital-monitoring'};
    const selected = cluster || Object.keys(scope.clusters).find(key => scope.clusters[key] === envCode);
    if (!selected) {
      fail('OUT_OF_SCOPE',
        `富阳 Pod 监控请用 cluster A/B 选择 namespace（${Object.values(scope.clusters).join(' / ')}），或省略 cluster 手动传 namespace。`);
    }
    return {profile, envCode: scope.clusters[selected], cluster: selected};
  }

  let clusters = (kind === 'logs' && scope.logClusters) || scope.clusters;
  let extra = [];
  let mappedInput = envCode;

  if (kind === 'mq' && scope.mq?.clusters) {
    clusters = scope.mq.clusters;
    extra = scope.mq.extra ?? [];
    if (scope.mq.mapFromConnectionEnv && envCode) {
      const connectionKey = Object.keys(scope.clusters || {}).find(key => scope.clusters[key] === envCode);
      mappedInput = clusters[connectionKey] || envCode;
    }
  }
  if (collapsesToA(scope, kind, operation)) {
    clusters = scope.clusters ? {A: scope.clusters.A} : undefined;
  }

  if (cluster && !clusters?.[cluster]) fail('OUT_OF_SCOPE', '此能力在所选集群不可用。');
  if (cluster && mappedInput && clusters[cluster] !== mappedInput) fail('TARGET_CONFLICT', 'cluster 与 envCode 不一致。');

  const env = mappedInput || clusters?.[cluster || 'A'] || fallback;
  const known = [...Object.values(clusters || {}), ...extra, fallback];
  const envOverrideAllowed = kind === 'sql' && (scope.configurable || scope.sql === 'any');
  if (!known.includes(env) && !envOverrideAllowed) fail('OUT_OF_SCOPE', '此能力在所选环境不可用。');

  const selected = cluster || Object.keys(clusters || {}).find(key => clusters[key] === env);
  return {profile, envCode: env, ...(selected ? {cluster: selected} : {})};
}