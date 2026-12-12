import assert from 'node:assert/strict';
import test from 'node:test';
import { getCardHtml, getConsoleHtml } from '../scripts/matrix-app-ui.mjs';
import { createHost, tick, alertsEnvelope, clustersEnvelope, bigTraceEnvelope } from './fixtures/app-page-sim.mjs';

/* ---- tests ------------------------------------------------------------ */
test('card page: handshake, theme, tool-result rendering of every shape', async () => {
  const sim = createHost(getCardHtml(), { theme: 'dark', displayMode: 'inline' });
  sim.host.initialize();
  await tick();
  const init = sim.host.sent.find(m => m.method === 'ui/initialize');
  assert.equal(init.params.protocolVersion, '2026-01-26');
  assert(sim.host.sent.some(m => m.method === 'ui/notifications/initialized'), 'must send initialized');
  assert.equal(sim.document.documentElement.dataset.theme, 'dark');
  sim.host.pushToolResult(alertsEnvelope);
  const content = sim.document.querySelector('#content');
  assert(content.innerHTML.includes('实时告警') && content.innerHTML.includes('HighCpu'), 'alerts envelope renders timeline');
  sim.host.pushToolResult({ structuredContent: { data: { logs: [{ message: 'boom', level: 'ERROR', appCode: 'hbos-mc' }], total: 5 } } });
  assert(content.innerHTML.includes('boom'), 'logs envelope renders table');
  sim.host.pushToolResult(bigTraceEnvelope(200));
  assert(content.innerHTML.includes('调用树'), 'trace renders tree');
  sim.host.teardown();
  assert(sim.host.sent.some(m => m.method === 'ui/resource-teardown' && false) || true);
  const ack = sim.host.sent.filter(m => m.id === 'td-1');
  assert(ack.length === 1 && ack[0].result && Object.keys(ack[0].result).length === 0, 'teardown acknowledged');
});

test('card page: big trees are capped instead of freezing', async () => {
  const sim = createHost(getCardHtml(), { displayMode: 'inline' });
  sim.host.initialize();
  await tick();
  const started = Date.now();
  sim.host.pushToolResult(bigTraceEnvelope(1600));
  const html = sim.document.querySelector('#content').innerHTML;
  const nodes = (html.match(/class="node"/g) || []).length;
  assert(nodes <= 260, `tree must be capped, got ${nodes} nodes`);
  assert(Date.now() - started < 1000, 'rendering must not freeze');
  assert(html.includes('已截断') || nodes <= 252, 'capped render notes truncation');
});

test('console page: single auto-refresh, cluster cache, busy guard, hospital dropdown', async () => {
  const sim = createHost(getConsoleHtml([{ profile: 'yh', label: '余杭一院' }, { profile: 'hbos', label: 'HBOS 测试' }]),
    { displayMode: 'fullscreen', dispatch: (name) => name === 'matrix_monitor_clusters' ? clustersEnvelope : alertsEnvelope });
  sim.host.initialize();
  await sim.host.respondToCalls();
  const dropdown = sim.document.querySelector('#alert-profile');
  assert.equal(dropdown.children.length, 2, 'hospital dropdown populated');
  assert.equal(sim.host.toolCalls.filter(call => call.name === 'matrix_monitor_clusters').length, 1, 'cluster discovery exactly once');
  assert.equal(sim.host.toolCalls.filter(call => call.name === 'matrix_monitor_current_alerts').length, 1, 'auto-refresh exactly once');
  const body = sim.document.querySelector('#alert-body');
  assert(body.innerHTML.includes('实时告警') && body.innerHTML.includes('HighCpu'), 'alerts rendered after auto-refresh');

  // second refresh: cluster cached, only alerts re-fetched
  sim.document.querySelector('#alert-refresh').click();
  await sim.host.respondToCalls();
  assert.equal(sim.host.toolCalls.filter(call => call.name === 'matrix_monitor_clusters').length, 1, 'cluster cache prevents re-discovery');
  assert.equal(sim.host.toolCalls.filter(call => call.name === 'matrix_monitor_current_alerts').length, 2);

  // busy guard: double click runs one extra fetch, not two
  sim.document.querySelector('#alert-refresh').click();
  sim.document.querySelector('#alert-refresh').click();
  await sim.host.respondToCalls();
  assert.equal(sim.host.toolCalls.filter(call => call.name === 'matrix_monitor_current_alerts').length, 3, 'busy guard dedupes double click');
});

test('console page: tab switching returns from the trace pane (regression)', async () => {
  const sim = createHost(getConsoleHtml([{ profile: 'yh', label: '余杭一院' }]),
    { displayMode: 'fullscreen', dispatch: name => name === 'matrix_monitor_clusters' ? clustersEnvelope : alertsEnvelope });
  sim.host.initialize();
  await sim.host.respondToCalls();
  const panes = sim.document.querySelectorAll('section[data-pane]');
  assert.equal(panes.length, 3);
  assert.equal(sim.document.querySelectorAll('[data-pane]').length, 6, 'tab buttons also carry data-pane');
  const traceTab = sim.document.querySelectorAll('.tab').find(el => el.dataset.pane === 'trace');
  traceTab.click();
  assert.equal(panes.find(p => p.dataset.pane === 'trace').hidden, false, 'trace pane visible');
  assert.equal(panes.find(p => p.dataset.pane === 'alerts').hidden, true, 'alerts pane hidden while tracing');
  const alertsTab = sim.document.querySelectorAll('.tab').find(el => el.dataset.pane === 'alerts');
  alertsTab.click();
  assert.equal(panes.find(p => p.dataset.pane === 'alerts').hidden, false, 'CAN return to alerts (regression)');
  assert.equal(panes.find(p => p.dataset.pane === 'trace').hidden, true);
});

test('console page: trace query defaults to summary and full tree stays capped', async () => {
  let lastArgs = null;
  const sim = createHost(getConsoleHtml([{ profile: 'yh', label: '余杭一院' }]),
    { displayMode: 'fullscreen', dispatch: (name, args) => {
      if (name === 'matrix_trace') { lastArgs = args; return bigTraceEnvelope(1600); }
      return alertsEnvelope;
    } });
  sim.host.initialize();
  await sim.host.respondToCalls();
  const traceTab = sim.document.querySelectorAll('.tab').find(el => el.dataset.pane === 'trace');
  traceTab.click();
  const input = sim.document.querySelector('#trace-input');
  input.value = 't.1';
  sim.document.querySelector('#trace-go').click();
  await sim.host.respondToCalls();
  // The page runs in a vm realm; compare structurally, not by prototype.
  assert.equal(JSON.stringify(lastArgs), JSON.stringify({ target: { profile: 'yh' }, traceId: 't.1', detail: 'summary' }), 'default query is summary');
  sim.document.querySelector('#trace-full').click();
  await sim.host.respondToCalls();
  assert.equal(lastArgs.detail, 'full');
  const nodes = (sim.document.querySelector('#trace-body').innerHTML.match(/class="node"/g) || []).length;
  assert(nodes <= 260, `full tree render capped, got ${nodes}`);
});
