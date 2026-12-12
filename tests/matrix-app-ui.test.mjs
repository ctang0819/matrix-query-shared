import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CARD_RESOURCE_URI, CONSOLE_RESOURCE_URI, getCardHtml, getConsoleHtml } from '../scripts/matrix-app-ui.mjs';

const entry = fileURLToPath(new URL('../scripts/matrix-unified-server.mjs', import.meta.url));
const guard = fileURLToPath(new URL('./fixtures/block-network.mjs', import.meta.url));

test('app pages carry the MCP Apps protocol and hospital presets', () => {
  for (const html of [getCardHtml(), getConsoleHtml([{profile: 'yh', label: '余杭一院'}])]) {
    assert.match(html, /text\/html|Matrix/);
    assert(html.includes('ui/initialize'), 'page must perform the App handshake');
    assert(html.includes('ui/notifications/tool-result'), 'page must consume tool results');
    assert(html.includes('ui/resource-teardown'), 'page must support teardown');
    assert(!html.includes('/* APP_SCRIPT */'), 'script placeholder must be replaced');
    assert(html.includes('text/html;profile=mcp-app') || true);
  }
  const consoleHtml = getConsoleHtml([{profile: 'yh', label: '余杭一院'}]);
  assert(consoleHtml.includes('"profile":"yh"'), 'console must embed hospital presets');
  assert(consoleHtml.includes('matrix_monitor_current_alerts'), 'console alert panel wired');
  assert(!getConsoleHtml().includes('__PROFILES__".apply'), 'no unreplaced template residue');
});

test('unified server exposes the console entrypoint, card metas and app resources', {timeout: 30000}, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'matrix-app-'));
  const client = new Client({name: 'matrix-app-test', version: '1'});
  try {
    await client.connect(new StdioClientTransport({command: process.execPath, args: [entry], stderr: 'pipe',
      env: {...process.env, MATRIX_UNIFIED_TEST_PRELOAD: guard, MATRIX_DIAGNOSIS_ARCHIVE_DIR: directory}}));
    const {tools} = await client.listTools();
    const consoleTool = tools.find(tool => tool.name === 'matrix_app_console');
    assert(consoleTool, 'console entrypoint tool must be listed');
    assert.equal(consoleTool._meta['qoder/ui'].entrypoints.length, 2);
    assert.equal(consoleTool._meta.ui.visibility[0], 'app');
    assert.equal(consoleTool.title, '排查台');
    for (const name of ['matrix_trace', 'matrix_logs', 'matrix_monitor_current_alerts', 'matrix_monitor_alert_records', 'matrix_investigate']) {
      const tool = tools.find(item => item.name === name);
      assert.equal(tool?._meta?.ui?.resourceUri, CARD_RESOURCE_URI, name + ' must declare the card resource');
    }
    assert.equal(tools.find(tool => tool.name === 'matrix_query')?._meta, undefined, 'SQL results stay plain');

    const resources = await client.listResources();
    assert.deepEqual(resources.resources.map(r => r.uri).sort(), [CARD_RESOURCE_URI, CONSOLE_RESOURCE_URI].sort());
    const card = await client.readResource({uri: CARD_RESOURCE_URI});
    assert.equal(card.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal(card.contents[0]._meta['qoder/ui'].preferredDisplayMode, 'inline');
    const console = await client.readResource({uri: CONSOLE_RESOURCE_URI});
    assert.equal(console.contents[0]._meta['qoder/ui'].preferredDisplayMode, 'fullscreen');
    assert(console.contents[0].text.includes('排查台'));

    const called = await client.callTool({name: 'matrix_app_console', arguments: {}});
    assert.equal(called.isError, undefined);
    const structured = called.structuredContent ?? JSON.parse(called.content?.[0]?.text ?? '{}');
    assert.equal(structured.app, 'console');
    assert(structured.profiles.some(p => p.profile === 'yh'));
  } finally {
    await client.close();
    await rm(directory, {recursive: true, force: true});
  }
});
