import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { nativeMqCall } from '../scripts/matrix-unified-adapters.mjs';
import { resolveTarget } from '../scripts/matrix-unified-targets.mjs';

const fygsPodOperations = ['pod_connect', 'pod_arthas_check', 'pod_login'];

test('unified routing keeps DB, app and middleware environments distinct', () => {
  assert.deepEqual(resolveTarget({profile: 'td', cluster: 'B'}, 'mq_message'),
    {profile: 'td', cluster: 'B', envCode: 'middleware-clusterb'});
  assert.deepEqual(resolveTarget({profile: 'td', cluster: 'B'}, 'logs'),
    {profile: 'td', cluster: 'B', envCode: 'apps-clusterb'});
  assert.throws(() => resolveTarget({profile: 'td', cluster: 'B'}, 'query'), {code: 'OUT_OF_SCOPE'});
  assert.throws(() => resolveTarget({profile: 'hbos', envCode: 'yhyy'}, 'logs'), {code: 'OUT_OF_SCOPE'});
  assert.throws(() => resolveTarget({profile: 'yh', cluster: 'B', envCode: 'yhyy'}, 'logs'), {code: 'TARGET_CONFLICT'});
});

test('Fuyang logs and Pod routes resolve cluster B without widening SQL or MQ scope', () => {
  const profile = 'fygs';
  const envCode = 'fygs-prd-clusterb';
  const cluster = 'B';
  for (const operation of [...fygsPodOperations, 'logs', 'log_stores']) {
    const expected = {profile, cluster, envCode};
    assert.deepEqual(resolveTarget({profile, cluster}, operation), expected);
    assert.deepEqual(resolveTarget({profile, envCode}, operation), expected);
    assert.throws(() => resolveTarget({profile, cluster, envCode: 'fygs-prd'}, operation), {code: 'TARGET_CONFLICT'});
  }
  for (const operation of ['query', 'mq_messages']) {
    assert.throws(() => resolveTarget({profile, cluster}, operation), {code: 'OUT_OF_SCOPE'});
    assert.throws(() => resolveTarget({profile, envCode}, operation), {code: 'OUT_OF_SCOPE'});
  }
});

test('Wanzai and Hunan chest hospital logs resolve A/B clusters without widening SQL', () => {
  assert.deepEqual(resolveTarget({profile: 'wz', cluster: 'B'}, 'logs'), {profile: 'wz', cluster: 'B', envCode: 'wzyy-prd-clusterb'});
  assert.deepEqual(resolveTarget({profile: 'wz'}, 'log_stores'), {profile: 'wz', cluster: 'A', envCode: 'wzyy-prd'});
  assert.deepEqual(resolveTarget({profile: 'hnxk', cluster: 'B'}, 'logs'), {profile: 'hnxk', cluster: 'B', envCode: 'hnxk-clusterb'});
  assert.deepEqual(resolveTarget({profile: 'hnxk', cluster: 'B'}, 'mq_messages'), {profile: 'hnxk', cluster: 'B'});
  assert.throws(() => resolveTarget({profile: 'wz', cluster: 'B', envCode: 'wzyy-prd'}, 'logs'), {code: 'TARGET_CONFLICT'});
  for (const profile of ['wz', 'hnxk']) {
    assert.throws(() => resolveTarget({profile, cluster: 'B'}, 'query'), {code: 'OUT_OF_SCOPE'});
  }
});

test('Hunan RocketMQ translates time and paging without changing the requested cluster', () => {
  const backend = {routes: new Map([['mq_messages', {name: 'hnxk_mq_messages'}]])};
  const args = {searchWay: 'topicName', topicName: 'T', startTime: '2026-12-04 09:00:00',
    endTime: '2026-12-04 09:02:00', pageIndex: 2, pageSize: 10};
  const call = nativeMqCall('mq_messages', {cluster: 'B'}, args, backend);
  assert.equal(call.tool.name, 'hnxk_mq_messages');
  assert.deepEqual(call.args, {cluster: 'B', topic: 'T', startMs: Date.parse('2026-12-04T09:00:00+08:00'),
    endMs: Date.parse('2026-12-04T09:02:00+08:00'), limit: 10, offset: 10});
});

test('tool discovery succeeds with child process creation blocked', async () => {
  const entry = fileURLToPath(new URL('../scripts/matrix-unified-server.mjs', import.meta.url));
  const guard = fileURLToPath(new URL('./fixtures/block-network.mjs', import.meta.url));
  const client = new Client({name: 'matrix-tool-discovery-test', version: '1'});
  try {
    await client.connect(new StdioClientTransport({command: process.execPath, args: ['--import', guard, entry], stderr: 'pipe'}));
    const {tools} = await client.listTools();
    assert(tools.some(tool => tool.name === 'matrix_query' && tool.inputSchema.required.includes('sql')));
    assert(tools.some(tool => tool.name === 'matrix_monitor_panel_query'));
    assert.deepEqual(tools.find(tool => tool.name === 'matrix_mq_cluster').inputSchema.properties.detail.enum, ['summary', 'full']);
    assert.deepEqual(tools.find(tool => tool.name === 'matrix_logs').inputSchema.properties.logGoal.enum, ['request', 'error']);
    assert.deepEqual(tools.find(tool => tool.name === 'matrix_investigate').inputSchema.properties.logGoal.enum, ['request', 'error']);
  } finally {
    await client.close();
  }
});

test('one MCP selects all seven connectors and rejects unsupported routes before I/O', {timeout: 12000}, async () => {
  const entry = fileURLToPath(new URL('../scripts/matrix-unified-server.mjs', import.meta.url));
  const guard = fileURLToPath(new URL('./fixtures/block-network.mjs', import.meta.url));
  const directory = await mkdtemp(path.join(tmpdir(), 'matrix-archive-'));
  const transport = new StdioClientTransport({command: process.execPath, args: [entry], stderr: 'pipe',
    env: {MATRIX_UNIFIED_TEST_PRELOAD: guard, MATRIX_DIAGNOSIS_ARCHIVE_DIR: directory}});
  const client = new Client({name: 'matrix-unified-contract-test', version: '1'});
  const call = (suffix, args) => client.callTool({name: 'matrix_' + suffix, arguments: args});
  try {
    await client.connect(transport);
    const {tools} = await client.listTools();
    const names = new Set(tools.map(tool => tool.name));
    assert.equal(names.size, tools.length);
    assert(names.has('matrix_investigate'));
    assert(names.has('matrix_health'));
    assert(names.has('matrix_diagnosis_archive'));
    const archiveTool = tools.find(tool => tool.name === 'matrix_diagnosis_archive');
    assert.deepEqual(archiveTool.inputSchema.properties.context.properties.collection.enum,
      ['initial', 'recheck', 'mixed']);
    assert(!names.has('matrix_mq_send'));
    const list = (await call('targets', {})).structuredContent.targets;
    assert.equal(list.length, 7);
    const health = await call('health', {target: {profile: 'td', cluster: 'A'}});
    assert.equal(health.structuredContent.checks.adapter.status, 'ok');
    assert.equal(health.structuredContent.checks.adapter.providerKind, 'shared');
    assert.equal(health.structuredContent.checks.podConnection.status, 'skipped');
    assert.equal(health.structuredContent.checks.environment.evidence.source, 'td_matrix_envs');
    assert(Number.isFinite(health.structuredContent.checks.environment.evidence.durationMs));
    const query = await call('query', {target: {profile: 'wz'}, sql: 'SELECT 1'});
    assert.equal(query.structuredContent.evidence.source, 'wz_matrix_query');
    assert(Number.isFinite(query.structuredContent.evidence.durationMs));
    const manifests = await Promise.all(list.map(({profile}) => call('capabilities', {target: {profile}})));
    for (const {structuredContent} of manifests) {
      assert(structuredContent.tools.some(entry => entry.tool === 'matrix_query' && entry.supported));
      assert(structuredContent.tools.every(entry => names.has(entry.tool)));
    }
    const fygsB = {profile: 'fygs', cluster: 'B'};
    const fygsCapabilities = (await call('capabilities', {target: fygsB})).structuredContent.tools;
    const fygsManifest = (await call('capabilities', {target: {profile: 'fygs'}})).structuredContent;
    assert.deepEqual(fygsManifest.targets.logs.clusters, {A: 'fygs-prd', B: 'fygs-prd-clusterb'});
    assert.equal(fygsManifest.targets.trace.clusters.B, 'fygs-prd-clusterb');
    assert.deepEqual(fygsManifest.targets.mq.clusters, {A: 'fygs-prd'});
    assert(fygsCapabilities.some(entry => entry.tool === 'matrix_logs' && entry.supported));
    assert(fygsCapabilities.some(entry => entry.tool === 'matrix_mq_messages' && !entry.supported));
    for (const operation of fygsPodOperations) {
      assert(fygsCapabilities.some(entry => entry.tool === 'matrix_' + operation && entry.supported));
      const {structuredContent: result} = await call(operation, {
        target: fygsB, appCode: 'fixture-app', podName: 'fixture-app-pod',
      });
      assert.deepEqual(result.target, {...fygsB, envCode: 'fygs-prd-clusterb'});
      assert.equal(result.evidence.source, 'fygs_matrix_' + operation);
      assert.match(result.error.message, /NETWORK_DISABLED_FOR_CONTRACT_TEST/);
    }
    const wrongEnv = await call('logs', {target: {profile: 'hbos', envCode: 'yhyy'}});
    assert.equal(wrongEnv.structuredContent.error.code, 'OUT_OF_SCOPE');
    assert.equal(wrongEnv.structuredContent.evidence.source, 'unified-router');
    // Fuyang routes to the deep incident workflow: even with the offline guard
    // failing before authentication, the evidence names the child tool instead
    // of the unified-router fallback.
    const fygsInvestigation = await call('investigate', {target: fygsB, keyword: 'offline-fixture'});
    assert.equal(fygsInvestigation.structuredContent.evidence.source, 'fygs_matrix_incident_investigate');
    const missing = await call('deployments', {target: {profile: 'hbos'}, appCode: 'hbos-mc'});
    assert.equal(missing.structuredContent.status, 'unsupported');
    const zyPod = await call('logs', {target: {profile: 'zy', cluster: 'A'}, appCode: 'adb-service', podName: 'pod-1'});
    assert.equal(zyPod.structuredContent.error.code, 'INVALID_ARGUMENT');
    assert.equal(zyPod.structuredContent.evidence.source, 'unified-router');
    const archiveIdOf = response => response.content.at(-1).text.split('archiveCallId: ')[1];
    const investigation = await call('investigate', {target: {profile: 'wz'}, keyword: 'offline-fixture'});
    assert.equal(investigation.structuredContent.status, 'partial');
    const [logs] = investigation.structuredContent.data.sources;
    assert.equal(logs.status, 'error');
    assert.deepEqual(investigation.structuredContent.data.plan.steps, ['logs', 'log_stats']);
    assert(Number.isFinite(Date.parse(logs.startedAt)));
    assert(logs.durationMs >= 0);
    const traceInvestigation = await call('investigate', {target: {profile: 'wz'}, traceId: 'trace-fixture'});
    assert.deepEqual(traceInvestigation.structuredContent.data.plan.steps, ['logs', 'trace', 'log_stats']);
    const callIds = [archiveIdOf(investigation), archiveIdOf(missing), archiveIdOf(wrongEnv)];
    assert.equal((await call('diagnosis_archive', {callIds})).structuredContent.error.code, 'ARCHIVE_CONFIRMATION_REQUIRED');
    assert.equal((await call('diagnosis_archive', {confirmation: 'user_confirmed', callIds: ['unknown']}))
      .structuredContent.error.code, 'ARCHIVE_CALL_UNAVAILABLE');
    const keyEvidence = [{callId: callIds[0], finding: 'The log source failed.', impact: 'No absence conclusion.'}];
    const archiveArgs = {confirmation: 'user_confirmed', callIds, context: {collection: 'recheck', keyEvidence}};
    const foreignEvidence = [{...keyEvidence[0], callId: archiveIdOf(traceInvestigation)}];
    assert.equal((await call('diagnosis_archive', {...archiveArgs, context: {...archiveArgs.context, keyEvidence: foreignEvidence}}))
      .structuredContent.error.code, 'ARCHIVE_EVIDENCE_OUT_OF_SCOPE');
    assert.equal((await call('diagnosis_archive', {...archiveArgs, context: {collection: 'unknown'}}))
      .structuredContent.error.code, 'INVALID_ARGUMENT');
    assert.deepEqual(await readdir(directory), []);
    const saved = (await call('diagnosis_archive', archiveArgs)).structuredContent;
    assert.equal(saved.callCount, 3);
    const archive = JSON.parse(await readFile(saved.filePath, 'utf8'));
    assert.equal(archive.schemaVersion, 2);
    assert.deepEqual(archive.context, archiveArgs.context);
    assert.deepEqual(archive.calls.map(entry => entry.callId), [...callIds].reverse());
    assert.deepEqual(archive.calls[0].arguments, {target: {profile: 'hbos', envCode: 'yhyy'}});
    assert.deepEqual(archive.calls[0].result.structuredContent, wrongEnv.structuredContent);
    assert.deepEqual(archive.calls[2].result.structuredContent.data.sources[0], logs);
    assert.deepEqual(archive.calls[2].result.content, []);
    assert.match(investigation.content.at(-1).text, /^archiveCallId: /);
    assert.equal(investigation.content.length, 1);
    assert.equal((await stat(saved.filePath)).mode & 0o777, 0o600);
  } finally {
    await client.close();
    await rm(directory, {recursive: true, force: true});
  }
});

test('error results keep a JSON text block for hosts that render errors from content', {timeout: 12000}, async () => {
  // Regression contract: the Qoder host renders isError results only from
  // content text and ignores structuredContent, so a payload-slimming change
  // that empties content on errors blinds the model (batch-2 incident).
  const entry = fileURLToPath(new URL('../scripts/matrix-unified-server.mjs', import.meta.url));
  const guard = fileURLToPath(new URL('./fixtures/block-network.mjs', import.meta.url));
  const directory = await mkdtemp(path.join(tmpdir(), 'matrix-error-path-'));
  const client = new Client({name: 'matrix-error-path-test', version: '1'});
  try {
    await client.connect(new StdioClientTransport({command: process.execPath, args: [entry], stderr: 'pipe',
      env: {MATRIX_UNIFIED_TEST_PRELOAD: guard, MATRIX_DIAGNOSIS_ARCHIVE_DIR: directory}}));
    const calls = [
      {name: 'matrix_monitor_clusters', arguments: {target: {profile: 'zy'}}},
      {name: 'matrix_query', arguments: {target: {profile: 'td'}, sql: 'SELECT 1'}},
      {name: 'matrix_trace', arguments: {target: {profile: 'yh'}, traceId: 'bad', startTime: '2026-13-99 99:99:99', endTime: '2026-13-99 99:99:99'}},
    ];
    for (const request of calls) {
      const result = await client.callTool(request);
      assert.equal(result.isError, true, `${request.name} should fail`);
      const text = result.content?.[0]?.text;
      assert.ok(text, `${request.name} 的 isError 结果必须带 content text 块`);
      const payload = JSON.parse(text);
      assert.equal(typeof payload.error?.code, 'string', `${request.name} 的 text 必须是含 error.code 的 JSON`);
      assert.equal(typeof payload.error?.message, 'string');
    }
  } finally {
    await client.close();
    await rm(directory, {recursive: true, force: true});
  }
});
