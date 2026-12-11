import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCapabilityManifest } from '../scripts/matrix-capabilities.mjs';

const names = (prefix, suffixes) => suffixes.map(s => `${prefix}_matrix_${s}`);
const sql = ['instances', 'tables', 'fields', 'find_tables', 'locate_table', 'inspect_table', 'describe_table', 'query', 'warm_metadata_cache'];
test('capabilities and every recommended workflow use registered tools only', () => {
  const registeredTools = names('wz', sql);
  const manifest = buildCapabilityManifest({ toolPrefix: 'wz', profile: { hospital: '万载', envCode: 'wzyy-prd' }, registeredTools });
  assert(manifest.capabilities.includes('table_inspection'));
  assert(!manifest.capabilities.includes('logs'));
  for (const item of Object.values(manifest.workflows).flat()) {
    const tool = typeof item === 'string' ? item : item?.tool;
    assert(registeredTools.includes(tool));
  }
  for (const route of manifest.routes) assert(registeredTools.includes(route.tool));
  assert.deepEqual(manifest.workflows.database, ['wz_matrix_inspect_table', 'wz_matrix_query']);
  // Route order follows the operations table; only membership is contractual.
  assert(manifest.routes.some(route => route.tool === 'wz_matrix_query'));
});
test('unknown registrations do not advertise guessed capabilities', () => {
  const manifest = buildCapabilityManifest({ toolPrefix: 'yh', profile: { hospital: '余杭' } });
  assert.deepEqual(manifest.capabilities, []);
  assert.deepEqual(manifest.workflows, {});
});
test('Fuyang logs/trace use A/B while SQL and MQ stay on A', () => {
  const manifest = buildCapabilityManifest({ toolPrefix: 'fygs', profile: { hospital: '富阳', envCode: 'fygs-prd' }, fixedScope: { envCode: 'fygs-prd' }, registeredTools: names('fygs', [...sql, 'logs', 'trace', 'mq_messages', 'monitor_clusters']) });
  assert.equal(manifest.targets.sql.fixed, true);
  assert.deepEqual(manifest.targets.logs.clusters, { A: 'fygs-prd', B: 'fygs-prd-clusterb' });
  assert.equal(manifest.targets.trace.clusters.B, 'fygs-prd-clusterb');
  assert.deepEqual(manifest.targets.mq.clusters, { A: 'fygs-prd' });
});
test('Wanzai and Hunan chest hospital advertise A/B log clusters', () => {
  const wz = buildCapabilityManifest({ toolPrefix: 'wz', profile: { envCode: 'wzyy-prd' }, registeredTools: names('wz', ['logs', 'log_stores']) });
  assert.deepEqual(wz.targets.logs.clusters, { A: 'wzyy-prd', B: 'wzyy-prd-clusterb' });
  const hnxk = buildCapabilityManifest({ toolPrefix: 'hnxk', profile: { envCode: 'hnxk' }, registeredTools: names('hnxk', ['logs', 'log_stores']) });
  assert.deepEqual(hnxk.targets.logs.clusters, { A: 'hnxk', B: 'hnxk-clusterb' });
});
test('Tongde distinguishes application and middleware environments', () => {
  const manifest = buildCapabilityManifest({ toolPrefix: 'td', profile: { envCode: 'apps' }, registeredTools: names('td', [...sql, 'logs', 'trace', 'mq_messages']) });
  assert.equal(manifest.targets.trace.clusters.B, 'apps-clusterb');
  assert.equal(manifest.targets.mq.clusters.B, 'middleware-clusterb');
  assert.deepEqual(manifest.targets.mq.additionalEnvCodes, ['cfdata']);
});
test('Yuhang JVM and monitoring routes do not prescribe every tool for every task', () => {
  const manifest = buildCapabilityManifest({ toolPrefix: 'yh', profile: { envCode: 'yhyy' }, registeredTools: names('yh', [...sql, 'monitor_clusters', 'monitor_pods', 'arthas_exec', 'arthas_start', 'arthas_poll', 'arthas_cancel']) });
  assert(manifest.capabilities.includes('arthas'));
  assert.deepEqual(manifest.targets.arthas.requires, ['cluster', 'appCode', 'podName']);
  assert.equal(manifest.targets.monitor.namespaces.B, 'yhyy-clusterb');
  assert(manifest.routes.some(route => route.tool === 'yh_matrix_fields'));
});

test('Pod connectivity and Arthas checks are separate capabilities', () => {
  const manifest = buildCapabilityManifest({
    toolPrefix: 'td',
    profile: { envCode: 'apps' },
    registeredTools: names('td', ['query', 'pod_connect', 'pod_arthas_check', 'pod_login']),
  });
  assert(manifest.capabilities.includes('pod_connection'));
  assert(manifest.capabilities.includes('pod_arthas'));
  assert.equal(manifest.targets.pod.connectionTool, 'td_matrix_pod_connect');
  assert.equal(manifest.targets.pod.arthasCheckTool, 'td_matrix_pod_arthas_check');
});

test('diagnosis archive is advertised when the registered tool is present', () => {
  const manifest = buildCapabilityManifest({
    toolPrefix: 'hbos',
    profile: { envCode: 'hbos-test' },
    fixedScope: { envCode: 'hbos-test' },
    registeredTools: names('hbos', ['diagnosis_archive']),
  });
  assert(manifest.capabilities.includes('diagnosis_archive'));
  assert.equal(manifest.workflows.diagnosisArchive[0].tool, 'hbos_matrix_diagnosis_archive');
});
