import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildLogRequest } from './matrix-logs.mjs';
import { fail, profiles } from './matrix-unified-targets.mjs';

const nativeMq = {
  hnxk_mq_topics: 'mq_topics',
  hnxk_mq_messages: 'mq_messages',
  hnxk_mq_messages_by_key: 'mq_messages',
  hnxk_mq_message_detail: 'mq_message',
};

const root = fileURLToPath(new URL('../', import.meta.url));
const supported = new Set([
  'envs', 'instances', 'databases', 'tables', 'fields', 'query', 'describe_table',
  'find_tables', 'find_databases', 'locate_table', 'inspect_table', 'diagnosis_replay',
  'logs', 'log_stores', 'trace', 'trace_envs', 'deployments', 'diagnosis_archive',
  'arthas_help', 'arthas_exec', 'arthas_start', 'arthas_poll', 'arthas_cancel',
  'pod_connect', 'pod_arthas_check', 'pod_login',
  'monitor_clusters', 'monitor_overview', 'monitor_nodes', 'monitor_pods',
  'monitor_namespaces', 'monitor_node_history', 'monitor_alerts', 'monitor_dashboards',
  'monitor_dashboard', 'monitor_datasources', 'monitor_metrics', 'monitor_label_values', 'monitor_panel_query',
  'mq_instances', 'mq_topic_types', 'mq_topics', 'mq_groups', 'mq_cluster',
  'mq_broker_config', 'mq_subscriptions', 'mq_messages', 'mq_message',
]);
const directAdapters = new Set();

// The SDK's default child environment omits Electron's Node-mode flag, which
// Qoder needs because process.execPath is its Electron binary. Keep the safe
// whitelist, restore the flag, and forward explicit MATRIX_ overrides.
export function childEnvironment(source = process.env) {
  const env = getDefaultEnvironment();
  if (source.ELECTRON_RUN_AS_NODE !== undefined) env.ELECTRON_RUN_AS_NODE = source.ELECTRON_RUN_AS_NODE;
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith('MATRIX_') && value !== undefined) env[key] = value;
  }
  return env;
}

async function backendCommand(profile) {
  if (!directAdapters.has(profile)) return {cwd: root, args: ['scripts/launch.mjs', profile]};
  const cache = path.resolve(root, '../plugins/cache/personal', 'matrix-query-' + profile);
  const entries = await readdir(cache, {withFileTypes: true});
  const versions = entries.filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+/.test(entry.name));
  versions.sort((left, right) => right.name.localeCompare(left.name, 'en', {numeric: true}));
  if (!versions.length) fail('ADAPTER_UNAVAILABLE', '找不到已安装的 Matrix 兼容入口。');
  return {cwd: path.join(cache, versions[0].name), args: ['scripts/matrix-mcp-server.mjs']};
}

export function createBackends({preload} = {}) {
  const running = new Map();
  async function start(profile) {
    const command = await backendCommand(profile);
    const transport = new StdioClientTransport({
      command: process.execPath, cwd: command.cwd, stderr: 'pipe',
      env: childEnvironment(),
      args: [...(preload ? ['--import', preload] : []), ...command.args],
    });
    transport.stderr?.resume();
    const client = new Client({name: 'matrix-query-unified-adapter', version: '1'});
    client.onclose = () => running.delete(profile);
    try {
      await client.connect(transport);
      transport.stderr?.resume();
      const {tools} = await client.listTools();
      const response = await client.callTool({name: profile + '_matrix_capabilities', arguments: {}});
      if (response.isError || !response.structuredContent) fail('ADAPTER_UNAVAILABLE', '读取 Matrix 兼容能力失败。');
      const routes = new Map();
      const prefix = profile + '_matrix_';
      for (const tool of tools) {
        const suffix = tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : nativeMq[tool.name];
        if (suffix && supported.has(suffix)) routes.set(suffix, tool);
        if (tool.name === 'yh_matrix_incident_investigate') routes.set('incident_investigate', tool);
      }
      const toolMap = new Map(tools.map(tool => [tool.name, tool]));
      const stats = {active: 0, lastUsedAt: Date.now()};
      const provider = {
        id: profile,
        kind: directAdapters.has(profile) ? 'legacy' : 'shared',
        profile,
        tools: toolMap,
        manifest: response.structuredContent,
        async call(name, args, options) {
          stats.active++;
          stats.lastUsedAt = Date.now();
          try {
            return await client.callTool({name, arguments: args}, undefined, options);
          } finally {
            stats.active--;
            stats.lastUsedAt = Date.now();
          }
        },
        async close() { await client.close(); },
      };
      return {client, routes, manifest: response.structuredContent, tools: toolMap, provider, stats};
    } catch (error) {
      await client.close();
      throw error;
    }
  }
  function state(profile) {
    const entry = running.get(profile);
    return entry?.ready ? 'ready' : entry ? 'starting' : 'cold';
  }

  function get(profile) {
    if (!Object.hasOwn(profiles, profile)) fail('INVALID_TARGET', '未知连接配置。');
    if (!running.has(profile)) {
      const entry = {ready: false};
      entry.promise = start(profile).then(backend => {
        entry.ready = true;
        entry.backend = backend;
        backend.client.onclose = () => {
          if (running.get(profile)?.backend === backend) running.delete(profile);
        };
        backend.stats.lastUsedAt = Date.now();
        return backend;
      }).catch(error => {
        if (running.get(profile) === entry) running.delete(profile);
        throw error;
      });
      running.set(profile, entry);
    }
    return running.get(profile).promise.then(backend => {
      backend.stats.lastUsedAt = Date.now();
      return backend;
    });
  }

  const parsedIdleMinutes = Number(process.env.MATRIX_BACKEND_IDLE_MINUTES ?? 15);
  const idleMinutes = Number.isFinite(parsedIdleMinutes) && parsedIdleMinutes >= 0 ? parsedIdleMinutes : 15;
  const parsedSweepMs = Number(process.env.MATRIX_BACKEND_SWEEP_MS ?? 60000);
  const sweepMs = Number.isFinite(parsedSweepMs) && parsedSweepMs >= 100 ? parsedSweepMs : 60000;
  const sweeper = idleMinutes > 0 ? setInterval(() => {
    const now = Date.now();
    for (const [profile, entry] of running) {
      const backend = entry.backend;
      if (!entry.ready || !backend || backend.stats.active > 0) continue;
      if (now - backend.stats.lastUsedAt <= idleMinutes * 60000) continue;
      running.delete(profile);
      void backend.provider.close().catch(() => {});
    }
  }, sweepMs) : null;
  sweeper?.unref?.();

  return {get, state, async close() {
    if (sweeper) clearInterval(sweeper);
    const states = await Promise.allSettled([...running.values()].map(entry => entry.promise));
    await Promise.allSettled(states.filter(state => state.status === 'fulfilled').map(state => state.value.provider.close()));
  }};
}

export function nativeMqCall(operation, target, args, backend) {
  let tool = backend.routes.get(operation);
  const limit = args.pageSize ?? 20;
  const offset = ((args.pageIndex ?? 1) - 1) * limit;
  if (operation === 'mq_topics') {
    if (args.exact && !args.topicName) fail('INVALID_ARGUMENT', '按精确名称查询需要 topicName。');
    return {tool, args: {cluster: target.cluster, keyword: args.topicName, limit, offset}};
  }
  if (operation === 'mq_message') {
    return {tool, args: {cluster: target.cluster, topic: args.topicName, messageId: args.msgId, includeBody: args.includeBody}};
  }
  if (args.searchWay === 'msgKey') {
    tool = backend.tools.get('hnxk_mq_messages_by_key');
    if (!tool) fail('UNSUPPORTED_CAPABILITY', '此连接未接入按消息 Key 查询。');
    return {tool, args: {cluster: target.cluster, topic: args.topicName, key: args.msgKey,
      limit, offset}};
  }
  if (args.searchWay !== undefined && args.searchWay !== 'topicName') fail('UNSUPPORTED_CAPABILITY', '湖南胸科按消息 ID 请直接调用 matrix_mq_message。');
  const range = buildLogRequest({startTime: args.startTime, endTime: args.endTime, lastMinutes: 15});
  return {tool, args: {cluster: target.cluster, topic: args.topicName, startMs: Number(range.startTime) * 1000,
    endMs: Number(range.endTime) * 1000, limit, offset}};
}
