// MCP Apps pages for the matrix-query unified server.
// Two resources:
//   ui://matrix-query/card.html     — inline renderer for model-called tools
//   ui://matrix-query/console.html  — global/thread 排查台 (fullscreen)
// Rendering helpers live in real module scope (unit-testable) and are injected
// into the page script via Function.prototype.toString(); the page itself is
// self-contained HTML with no CDN and no build step.

export const CARD_RESOURCE_URI = 'ui://matrix-query/card.html';
export const CONSOLE_RESOURCE_URI = 'ui://matrix-query/console.html';

/* ---- pure renderers (also injected into the page) --------------------- */

export function escapeHtml(v) { return String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
export function esc(v) { return escapeHtml(v); }
export function fmtMs(v) { return v == null ? "—" : (Number(v) >= 1000 ? (Number(v) / 1000).toFixed(2) + "s" : Math.round(Number(v)) + "ms"); }
export function unwrapEnvelope(result) {
  const data = result.structuredContent ?? result.data ?? {};
  return (data.data && typeof data.data === "object" && !Array.isArray(data.data)) ? data.data : data;
}
export function extractText(result) {
  const block = (result.content || []).find(item => item.type === "text");
  return block ? block.text.slice(0, 300) : "未知错误";
}
export function renderError(message) {
  return '<div class="panel"><span class="chip err">查询失败</span> ' + escapeHtml(message) + "</div>";
}
export function renderTraceTree(node, depth, total, out, budget = {count: 0, limit: 250}) {
  if (!node || depth > 40) return;
  budget.count++;
  if (budget.count > budget.limit) {
    if (budget.count === budget.limit + 1) out.push('<div class="node muted">…调用树过大，已截断渲染；完整数据见对话。</div>');
    return;
  }
  const dur = Math.max(0, (Number(node.endTime) || 0) - (Number(node.startTime) || 0));
  const pct = total > 0 ? Math.min(100, Math.round(dur / total * 100)) : 0;
  out.push('<div class="node"><div class="head">' +
    '<span class="svc">' + esc(node.serviceCode || "?") + "</span>" +
    '<span class="ep">' + esc(node.endpointName || "") + "</span>" +
    (node.isError ? '<span class="chip err">错误</span>' : "") +
    '<span class="ms">' + fmtMs(dur) + "</span>" +
    '<span class="bar' + (node.isError ? " err" : "") + '" style="flex:1;max-width:180px"><i style="width:' + pct + '%"></i></span>' +
    "</div>");
  for (const child of node.children || []) renderTraceTree(child, depth + 1, total, out, budget);
  out.push("</div>");
}
export function renderTrace(result) {
  const data = unwrapEnvelope(result);
  const parts = [];
  const header = '<div class="panel"><span class="chip">' + esc(data.target?.envCode || "") + (data.target?.cluster ? " / " + esc(data.target.cluster) : "") + "</span>" +
    '<span class="chip">traceId</span> <span class="generic" style="display:inline">' + esc(data.traceId || "") + "</span>" +
    (data.found === false ? '<span class="chip err">未找到链路</span>' : "") + "</div>";
  if (data.summary) {
    const s = data.summary;
    parts.push('<div class="panel"><b>摘要</b> <span class="chip">spans ' + s.spanCount + "</span>" +
      '<span class="chip ' + (s.errorSpanCount ? "err" : "") + '">错误 ' + (s.errorSpanCount ?? 0) + "</span>" +
      '<span class="chip">服务 ' + s.serviceCount + "</span>" +
      '<span class="chip">观察窗 ' + fmtMs(s.observedWindowMs) + "</span>");
    if (Array.isArray(s.errorSpans) && s.errorSpans.length) {
      parts.push("<h2>错误 spans</h2><table><tr><th>服务</th><th>端点</th><th>耗时</th></tr>");
      for (const span of s.errorSpans.slice(0, 8)) {
        parts.push("<tr" + (span.isError ? ' class="err"' : "") + "><td>" + esc(span.serviceCode) + "</td><td>" + esc(span.endpointName) + "</td><td>" + fmtMs(span.durationMs) + "</td></tr>");
      }
      parts.push("</table>");
      if (s.omitted?.errorSpans) parts.push('<p class="muted">另有 ' + s.omitted.errorSpans + " 条错误未展示。</p>");
    }
    parts.push("</div>");
  }
  if (data.found !== false && data.trace) {
    const total = Math.max(1, (Number(data.trace.endTime) || 0) - (Number(data.trace.startTime) || 0));
    const tree = [];
    renderTraceTree(data.trace, 0, total, tree, {count: 0, limit: result.__treeLimit ?? 250});
    parts.push('<div class="panel"><b>' + esc(data.trace.serviceCode || "") + "</b> <span class='muted'>调用树（耗时条为占全程比例）</span><div class='tree'>" + tree.join("") + "</div></div>");
  }
  return header + parts.join("");
}
export function renderLogs(result) {
  const data = unwrapEnvelope(result);
  const rows = Array.isArray(data.logs) ? data.logs : [];
  if (!rows.length) return '<div class="panel"><span class="chip">无日志行</span> 检查时间窗、筛选条件或日志库；coverage 说明见对话。</div>';
  const keys = ["timestamp", "@timestamp", "time", "level", "appCode", "podName", "message"].filter(k => rows.some(r => r && r[k] !== undefined));
  let html = '<div class="panel"><span class="chip">返回 ' + rows.length + " 条</span>" +
    (data.total != null ? '<span class="chip">命中 ' + data.total + "</span>" : "") +
    (data.coverage?.hasMore ? '<span class="chip warn">有更多（用 offset 续页）</span>' : "") +
    (data.coverage?.nextWindows?.length ? '<span class="chip warn">后端截断，建议拆窗</span>' : "") +
    "<table><tr>" + keys.map(k => "<th>" + esc(k) + "</th>").join("") + "</tr>";
  for (const row of rows.slice(0, 200)) {
    const level = String(row.level || "").toLowerCase();
    html += "<tr" + (level === "error" || level === "warn" ? ' class="err"' : "") + ">" +
      keys.map(k => "<td>" + esc(k === "message" ? String(row[k] ?? "").slice(0, 400) : row[k]) + "</td>").join("") + "</tr>";
  }
  html += "</table>" + (rows.length > 200 ? '<p class="muted">仅渲染前 200 行，完整数据以对话为准。</p>' : "") + "</div>";
  return html;
}
export function alertKey(a) {
  return (a.alertname || a.alertName || "") + "|" + (a.appCode || "") + "|" + (a.alertTime || a.startTime || "");
}
export function renderAlerts(result, seen = null) {
  const data = unwrapEnvelope(result);
  const alerts = Array.isArray(data.alerts) ? data.alerts : Array.isArray(data.records) ? data.records : [];
  if (!alerts.length) return '<div class="panel"><span class="chip ok">当前无告警</span> 空结果不代表没有历史告警。</div>';
  const isRecords = Array.isArray(data.records);
  let html = '<div class="panel"><span class="chip">' + alerts.length + " 条" + (isRecords ? "历史记录" : "实时告警") + "</span></div>";
  for (const a of alerts.slice(0, 60)) {
    const isNew = seen && seen.active && !seen.set.has(alertKey(a));
    const labels = a.labels ? Object.entries(a.labels).slice(0, 6).map(([k, v]) => '<span class="chip">' + esc(k) + "=" + esc(v) + "</span>").join("") : "";
    const traceBtn = a.traceId ? ' <button class="ask-trace" data-trace="' + esc(a.traceId) + '" data-name="' + esc(a.alertName || a.alertname || "") + '">追问此 traceId</button>' : "";
    html += '<div class="alert-item"><div class="name">' + esc(a.alertName || a.alertname || "?") +
      ' <span class="chip ' + (String(a.status || a.state || "") === "resolved" ? "ok" : "warn") + '">' + esc(a.status || a.state || "") + "</span>" +
      (a.level ? '<span class="chip">L' + esc(a.level) + "</span>" : "") +
      (isNew ? '<span class="chip err">新</span>' : "") + "</div>" +
      '<div class="desc">' + esc(a.message || a.description || "") + "</div>" +
      '<div class="when">' + esc(a.startTime || a.alertTime || "") + (a.endTime ? " → " + esc(a.endTime) : "") +
      (a.appCode ? " · " + esc(a.appCode) : "") + (a.envCode ? " · " + esc(a.envCode) : "") + "</div>" +
      (labels ? "<div>" + labels + "</div>" : "") + traceBtn + "</div>";
  }
  return html;
}
export function renderHistogram(result) {
  const data = unwrapEnvelope(result);
  const buckets = Array.isArray(data.histogram?.buckets) ? data.histogram.buckets : [];
  const groups = Array.isArray(data.groups?.buckets) ? data.groups.buckets : [];
  const maxCount = Math.max(1, ...buckets.map(b => Number(b.count) || 0));
  let html = '<div class="panel"><span class="chip">错误总数 ' + (data.total ?? "?") + "</span>" +
    '<span class="chip">窗口 ' + fmtMs(data.intervalSeconds) + "</span></div>";
  if (buckets.length) {
    html += '<div class="panel">';
    for (const b of buckets.slice(-30)) {
      const count = Number(b.count) || 0;
      const pct = Math.round(count / maxCount * 100);
      const label = new Date(Number(b.key) || Date.parse(b.key)).toLocaleTimeString("zh-CN", { hour12: false });
      html += '<div class="row" style="margin-bottom:3px"><span class="muted" style="width:84px;flex:none">' + esc(label) + '</span><span class="bar" style="flex:1"><i style="width:' + pct + '%;background:var(--error)"></i></span><span style="width:56px;text-align:right">' + count + "</span></div>";
    }
    html += "</div>";
  }
  if (groups.length) {
    html += '<div class="panel">' + groups.slice(0, 8).map(g => '<span class="chip">' + esc(g.key) + ": " + g.count + "</span>").join("") + "</div>";
  }
  return html;
}
export function renderGeneric(result) {
  const data = unwrapEnvelope(result);
  if (result.isError || data.error) return renderError((data.error && data.error.message) || extractText(result));
  const scalars = Object.entries(data).filter(([, v]) => v == null || ["string", "number", "boolean"].includes(typeof v)).slice(0, 12);
  const counts = Object.entries(data).filter(([, v]) => Array.isArray(v));
  let html = '<div class="panel">';
  for (const [k, v] of scalars) html += '<div><span class="muted">' + esc(k) + ":</span> " + esc(v) + "</div>";
  for (const [k, v] of counts.slice(0, 4)) html += '<div><span class="muted">' + esc(k) + ":</span> " + v.length + " 条</div>";
  html += "</div><details class='panel'><summary class='muted' style='cursor:pointer'>完整数据</summary><div class='generic'>" + esc(JSON.stringify(data, null, 1).slice(0, 20000)) + "</div></details>";
  return html;
}
export function renderResult(result) {
  if (result.isError) return renderError(extractText(result));
  const data = unwrapEnvelope(result);
  if (data.trace || data.summary?.spanCount != null || data.traceId) return renderTrace(result);
  if (Array.isArray(data.logs)) return renderLogs(result);
  if (Array.isArray(data.alerts) || Array.isArray(data.records)) return renderAlerts(result);
  return renderGeneric(result);
}

/* ---- page script (template; renderers injected via toString) ---------- */

const STYLE = `
:root { color-scheme: light; --bg:#f7f8fa; --surface:#fff; --text:#1f2329; --muted:#646a73; --line:#e5e6eb;
  --accent:#165dff; --tint:#f0f5ff; --error:#f53f3f; --error-bg:#ffece8; --ok:#00b42a; --warn:#ff7d00; --chip:#f2f3f5; }
:root[data-theme="dark"] { color-scheme: dark; --bg:#17171a; --surface:#232326; --text:#f2f3f5; --muted:#9fa3a8; --line:#3d3f43;
  --accent:#5b8ff9; --tint:#1d2b4d; --error:#ff8f8f; --error-bg:#3a2224; --ok:#5edc9d; --warn:#ffa940; --chip:#2c2e33; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 13px/1.55 -apple-system, "PingFang SC", "Segoe UI", sans-serif; }
main { padding: 14px 16px; }
h1 { font-size: 15px; margin: 0 0 10px; }
h2 { font-size: 13px; margin: 18px 0 8px; }
.muted { color: var(--muted); }
.panel { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; margin-bottom: 12px; }
.chip { display: inline-block; background: var(--chip); border-radius: 10px; padding: 1px 9px; font-size: 11px; margin: 1px 4px 1px 0; }
.chip.err { background: var(--error-bg); color: var(--error); }
.chip.ok { color: var(--ok); }
.chip.warn { color: var(--warn); }
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th { text-align: left; color: var(--muted); font-weight: 500; border-bottom: 1px solid var(--line); padding: 4px 8px 4px 0; }
td { padding: 5px 8px 5px 0; border-bottom: 1px solid var(--line); vertical-align: top; word-break: break-all; }
tr.err td { background: color-mix(in srgb, var(--error-bg) 45%, transparent); }
.bar { height: 6px; background: var(--tint); border-radius: 3px; min-width: 24px; }
.bar > i { display: block; height: 100%; border-radius: 3px; background: var(--accent); }
.bar.err > i { background: var(--error); }
button { padding: 5px 12px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--text); font: inherit; font-size: 12px; cursor: pointer; }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
input, select { padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--text); font: inherit; font-size: 12px; }
.row { display: flex; gap: 8px; flex-wrap: wrap; align-items: flex-end; margin-bottom: 10px; }
.field { display: flex; flex-direction: column; gap: 3px; }
.field label { font-size: 11px; color: var(--muted); }
#status { min-height: 18px; font-size: 12px; color: var(--muted); margin: 8px 0; }
#status[data-error="true"] { color: var(--error); }
.tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin-bottom: 12px; }
.tab { padding: 7px 14px; cursor: pointer; border: none; background: none; color: var(--muted); border-bottom: 2px solid transparent; border-radius: 0; font-size: 13px; }
.tab.active { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
.tree .node { padding: 3px 0; border-left: 2px solid var(--line); margin-left: 2px; padding-left: 10px; }
.tree .head { display: flex; gap: 8px; align-items: baseline; }
.tree .svc { font-weight: 600; white-space: nowrap; }
.tree .ep { color: var(--muted); word-break: break-all; }
.tree .ms { font-variant-numeric: tabular-nums; white-space: nowrap; }
.alert-item { border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px; margin-bottom: 8px; }
.alert-item .name { font-weight: 600; }
.alert-item .desc { color: var(--muted); font-size: 12px; margin-top: 2px; word-break: break-all; }
.alert-item .when { font-size: 11px; color: var(--muted); }
.generic { font-family: ui-monospace, Menlo, monospace; font-size: 11px; white-space: pre-wrap; word-break: break-all; }
.hidden { display: none; }
`;

const pageScript = `
const mode = __MODE__;
const pending = new Map();
let sequence = 0, ready = false, closed = false, context = {};
const send = message => window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
const $ = sel => document.querySelector(sel);
function report(text, error = false) { const el = $("#status"); if (el) { el.textContent = text; el.dataset.error = String(error); } }
function request(method, params) {
  if (closed || pending.size >= 8) return Promise.reject(new Error("应用不可用，请重新打开。"));
  const id = "mq-" + ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("请求超时，请重试。")); }, 60000);
    pending.set(id, { resolve, reject, timer });
    try { send({ id, method, params }); } catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
  });
}
function size() {
  if (!closed && context.displayMode === "inline") {
    send({ method: "ui/notifications/size-changed", params: { height: Math.ceil(document.body.getBoundingClientRect().height) } });
  }
}
function hostContext(value) {
  context = { ...context, ...value };
  if (["light", "dark"].includes(context.theme)) document.documentElement.dataset.theme = context.theme;
  size();
}

/* ---- page actions ---------------------------------------------------- */
let bootstrapped = false;
function bootstrap(result) {
  const profiles = result?.structuredContent?.profiles;
  if (bootstrapped || !Array.isArray(profiles) || !profiles.length) return;
  bootstrapped = true;
  const options = profiles.map(p => '<option value="' + esc(p.profile) + '">' + esc(p.label) + "</option>").join("");
  for (const sel of ["#alert-profile", "#trace-profile", "#inv-profile"]) { const el = $(sel); if (el) el.innerHTML = options; }
}
async function callTool(name, args, targetSel = "#content") {
  report("查询中…");
  try {
    const result = await request("tools/call", { name, arguments: args });
    const target = $(targetSel);
    if (target) target.innerHTML = renderResult(result);
    report("已更新 " + new Date().toLocaleTimeString("zh-CN", { hour12: false }));
  } catch (error) {
    if (!closed) { const target = $(targetSel); if (target) target.innerHTML = renderError(error.message); report(error.message, true); }
  } finally { size(); }
}
document.addEventListener("click", async event => {
  const ask = event.target.closest(".ask-trace");
  if (ask && ready) {
    try {
      await request("ui/message", { params: { role: "user",
        content: [{ type: "text", text: "继续排查链路 " + ask.dataset.trace + "（告警：" + ask.dataset.name + "），给出完整调用树和错误定位。" }],
        _meta: { "qoder/message": { target: "active", send: false } } } });
      report("已把该 traceId 填入对话输入框。");
    } catch { report("无法填充对话，请在会话中直接粘贴 traceId。", true); }
  }
  const drill = event.target.closest(".drill-alert");
  if (drill) { void drillAlert(Number(drill.dataset.i)); return; }
  if (event.target.id === "auto-refresh") toggleAuto(event.target.checked);
  const tab = event.target.closest(".tab");
  if (tab) {
    document.querySelectorAll(".tab").forEach(el => el.classList.toggle("active", el === tab));
    document.querySelectorAll("section[data-pane]").forEach(el => el.classList.toggle("hidden", el.dataset.pane !== tab.dataset.pane));
    size();
  }
});

/* ---- console --------------------------------------------------------- */
const clusterCache = new Map();
let alertBusy = false;
const seenAlerts = new Set();
let seenReady = false;
let autoTimer = null;
let lastAlertItems = [];
function rememberAlerts(result) {
  const data = unwrapEnvelope(result);
  const alerts = Array.isArray(data.alerts) ? data.alerts : Array.isArray(data.records) ? data.records : [];
  lastAlertItems = alerts;
  for (const a of alerts) seenAlerts.add(alertKey(a));
  if (alerts.length) seenReady = true;
}
function renderSeenAlerts(result) {
  const html = renderAlerts(result, { set: seenAlerts, active: seenReady });
  rememberAlerts(result);
  return html;
}
async function drillAlert(index) {
  const item = lastAlertItems[index];
  const body = $("#drill-body");
  if (!item || !body) return;
  const profile = $("#alert-profile").value;
  const anchor = item.alertTime || item.startTime;
  const anchorMs = anchor ? Date.parse(String(anchor).replace(" ", "T") + "+08:00") : NaN;
  const endTime = Math.floor(Date.now() / 1000);
  const startTime = Number.isFinite(anchorMs) ? Math.floor(anchorMs / 1000) - 300 : endTime - 1800;
  const appCode = item.appCode || "";
  const alertName = item.alertname || item.alertName || "";
  body.innerHTML = '<div class="panel muted">取证中：错误分布 + 同类告警历史…</div>';
  const render = section => section.status === "fulfilled"
    ? renderHistogram(section.value)
    : '<div class="panel"><span class="chip err">' + esc(String(section.reason?.message || section.reason).slice(0, 160)) + "</span></div>";
  const renderList = section => section.status === "fulfilled"
    ? renderAlerts(section.value)
    : '<div class="panel"><span class="chip err">' + esc(String(section.reason?.message || section.reason).slice(0, 160)) + "</span></div>";
  const [stats, history] = await Promise.allSettled([
    request("tools/call", { name: "matrix_log_stats", arguments: { target: { profile }, appCode, startTime, endTime, groupBy: "appCode" } }),
    request("tools/call", { name: "matrix_monitor_alert_records", arguments: { target: { profile }, alertName, pageSize: 10 } }),
  ]);
  const statsHtml = stats.status === "fulfilled"
    ? renderHistogram(stats.value)
    : '<div class="panel"><span class="chip err">错误分布不可用（' + esc(String(stats.reason?.message || stats.reason).slice(0, 80)) + "）</span> 该环境可能不是 EFK 日志。</div>";
  const historyHtml = history.status === "fulfilled"
    ? renderAlerts(history.value)
    : '<div class="panel"><span class="chip err">同类历史不可用</span></div>';
  body.innerHTML = '<h2>' + esc(alertName || appCode || "取证") + " · 窗口 " + esc(anchor ? String(anchor) : "最近30分钟") + " → 现在</h2>" +
    '<div data-drill="stats">' + statsHtml + "</div>" +
    '<div data-drill="history">' + historyHtml + "</div>";
  size();
}
function toggleAuto(on) {
  if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  if (on) autoTimer = setInterval(() => { void refreshAlerts(); }, 60000);
}
async function refreshAlerts() {
  if (alertBusy) return;
  const profile = $("#alert-profile").value;
  if (!profile) { report("医院列表尚未就绪。", true); return; }
  alertBusy = true;
  const button = $("#alert-refresh");
  if (button) button.disabled = true;
  try {
    let clusterId = clusterCache.get(profile);
    if (!clusterId) {
      report("读取监控集群…");
      const clusters = await request("tools/call", { name: "matrix_monitor_clusters", arguments: { target: { profile } } });
      const list = clusters.structuredContent?.clusters || clusters.structuredContent?.data?.clusters || [];
      if (!list.length) throw new Error("该医院没有已接入的监控集群。");
      clusterId = list[0].clusterId ?? list[0].id;
      clusterCache.set(profile, clusterId);
    }
    const result = await request("tools/call", { name: "matrix_monitor_current_alerts", arguments: { target: { profile }, clusterId } });
    const body = $("#alert-body");
    body.innerHTML = renderSeenAlerts(result);
    body.querySelectorAll(".alert-item").forEach((el, index) => {
      const item = lastAlertItems[index];
      if (!item) return;
      const name = esc(item.alertname || item.alertName || "");
      const appCode = esc(item.appCode || "");
      el.innerHTML += '<button class="drill-alert" data-i="' + index + '">一键取证</button>';
    });
    report("已更新 " + new Date().toLocaleTimeString("zh-CN", { hour12: false }));
  } catch (error) { $("#alert-body").innerHTML = renderError(error.message); report(error.message, true); }
  finally {
    alertBusy = false;
    if (button) button.disabled = false;
    size();
  }
}
async function queryTrace(detail) {
  const traceId = $("#trace-input").value.trim();
  if (!traceId) { report("请输入 traceId。", true); return; }
  await callTool("matrix_trace", { target: { profile: $("#trace-profile").value }, traceId, detail: detail || "summary" }, "#trace-body");
}
async function runInvestigate() {
  const appCode = $("#inv-app").value.trim();
  if (!appCode) { report("请输入应用编码。", true); return; }
  await callTool("matrix_investigate", { target: { profile: $("#inv-profile").value }, appCode, keyword: $("#inv-keyword").value.trim() || undefined, lastMinutes: Number($("#inv-minutes").value) || 60 }, "#inv-body");
}

/* ---- host protocol --------------------------------------------------- */
function receive(event) {
  if (event.source !== window.parent || closed) return;
  const message = event.data;
  if (!message || message.jsonrpc !== "2.0" || typeof message !== "object") return;
  if (!message.method && pending.has(message.id)) {
    const task = pending.get(message.id);
    if (!("error" in message) && !("result" in message)) return;
    pending.delete(message.id);
    clearTimeout(task.timer);
    if (message.error) task.reject(new Error(message.error.message || "宿主未完成请求。"));
    else task.resolve(message.result);
    return;
  }
  if (message.method === "ui/notifications/tool-result") {
    if (mode === "card") { $("#content").innerHTML = renderResult(message.params); report("已同步"); size(); }
    else bootstrap(message.params);
  } else if (message.method === "ui/notifications/tool-cancelled") {
    report("查询已取消。");
  } else if (message.method === "ui/notifications/host-context-changed") {
    hostContext(message.params ?? {});
  } else if (message.id !== undefined) {
    if (message.method === "ping") send({ id: message.id, result: {} });
    else if (message.method === "ui/resource-teardown") { send({ id: message.id, result: {} }); dispose(); }
    else send({ id: message.id, error: { code: -32601, message: "Method not supported" } });
  }
}
function dispose() {
  if (closed) return;
  closed = true;
  for (const task of pending.values()) { clearTimeout(task.timer); task.reject(new Error("应用已关闭。")); }
  pending.clear();
  window.removeEventListener("message", receive);
  window.removeEventListener("resize", size);
  window.removeEventListener("pagehide", dispose);
}
window.addEventListener("message", receive);
window.addEventListener("resize", size);
window.addEventListener("pagehide", dispose);
if (window.parent === window) {
  report("请在 Qoder 中打开本插件；直接打开 HTML 无法连接宿主。", true);
} else {
  request("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "matrix-query", version: "0.2.0" },
    appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
  }).then(result => {
    if (closed) return;
    if (result?.protocolVersion !== "2026-01-26") throw new Error("宿主协议版本不匹配。");
    ready = Boolean(result.hostCapabilities?.serverTools);
    hostContext(result.hostContext ?? {});
    send({ method: "ui/notifications/initialized", params: {} });
    if (mode === "console") {
      const profiles = JSON.parse(__PROFILES_JSON__);
      if (Array.isArray(profiles) && profiles.length) bootstrap({structuredContent: {profiles}});
      else report("医院列表为空，请检查 profiles 配置。", true);
      if (ready && bootstrapped) void refreshAlerts();
      else report("此宿主不提供应用内工具调用，仅展示由对话发起的结果。", true);
    }
    report(ready ? "已连接。" : "仅展示模式。");
    size();
  }).catch(error => { if (!closed) report(error.message, true); });
}
`;

const renderersSource = [escapeHtml, esc, fmtMs, unwrapEnvelope, extractText, renderError, alertKey,
  renderTraceTree, renderTrace, renderLogs, renderAlerts, renderHistogram, renderGeneric, renderResult]
  .map(fn => fn.toString().replace(/^export /, '')).join("\n");

function inject(shell, script) {
  return shell.replace("/* APP_SCRIPT */", () => script.replaceAll("</script", "<\\/script"));
}

const consoleShell = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Matrix 排查台</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>Matrix 排查台</h1>
<div class="tabs">
  <button class="tab active" data-pane="alerts">实时告警</button>
  <button class="tab" data-pane="trace">链路查询</button>
  <button class="tab" data-pane="investigate">快速排查</button>
</div>
<div id="status" role="status" aria-live="polite">连接中…</div>

<section data-pane="alerts">
  <div class="row">
    <div class="field"><label>医院</label><select id="alert-profile"></select></div>
    <button class="primary" id="alert-refresh">刷新告警</button>
    <label style="flex-direction:row;align-items:center;display:flex;gap:4px;font-size:12px"><input type="checkbox" id="auto-refresh" style="width:auto"> 自动刷新(60s)</label>
  </div>
  <div id="alert-body"><div class="panel muted">选择医院后刷新。</div></div>
  <div id="drill-body" class="hidden"></div>
</section>

<section data-pane="trace" class="hidden">
  <div class="row">
    <div class="field"><label>医院</label><select id="trace-profile"></select></div>
    <div class="field" style="flex:2"><label>traceId</label><input id="trace-input" placeholder="粘贴完整 traceId" spellcheck="false"></div>
    <button class="primary" id="trace-go">查询摘要</button><button id="trace-full">完整调用树</button>
  </div>
  <div id="trace-body"><div class="panel muted">支持 summary / full 渲染。</div></div>
</section>

<section data-pane="investigate" class="hidden">
  <div class="row">
    <div class="field"><label>医院</label><select id="inv-profile"></select></div>
    <div class="field"><label>应用编码</label><input id="inv-app" placeholder="如 hbos-outpatient"></div>
    <div class="field"><label>关键词（可选）</label><input id="inv-keyword"></div>
    <div class="field" style="max-width:110px"><label>最近（分钟）</label><input id="inv-minutes" type="number" value="60" min="1" max="60"></div>
    <button class="primary" id="inv-go">开始排查</button>
  </div>
  <div id="inv-body"><div class="panel muted">汇总日志、MQ、Pod 与链路证据。</div></div>
</section>
</main>
<script>
document.addEventListener("click", event => {
  if (event.target.id === "alert-refresh") void refreshAlerts();
  if (event.target.id === "trace-go") void queryTrace("summary");
  if (event.target.id === "trace-full") void queryTrace("full");
  if (event.target.id === "inv-go") void runInvestigate();
});
document.addEventListener("keydown", event => {
  if (event.key !== "Enter") return;
  if (event.target.id === "trace-input") void queryTrace();
});
/* RENDERERS */
/* APP_SCRIPT */
</script>
</body>
</html>`;

const cardShell = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Matrix 查询结果</title>
<style>${STYLE}</style>
</head>
<body>
<main><div id="content"><div class="panel muted">等待查询结果…</div></div></main>
<script>
/* RENDERERS */
/* APP_SCRIPT */
</script>
</body>
</html>`;

export function getCardHtml() {
  return inject(cardShell.replace("/* RENDERERS */", () => renderersSource), pageScript.replace("__MODE__", '"card"'));
}

export function getConsoleHtml(profiles) {
  const script = pageScript
    .replace("__MODE__", '"console"')
    .replace("__PROFILES_JSON__", () => JSON.stringify(JSON.stringify(profiles ?? [])).replaceAll("</", "<\\/"));
  return inject(consoleShell.replace("/* RENDERERS */", () => renderersSource), script);
}
