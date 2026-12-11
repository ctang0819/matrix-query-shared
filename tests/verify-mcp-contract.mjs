// Starts the seven configured entrypoints, lists tools and calls only capabilities.
// A preload blocks network and subprocess transport in every server process.
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cacheRoot = path.resolve(root, '../plugins/cache');
const guard = path.join(root, 'tests/fixtures/block-network.mjs');
const entrypoints = [
  ['zy', path.join(root, 'scripts/launch.mjs'), ['zy'], root],
  ['hbos', path.join(root, 'scripts/launch.mjs'), ['hbos'], root],
  ['fygs', path.join(root, 'scripts/launch.mjs'), ['fygs'], root],
  ['td', path.join(root, 'scripts/launch.mjs'), ['td'], root],
  ['yh', path.join(root, 'scripts/launch.mjs'), ['yh'], root],
  ['hnxk', 'scripts/matrix-mcp-server.mjs', [], path.join(cacheRoot, 'personal/matrix-query-hnxk/0.1.1')],
  ['wz', 'scripts/matrix-mcp-server.mjs', [], path.join(cacheRoot, 'personal/matrix-query-wz/0.1.0+codex.20260711140328')],
];

for (const [prefix, script, args, cwd] of entrypoints) {
  await access(cwd);
  const client = new Client({ name: 'matrix-contract-check', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', guard, script, ...args], cwd, stderr: 'pipe' });
  // Timeout always closes this test-owned process and leaves existing servers alone.
  const timer = setTimeout(() => { void transport.close(); }, 15000);
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = new Set(tools.map(tool => tool.name));
    for (const suffix of ['capabilities', 'query', 'inspect_table', 'find_tables', 'diagnosis_archive']) assert(names.has(`${prefix}_matrix_${suffix}`), `${prefix}: missing ${suffix}`);
    const result = await client.callTool({ name: `${prefix}_matrix_capabilities`, arguments: {} });
    assert(!result.isError, `${prefix}: capability tool failed`);
    const manifest = result.structuredContent;
    assert(manifest && typeof manifest === 'object', `${prefix}: missing structured capability result`);
    for (const workflowItem of Object.values(manifest.workflows || {}).flat()) {
      const tool = typeof workflowItem === 'string' ? workflowItem : workflowItem?.tool;
      assert(names.has(tool), `${prefix}: workflow references unavailable ${tool}`);
    }
    for (const route of manifest.routes || []) {
      const schema = tools.find(tool => tool.name === route.tool)?.inputSchema;
      assert(schema, `${prefix}: route references unavailable ${route.tool}`);
      for (const argument of route.requiredArguments || []) {
        assert(Object.hasOwn(schema.properties || {}, argument), `${route.tool}: route references unknown parameter ${argument}`);
      }
      for (const argument of schema.required || []) {
        assert(route.requiredArguments?.includes(argument), `${route.tool}: route omits required parameter ${argument}`);
      }
      for (const [argument, value] of Object.entries(route.suggestedArguments || {})) {
        const property = schema.properties?.[argument];
        assert(property && (!property.enum || property.enum.includes(value)), `${route.tool}: invalid default suggestion for ${argument}`);
      }
    }
    const inspection = tools.find(tool => tool.name === `${prefix}_matrix_inspect_table`);
    assert(inspection.inputSchema.required.includes('keyword'));
    const query = tools.find(tool => tool.name === `${prefix}_matrix_query`);
    assert(query.inputSchema.required.includes('sql'));
    assert.equal(names.has(`${prefix}_matrix_incident_investigate`), prefix === 'yh');
    if (prefix === 'yh') {
      const incident = tools.find(tool => tool.name === 'yh_matrix_incident_investigate');
      assert.equal(incident.annotations.readOnlyHint, true);
      assert(manifest.capabilities.includes('incident_investigation'));
      const invalid = await client.callTool({ name: incident.name, arguments: {} });
      assert.equal(invalid.structuredContent.error.code, 'INCIDENT_SCOPE_REQUIRED');
    }
    if (prefix === 'fygs') {
      assert.equal(manifest.targets.trace.clusters.B, 'fygs-prd-clusterb');
      assert.equal(manifest.targets.logs.clusters.B, 'fygs-prd-clusterb');
      assert.deepEqual(manifest.targets.mq.clusters, {A: 'fygs-prd'});
    }
    if (prefix === 'wz') assert.equal(manifest.targets.logs.clusters.B, 'wzyy-prd-clusterb');
    if (prefix === 'hnxk') assert.equal(manifest.targets.logs.clusters.B, 'hnxk-clusterb');
    if (prefix === 'td') assert.equal(manifest.targets.mq.clusters.B, 'middleware-clusterb');
    // Emit no profile values, results, environment secrets or stderr.
    console.log(JSON.stringify({ prefix, toolCount: tools.length, recommendedToolsExist: true, schemasValid: true, offline: true }));
  } finally {
    clearTimeout(timer);
    await client.close();
    await transport.close();
  }
}
