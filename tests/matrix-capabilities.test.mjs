import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCapabilityManifest } from '../scripts/matrix-capabilities.mjs';

const names = (prefix, suffixes) => suffixes.map(s => `${prefix}_matrix_${s}`);
const sql = ['instances', 'tables', 'fields', 'find_tables', 'locate_table', 'inspect_table', 'describe_table', 'query', 'warm_metadata_cache'];

// The manifest now carries only what the unified entrypoint consumes: per-domain
// targets and the registered tool count. Capability groups, discovery routes and
// workflow lists were removed with the operations-table refactor.

test('an empty runtime advertises only the SQL target and no guessed domains', () => {
  const manifest = buildCapabilityManifest({toolPrefix: 'yh', profile: {hospital: '余杭'}});
  assert.deepEqual(Object.keys(manifest.targets), ['sql']);
  assert.equal(manifest.targets.sql.discoveryTool, null);
  assert.equal(manifest.registeredToolCount, 0);
  assert.equal(manifest.toolPrefix, 'yh');
});

test('Fuyang logs and traces reach cluster B while SQL and MQ stay on A', () => {
  const manifest = buildCapabilityManifest({
    toolPrefix: 'fygs',
    profile: {hospital: '富阳', envCode: 'fygs-prd'},
    fixedScope: {envCode: 'fygs-prd'},
    registeredTools: names('fygs', [...sql, 'logs', 'trace', 'mq_messages', 'monitor_clusters']),
  });
  assert.equal(manifest.targets.sql.fixed, true);
  assert.deepEqual(manifest.targets.logs.clusters, {A: 'fygs-prd', B: 'fygs-prd-clusterb'});
  assert.equal(manifest.targets.trace.clusters.B, 'fygs-prd-clusterb');
  assert.deepEqual(manifest.targets.mq.clusters, {A: 'fygs-prd'});
});

test('Wanzai and Hunan chest hospital advertise A/B log clusters', () => {
  const wz = buildCapabilityManifest({toolPrefix: 'wz', profile: {envCode: 'wzyy-prd'}, registeredTools: names('wz', ['logs', 'log_stores'])});
  assert.deepEqual(wz.targets.logs.clusters, {A: 'wzyy-prd', B: 'wzyy-prd-clusterb'});
  const hnxk = buildCapabilityManifest({toolPrefix: 'hnxk', profile: {envCode: 'hnxk'}, registeredTools: names('hnxk', ['logs', 'log_stores'])});
  assert.deepEqual(hnxk.targets.logs.clusters, {A: 'hnxk', B: 'hnxk-clusterb'});
});

test('Tongde distinguishes application and middleware environments', () => {
  const manifest = buildCapabilityManifest({toolPrefix: 'td', profile: {envCode: 'apps'}, registeredTools: names('td', [...sql, 'logs', 'trace', 'mq_messages'])});
  assert.equal(manifest.targets.trace.clusters.B, 'apps-clusterb');
  assert.equal(manifest.targets.mq.clusters.B, 'middleware-clusterb');
  assert.deepEqual(manifest.targets.mq.additionalEnvCodes, ['cfdata']);
});

test('Yuhang monitoring namespaces follow the connection A/B mapping', () => {
  const manifest = buildCapabilityManifest({
    toolPrefix: 'yh',
    profile: {envCode: 'yhyy'},
    registeredTools: names('yh', [...sql, 'monitor_clusters', 'monitor_pods', 'arthas_exec']),
  });
  assert.deepEqual(manifest.targets.arthas.requires, ['cluster', 'appCode', 'podName']);
  assert.equal(manifest.targets.monitor.namespaces.B, 'yhyy-clusterb');
});

test('Pod and Arthas targets point at the tools that are actually registered', () => {
  const manifest = buildCapabilityManifest({
    toolPrefix: 'td',
    profile: {envCode: 'apps'},
    registeredTools: names('td', ['query', 'pod_connect', 'pod_arthas_check', 'pod_login']),
  });
  assert.equal(manifest.targets.pod.connectionTool, 'td_matrix_pod_connect');
  assert.equal(manifest.targets.pod.arthasCheckTool, 'td_matrix_pod_arthas_check');
  assert.equal(manifest.targets.pod.logsTool, null);
});

test('the config profile key is used when it differs from the tool prefix', () => {
  // Yuhang is keyed `connection-1` in profiles.json while its tool prefix is `yh`.
  const manifest = buildCapabilityManifest({
    profileId: 'connection-1',
    toolPrefix: 'yh',
    profile: {envCode: 'yhyy'},
    registeredTools: names('yh', ['logs']),
  });
  assert.deepEqual(manifest.targets.logs.clusters, {A: 'yhyy', B: 'yhyy-clusterb'});
});