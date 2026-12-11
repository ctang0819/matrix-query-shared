import { scopes } from './matrix-unified-targets.mjs';
import { OPERATIONS } from './matrix-operations.mjs';

/** Routing information derived from the tools registered by this process. */
export function buildCapabilityManifest({ profileId, toolPrefix, profile = {}, fixedScope, registeredTools = [] } = {}) {
  const prefix = toolPrefix || profileId || "zy";
  const base = `${prefix}_matrix_`;
  const definitions = registeredTools instanceof Map ? [...registeredTools].map(([name, definition]) => ({ name, ...definition })) : [...registeredTools];
  const names = new Set(definitions.map(value => typeof value === "string" ? value : value.name));
  const has = suffix => names.has(`${base}${suffix}`);
  const available = suffixes => suffixes.map(s => `${base}${s}`).filter(name => names.has(name));
  const envCode = fixedScope?.envCode || profile.envCode || null;
  const hospital = profile.hospital || profile.name || prefix;
  // Cluster facts come from the same routing table the resolver uses, so a
  // hospital is described once instead of in two parallel if-chains.
  // The child process may be identified by a config profile key (for example
  // `connection-1` for Yuhang) while the tool prefix is the routing id `yh`.
  // Prefer whichever key actually exists in the routing table.
  const scope = scopes[profileId] ?? scopes[prefix] ?? {};
  const clusters = scope.clusters ?? null;
  const logClusters = scope.logClusters ?? clusters;
  const mqClusters = scope.mq?.clusters ?? (scope.routesFixedToA && clusters ? { A: clusters.A } : clusters);
  const targets = {
    sql: { defaultEnvCode: envCode, fixed: Boolean(fixedScope), instanceKind: "mysql", discoveryTool: has("instances") ? `${base}instances` : null },
  };
  if (has("logs")) targets.logs = { defaultEnvCode: envCode, clusters: logClusters, defaultWindowMinutes: 5, timezone: "Asia/Shanghai", pagination: "backend-batch-slice" };
  if (has("trace")) targets.trace = { defaultEnvCode: envCode, clusters, requires: ["traceId"] };
  if (has("mq_messages")) targets.mq = {
    defaultEnvCode: scope.mq?.clusters?.A ?? envCode,
    clusters: mqClusters,
    ...(scope.mq?.extra ? { additionalEnvCodes: scope.mq.extra } : {}),
    instanceKind: "mq", discoveryTool: `${base}mq_instances`, timezone: "Asia/Shanghai", pagination: "backend",
  };
  if (names.has("hnxk_mq_messages")) targets.mq = { clusters: ["A", "B"], clusterRequired: true, timeUnit: "unix-milliseconds", maxWindowHours: 24, defaultWindowMinutes: 15 };
  if (has("monitor_clusters")) targets.monitor = { instanceKind: "monitor", discoveryTool: `${base}monitor_clusters`, namespaceDiscoveryTool: `${base}monitor_namespaces`, ...(scope.monitorNamespaces === "clusters" && clusters ? { namespaces: clusters } : {}) };
  if (has("arthas_exec")) targets.arthas = {
    ...(clusters ? { clusters, requires: ["cluster", "appCode", "podName"] } : { requires: ["appCode", "podName"] }),
    ...(has("monitor_pods") ? { podDiscoveryTool: `${base}monitor_pods` } : {}),
  };
  if (has("pod_connect") || has("pod_login")) targets.pod = {
    ...(clusters ? { clusters, requires: ["cluster", "appCode", "podName"] } : { requires: ["appCode", "podName"] }),
    logsTool: has("logs") ? `${base}logs` : null,
    connectionTool: has("pod_connect") ? `${base}pod_connect` : null,
    arthasCheckTool: has("pod_arthas_check") ? `${base}pod_arthas_check` : `${base}pod_login`,
  };
  // Grouped by the operations table so membership is declared once.
  const capabilityGroups = new Map();
  for (const [suffix, entry] of Object.entries(OPERATIONS)) {
    if (!entry.capability) continue;
    if (!capabilityGroups.has(entry.capability)) capabilityGroups.set(entry.capability, []);
    capabilityGroups.get(entry.capability).push(suffix);
  }
  const capabilities = [...capabilityGroups]
    .filter(([, members]) => members.every(has))
    .map(([name]) => name);
  if (names.has("hnxk_mq_messages")) capabilities.push("mq_lite");
  const workflows = {};
  if (has("query")) workflows.database = available(has("inspect_table") ? ["inspect_table", "query"] : ["find_tables", "describe_table", "query"]);
  if (has("locate_table")) workflows.locate = available(["locate_table", "query"]);
  if (has("logs")) workflows.diagnosis = available(["incident_investigate", "log_stores", "logs", "trace"]);
  if (has("mq_messages")) workflows.messaging = available(["mq_instances", "mq_topics", "mq_messages", "mq_message"]);
  if (names.has("hnxk_mq_messages")) workflows.messaging = ["hnxk_mq_topics", "hnxk_mq_messages", "hnxk_mq_messages_by_key", "hnxk_mq_message_detail"].filter(name => names.has(name));
  if (has("monitor_clusters")) workflows.monitoring = available(["monitor_clusters", "monitor_overview", "monitor_pods"]);
  if (has("arthas_exec")) workflows.jvm = available(["arthas_exec", "arthas_start", "arthas_poll", "arthas_cancel"]);
  if (has("pod_connect") || has("pod_login")) workflows.pod = available(["pod_connect", "pod_arthas_check", "pod_login"]);
  if (has("diagnosis_replay")) workflows.diagnosisReplay = [{
    tool: `${base}diagnosis_replay`,
    optIn: true,
    requiredArguments: ["confirmation"],
    confirmationValue: "user_confirmed",
    note: "仅用户明确要求完整排查回放时调用；普通故障分析不自动调用。",
  }];
  if (has("diagnosis_archive")) workflows.diagnosisArchive = [{
    tool: `${base}diagnosis_archive`,
    optIn: true,
    requiredArguments: ["confirmation", "callIds"],
    confirmationValue: "user_confirmed",
    note: "仅用户明确要求归档时调用；必须使用本次会话返回的 archiveCallId。",
  }];
  const routes = Object.entries(OPERATIONS)
    .filter(([suffix, entry]) => entry.route && has(suffix))
    .map(([suffix, entry]) => ({
      when: entry.route.when,
      requiredArguments: entry.route.required ?? [],
      ...(entry.route.note ? {note: entry.route.note} : {}),
      ...(entry.route.suggestedArguments ? {suggestedArguments: entry.route.suggestedArguments} : {}),
      tool: `${base}${suffix}`,
    }));
  return {
    schemaVersion: 2, profileId: profileId || prefix, plugin: `matrix-query-${prefix}`, hospital, toolPrefix: prefix,
    capabilities, registeredToolCount: names.size,
    target: { fixed: Boolean(fixedScope), default: { envCode, instanceName: profile.defaultInstanceName || null, dbCode: profile.defaultDbCode || null } },
    targets, workflows, routes,
    parameterRules: {
      selection: "按当前要验证的问题选任意适用工具。workflows 是按能力归组的工具，routes 和查询结果中的 nextActions 都是可选建议。可从任何适用工具开始，独立问题可并查，后续按证据调整。",
      discovery: "只有缺少医院能力、实例、表或日志库等必要信息时才做相应发现。工具输入 schema 定义参数要求，实际权限和目标范围由插件校验。",
      target: "显式目标优先；ID、名称、环境同时提供时必须一致。SQL、MQ、监控 ID 不可互换。",
      time: "日志起止时间成对，默认按北京时间；MQ 时间格式遵循 targets.mq。",
      coverage: "未知范围、未探测候选、缺失和截断不能证明唯一性或全量。",
      readonlySql: "单条只读 SQL；根据结果中的实际执行限制判断返回范围。",
    },
  };
}
