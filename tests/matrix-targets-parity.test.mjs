import assert from 'node:assert/strict';
import test from 'node:test';
import { profiles as actualProfiles, resolveTarget } from '../scripts/matrix-unified-targets.mjs';

// Characterization test for target resolution.
//
// `legacyResolveTarget` is a frozen copy of the implementation before it was
// rewritten into a table-driven resolver. Any hospital rule that changes
// behaviour must show up as a failure here, so the exhaustive sweep below is the
// contract for cluster/envCode acceptance, error codes, and defaults.
const profiles = {
  yh: { label: '余杭一院', env: 'yhyy', clusters: {A: 'yhyy', B: 'yhyy-clusterb'} },
  hbos: { label: 'HBOS 测试', env: 'hbos-test', fixedSql: true },
  fygs: { label: '富阳骨伤', env: 'fygs-prd', clusters: {A: 'fygs-prd', B: 'fygs-prd-clusterb'}, fixedSql: true },
  td: { label: '同德医院', env: 'apps', clusters: {A: 'apps', B: 'apps-clusterb'}, fixedSql: true },
  zy: { label: '浙一', env: 'zy-prd', configurable: true },
  wz: { label: '万载', env: 'wzyy-prd', logClusters: {A: 'wzyy-prd', B: 'wzyy-prd-clusterb'}, configurable: true },
  hnxk: { label: '湖南胸科', env: 'hnxk', logClusters: {A: 'hnxk', B: 'hnxk-clusterb'}, configurable: true },
};

function fail(code, message) {
  throw Object.assign(new Error(message), {code});
}

function readTarget(value) {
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

function legacyResolveTarget(input, operation, defaultEnv) {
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
    if (cluster && envCode && config.clusters[cluster] !== envCode) fail('TARGET_CONFLICT', 'cluster 与 envCode 不一致。');
    if (!cluster && !envCode) return {profile, scope: 'hospital-monitoring'};
    const selected = cluster || Object.keys(config.clusters).find(key => config.clusters[key] === envCode);
    if (!selected) fail('OUT_OF_SCOPE',
      `富阳 Pod 监控请用 cluster A/B 选择 namespace（${Object.values(config.clusters).join(' / ')}），或省略 cluster 手动传 namespace。`);
    return {profile, envCode: config.clusters[selected], cluster: selected};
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
  if ((sql && config.fixedSql) || (profile === 'fygs' && operation !== 'incident_investigate' && !trace && !podAccess &&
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

const operations = [
  'targets', 'capabilities', 'health', 'pod_candidates', 'incident_investigate', 'diagnosis_archive', 'diagnosis_replay',
  'envs', 'instances', 'databases', 'tables', 'fields', 'query', 'describe_table',
  'find_databases', 'find_tables', 'locate_table', 'inspect_table',
  'warm_metadata_cache', 'clear_metadata_cache',
  'logs', 'log_stores', 'trace', 'trace_envs', 'deployments',
  'mq_instances', 'mq_topic_types', 'mq_topics', 'mq_groups', 'mq_cluster', 'mq_broker_config',
  'mq_subscriptions', 'mq_messages', 'mq_message',
  'monitor_clusters', 'monitor_overview', 'monitor_nodes', 'monitor_namespaces', 'monitor_pods',
  'monitor_node_history', 'monitor_alerts', 'monitor_dashboards', 'monitor_dashboard',
  'monitor_datasources', 'monitor_metrics', 'monitor_label_values', 'monitor_panel_query',
  'arthas_help', 'arthas_exec', 'arthas_start', 'arthas_poll', 'arthas_cancel',
  'pod_connect', 'pod_arthas_check', 'pod_login',
];

const envCodes = [
  undefined, 'yhyy', 'yhyy-clusterb', 'hbos-test', 'fygs-prd', 'fygs-prd-clusterb',
  'apps', 'apps-clusterb', 'middleware', 'middleware-clusterb', 'cfdata',
  'zy-prd', 'wzyy-prd', 'wzyy-prd-clusterb', 'hnxk', 'hnxk-clusterb', 'bogus-env',
];
const clusters = [undefined, 'A', 'B'];
const defaults = [undefined, 'apps', 'middleware', 'cfdata'];

function outcome(fn, input, operation, defaultEnv) {
  try {
    return {ok: fn(input, operation, defaultEnv)};
  } catch (error) {
    return {err: {code: error.code ?? null, message: error.message}};
  }
}

test('the frozen oracle still describes the published profile table', () => {
  assert.deepEqual(actualProfiles, profiles);
});

test('resolveTarget keeps every cluster, envCode and default combination identical', () => {
  const mismatches = [];
  let comparisons = 0;
  for (const profile of Object.keys(profiles)) {
    for (const operation of operations) {
      for (const cluster of clusters) {
        for (const envCode of envCodes) {
          for (const defaultEnv of defaults) {
            const input = {profile, ...(cluster ? {cluster} : {}), ...(envCode ? {envCode} : {})};
            const expected = outcome(legacyResolveTarget, input, operation, defaultEnv);
            const actual = outcome(resolveTarget, input, operation, defaultEnv);
            comparisons++;
            if (JSON.stringify(expected) !== JSON.stringify(actual)) {
              mismatches.push({profile, operation, cluster: cluster ?? null, envCode: envCode ?? null,
                defaultEnv: defaultEnv ?? null, expected, actual});
            }
          }
        }
      }
    }
  }
  assert.equal(mismatches.length, 0,
    `${mismatches.length}/${comparisons} mismatches, first ones:\n${JSON.stringify(mismatches.slice(0, 5), null, 1)}`);
  assert(comparisons > 50000, 'sweep is expected to cover the full matrix');
});

test('resolveTarget rejects malformed targets before touching profile rules', () => {
  const cases = [
    [{}, 'logs'], [{profile: 'nope'}, 'logs'], [{profile: 'yh', extra: 1}, 'logs'],
    [{profile: 'yh', cluster: 'C'}, 'logs'], [{profile: 'yh', envCode: 'bad env'}, 'logs'],
    [{profile: 'yh', envCode: `a${'b'.repeat(121)}`}, 'logs'],
  ];
  for (const [input, operation] of cases) {
    const expected = outcome(legacyResolveTarget, input, operation, undefined);
    const actual = outcome(resolveTarget, input, operation, undefined);
    assert.equal(expected.err?.code, 'INVALID_TARGET', `${JSON.stringify(input)} keeps rejecting`);
    assert.deepEqual(actual, expected);
  }
});
test('fygs incident_investigate resolves A/B so cluster comparison can run', () => {
  assert.deepEqual(resolveTarget({profile: 'fygs'}, 'incident_investigate'),
    {profile: 'fygs', envCode: 'fygs-prd', cluster: 'A'});
  assert.deepEqual(resolveTarget({profile: 'fygs', cluster: 'B'}, 'incident_investigate'),
    {profile: 'fygs', envCode: 'fygs-prd-clusterb', cluster: 'B'});
  assert.deepEqual(resolveTarget({profile: 'fygs', envCode: 'fygs-prd-clusterb'}, 'incident_investigate'),
    {profile: 'fygs', envCode: 'fygs-prd-clusterb', cluster: 'B'});
  // Other fygs operations keep their collapse-to-A semantics.
  assert.throws(() => resolveTarget({profile: 'fygs', cluster: 'B'}, 'tables'), error => error.code === 'OUT_OF_SCOPE');
});
