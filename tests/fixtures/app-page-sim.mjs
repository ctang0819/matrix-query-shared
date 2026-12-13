// Simulated MCP Apps host + minimal DOM for running the real page scripts.
// Used by matrix-app-sim.test.mjs; import createHost to drive a page.

import assert from 'node:assert/strict';
import vm from 'node:vm';

/* ---- minimal DOM ------------------------------------------------------ */
const VOID_TAGS = new Set(['meta', 'link', 'input', 'br', 'img', 'hr']);

class MiniElement {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.id = attrs.id || '';
    this._classes = new Set((attrs.class || '').split(/\s+/).filter(Boolean));
    this.dataset = {};
    this.attributes = {};
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = value;
      else this.attributes[key] = value;
    }
    this.children = [];
    this.parent = null;
    this.listeners = {};
    this.value = attrs.value ?? '';
    this.disabled = false;
    this.hidden = false;
    this.textContent = '';
  }
  get classList() {
    const self = this;
    const setHidden = on => { if (on) self.hidden = true; };
    return {
      add: c => { self._classes.add(c); setHidden(c === 'hidden'); },
      remove: c => { self._classes.delete(c); if (c === 'hidden') self.hidden = false; },
      contains: c => self._classes.has(c),
      toggle: (c, force) => { const on = force === undefined ? !self._classes.has(c) : force; on ? self._classes.add(c) : self._classes.delete(c); if (c === 'hidden') self.hidden = on; return on; },
    };
  }
  set innerHTML(html) {
    this._html = html;
    this.children = parseFragment(html, this);
    // A real select auto-selects its first option once options are present.
    if (this.tagName === 'SELECT' && !this.value) {
      const first = this.children.find(child => child.tagName === 'OPTION');
      if (first) this.value = first.value;
    }
  }
  get innerHTML() { return this._html ?? this.children.map(c => c.textContent).join(''); }
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  getBoundingClientRect() { return { height: 120, width: 600 }; }
  matches(selector) { return this.matchTokens(selector.split(/(?=\[|\.|#)/).filter(Boolean)); }
  matchTokens(tokens) { return tokens.every(token => this.matchSimple(token.trim())); }
  matchSimple(selector) {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this._classes.has(selector.slice(1));
    if (selector.startsWith('[')) {
      const match = selector.match(/^\[([\w-]+)(?:="?([^"\]]*)"?)?\]$/);
      if (!match) return false;
      const key = match[1];
      const value = match[2];
      const actual = key === 'id' ? this.id : key.startsWith('data-')
        ? this.dataset[key.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())]
        : this.attributes[key];
      return value === undefined ? actual !== undefined : actual === value;
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }
  closest(selector) {
    let node = this;
    while (node) { if (node.matches && node.matches(selector)) return node; node = node.parent; }
    return null;
  }
  addEventListener(type, handler) { (this.listeners[type] ??= []).push(handler); }
  removeEventListener(type, handler) { this.listeners[type] = (this.listeners[type] || []).filter(h => h !== handler); }
  dispatch(type, event = {}) {
    let node = this;
    event.target = this;
    event.type = type;
    while (node) {
      for (const handler of node.listeners[type] || []) handler(event);
      node = node.parent;
    }
  }
  click() { this.dispatch('click'); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector) {
    const results = [];
    const walk = node => { for (const child of node.children || []) { if (child.matches && child.matches(selector)) results.push(child); walk(child); } };
    walk(this);
    return results;
  }
}

function parseAttrs(raw) {
  const attrs = {};
  for (const match of raw.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[match[1]] = match[2] ?? '';
  return attrs;
}

function parseFragment(html, parent) {
  const root = { children: [] };
  const stack = [root];
  const withoutBlocks = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
  let current = root;
  for (const match of withoutBlocks.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>/g)) {
    const [, closing, tag, rawAttrs] = match;
    if (['script', 'style'].includes(tag.toLowerCase())) continue;
    if (closing) { stack.pop(); current = stack[stack.length - 1]; continue; }
    const element = new MiniElement(tag.toLowerCase(), parseAttrs(rawAttrs || ''));
    element.parent = current === root ? parent : current;
    (current === root ? root.children : current.children).push(element);
    if (!VOID_TAGS.has(tag.toLowerCase())) { stack.push(element); current = element; }
  }
  return root.children;
}

function buildDocument(html) {
  const htmlElement = new MiniElement('html');
  const bodyMatch = html.match(/<body>([\s\S]*)<\/body>/);
  const body = new MiniElement('body');
  body.parent = htmlElement;
  body.children = parseFragment(bodyMatch ? bodyMatch[1] : '', body);
  htmlElement.children = [body];
  htmlElement.documentElement = htmlElement;
  return { htmlElement, body };
}

/* ---- host simulator --------------------------------------------------- */
export function createHost(html, { theme = 'dark', displayMode = 'inline', dispatch } = {}) {
  const { htmlElement, body } = buildDocument(html);
  const fakeParent = { postMessage: message => sent.push(message) };
  const sent = [];
  const toolCalls = [];
  let pageListener = null;
  const timers = new Set();
  const intervals = new Map();
  let intervalSeq = 0;
  const setTimeoutPatched = (handler, timeout, ...rest) => {
    const timer = setTimeout(handler, timeout, ...rest);
    timer.unref?.();
    timers.add(timer);
    return timer;
  };
  const setIntervalPatched = (handler, timeout) => {
    const id = `iv-${++intervalSeq}`;
    intervals.set(id, handler);
    return id;
  };
  const clearIntervalPatched = id => intervals.delete(id);
  const windowShim = {
    parent: fakeParent,
    addEventListener: (type, handler) => { if (type === 'message') pageListener = handler; else (htmlElement.listeners[type] ??= []).push(handler); },
    removeEventListener: (type, handler) => { if (type === 'message' && pageListener === handler) pageListener = null; },
    postMessage: message => sent.push(message),
  };
  const document = {
    documentElement: htmlElement,
    body,
    addEventListener: (type, handler) => (body.listeners[type] ??= []).push(handler),
    removeEventListener: (type, handler) => { body.listeners[type] = (body.listeners[type] || []).filter(h => h !== handler); },
    querySelector: selector => htmlElement.querySelector(selector) ?? null,
    querySelectorAll: selector => htmlElement.querySelectorAll(selector),
  };
  const sandbox = {
    window: windowShim, document,
    performance: { now: () => Number(process.hrtime.bigint() / 100000n) },
    setTimeout: setTimeoutPatched, clearTimeout, setInterval: setIntervalPatched, clearInterval: clearIntervalPatched,
    Date, JSON, Math, Number, Boolean, Array, Object, String, Promise,
    console: { error: () => {}, warn: () => {}, log: () => {} },
  };
  sandbox.window.document = document;
  sandbox.window.setTimeout = setTimeoutPatched;
  sandbox.window.setInterval = setIntervalPatched;
  sandbox.window.clearInterval = clearIntervalPatched;
  sandbox.__fireInterval = id => { const handler = intervals.get(id); if (handler) handler(); };
  sandbox.window.removeEventListener = windowShim.removeEventListener;
  sandbox.window.addEventListener = windowShim.addEventListener;
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1])[0];
  assert.ok(script, 'page must contain an inline script');
  vm.runInNewContext(script, sandbox, { filename: 'app-page.js' });
  assert.ok(pageListener, 'page must register a message listener');
  const deliver = message => pageListener({ source: fakeParent, data: { jsonrpc: '2.0', ...message } });
  const host = {
    sent, toolCalls,
    reply: (id, result) => deliver({ id, result }),
    initialize() {
      const request = sent.find(m => m.method === 'ui/initialize');
      assert.ok(request, 'page must post ui/initialize');
      deliver({ id: request.id, result: {
        protocolVersion: '2026-01-26',
        hostCapabilities: { serverTools: true, message: {} },
        hostContext: { theme, displayMode },
      }});
    },
    pushToolResult(result) { deliver({ method: 'ui/notifications/tool-result', params: result }); },
    async respondToCalls() {
      // Multi-pass drain: the page may post follow-up calls from microtasks,
      // so keep answering until a full tick passes with nothing pending.
      for (let round = 0; round < 20; round++) {
        let answered = 0;
        for (;;) {
          const pending = sent.find(message => message.method === 'tools/call' && !message.__answered);
          if (!pending) break;
          pending.__answered = true;
          toolCalls.push(pending.params);
          const result = dispatch(pending.params.name, pending.params.arguments ?? {});
          deliver({ id: pending.id, result });
          answered++;
          await tick();
        }
        if (!answered) await tick();
      }
    },
    teardown() { deliver({ id: 'td-1', method: 'ui/resource-teardown', params: {} }); },
  };
  return { host, document: sandbox.document, windowShim, sandbox, flush: () => tick() };
}

export const tick = () => new Promise(resolve => setImmediate(resolve));

/* ---- canned results --------------------------------------------------- */
export const alertsEnvelope = { structuredContent: { status: 'ok', data: { alerts: [
  { alertname: 'HighCpu', state: 'firing', level: '3', alertTime: '2026-12-12 10:00:00', description: 'cpu>90%', appCode: 'hbos-gw', labels: { appCode: 'hbos-gw' } },
  { alertname: 'SQLTimeout', state: 'firing', level: '2', alertTime: '2026-12-12 10:05:00', description: 'timeout', labels: {} },
] } } };
export const clustersEnvelope = { structuredContent: { clusters: [{ id: 1, clusterName: '余杭一院' }] } };
export function bigTraceEnvelope(spans = 1600) {
  const trace = { serviceCode: 'root', startTime: 0, endTime: spans, isError: false };
  let node = trace;
  for (let i = 0; i < spans; i++) {
    const child = { serviceCode: 'svc' + i, endpointName: 'ep' + i, startTime: i, endTime: i + 1, isError: i % 50 === 0 };
    node.children = [child];
    node = child;
  }
  return { structuredContent: { traceId: 't.1', found: true, trace } };
}

