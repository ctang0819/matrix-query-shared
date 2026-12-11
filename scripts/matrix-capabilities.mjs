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
  const targets = {
    sql: { defaultEnvCode: envCode, fixed: Boolean(fixedScope), instanceKind: "mysql", discoveryTool: has("instances") ? `${base}instances` : null },
  };
  const clusters = prefix === "yh" ? { A: "yhyy", B: "yhyy-clusterb" }
    : prefix === "td" ? { A: "apps", B: "apps-clusterb" }
    : null;
  // Fuyang logs and traces run on A/B clusters, while SQL and MQ stay on A.
  const appClusters = prefix === "fygs" ? { A: "fygs-prd", B: "fygs-prd-clusterb" } : clusters;
  const logClusters = prefix === "wz" ? { A: "wzyy-prd", B: "wzyy-prd-clusterb" }
    : prefix === "hnxk" ? { A: "hnxk", B: "hnxk-clusterb" } : appClusters;
  if (has("logs")) targets.logs = { defaultEnvCode: envCode, clusters: logClusters, defaultWindowMinutes: 5, timezone: "Asia/Shanghai", pagination: "backend-batch-slice" };
  if (has("trace")) targets.trace = { defaultEnvCode: envCode, clusters: appClusters, requires: ["traceId"] };
  if (has("mq_messages")) targets.mq = {
    defaultEnvCode: prefix === "td" ? "middleware" : envCode,
    clusters: prefix === "td" ? { A: "middleware", B: "middleware-clusterb" }
      : prefix === "fygs" ? { A: "fygs-prd" } : clusters,
    ...(prefix === "td" ? { additionalEnvCodes: ["cfdata"] } : {}),
    instanceKind: "mq", discoveryTool: `${base}mq_instances`, timezone: "Asia/Shanghai", pagination: "backend",
  };
  if (names.has("hnxk_mq_messages")) targets.mq = { clusters: ["A", "B"], clusterRequired: true, timeUnit: "unix-milliseconds", maxWindowHours: 24, defaultWindowMinutes: 15 };
  if (has("monitor_clusters")) targets.monitor = { instanceKind: "monitor", discoveryTool: `${base}monitor_clusters`, namespaceDiscoveryTool: `${base}monitor_namespaces`, ...(prefix === "yh" ? { namespaces: { A: "yhyy", B: "yhyy-clusterb" } } : {}) };
  const arthasClusters = prefix === "yh" ? { A: "yhyy", B: "yhyy-clusterb" }
    : prefix === "fygs" ? { A: "fygs-prd", B: "fygs-prd-clusterb" }
    : prefix === "td" ? { A: "apps", B: "apps-clusterb" }
    : null;
  if (has("arthas_exec")) targets.arthas = {
    ...(arthasClusters ? { clusters: arthasClusters, requires: ["cluster", "appCode", "podName"] } : { requires: ["appCode", "podName"] }),
    ...(has("monitor_pods") ? { podDiscoveryTool: `${base}monitor_pods` } : {}),
  };
  if (has("pod_connect") || has("pod_login")) targets.pod = {
    ...(arthasClusters ? { clusters: arthasClusters, requires: ["cluster", "appCode", "podName"] } : { requires: ["appCode", "podName"] }),
    logsTool: has("logs") ? `${base}logs` : null,
    connectionTool: has("pod_connect") ? `${base}pod_connect` : null,
    arthasCheckTool: has("pod_arthas_check") ? `${base}pod_arthas_check` : `${base}pod_login`,
  };
  const capabilitySpecs = {
    metadata: ["instances", "tables", "fields"], table_search: ["find_tables"], table_location: ["locate_table"], table_inspection: ["inspect_table"],
    describe_table: ["describe_table"], readonly_sql: ["query"], metadata_cache: ["warm_metadata_cache"],
    logs: ["logs"], trace: ["trace"], mq: ["mq_messages"], monitor: ["monitor_clusters"], arthas: ["arthas_exec"], diagnosis_archive: ["diagnosis_archive"], diagnosis_replay: ["diagnosis_replay"], incident_investigation: ["incident_investigate"], deployments: ["deployments"],
    pod_connection: ["pod_connect"], pod_arthas: ["pod_arthas_check"], pod_shell: ["pod_login"],
  };
  const capabilities = Object.entries(capabilitySpecs).filter(([, required]) => required.every(has)).map(([name]) => name);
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
  const routes = [
    { when: "已有可执行的只读 SQL，需要核对业务记录", suffix: "query", requiredArguments: ["sql"], note: "按工具参数填写已知的库与实例。实例可用 ID 或名称指定，唯一目标可由插件解析。" },
    { when: "只需已知表的字段", suffix: "fields", requiredArguments: ["dbCode", "tableCode"], note: "目标有歧义时补充实例 ID 或名称。" },
    { when: "有表名但目标不明，需要定位及字段", suffix: "inspect_table", requiredArguments: ["keyword"], note: "可用返回的明确目标继续 query。" },
    { when: "只需搜索表名候选", suffix: "find_tables", requiredArguments: ["keyword"] },
    { when: "已有错误关键词、服务名或故障时刻，需要找日志证据", suffix: "logs", requiredArguments: [], note: "按现有线索组合过滤条件。目标日志库明确时直接查。" },
    { when: "故障证据分散在日志、链路、MQ 和 Pod，需要关联排查", suffix: "incident_investigate", requiredArguments: [], note: "至少提供应用、Pod、traceId、Topic、日志关键词或明确时间段。" },
    { when: "核对应用的发布版本、时间和状态", suffix: "deployments", requiredArguments: ["appCode"] },
    { when: "已有完整 traceId，需要调用树", suffix: "trace", requiredArguments: ["traceId"] },
    { when: "已有 Topic 与消息 ID，需要消息体/消费轨迹", suffix: "mq_message", requiredArguments: ["topicName", "msgId"] },
    { when: "已有 Topic 和消息 Key，需要定位消息", suffix: "mq_messages", requiredArguments: ["topicName", "searchWay", "msgKey"], suggestedArguments: { searchWay: "msgKey" } },
    { when: "需要订阅关系或积压", suffix: "mq_subscriptions", requiredArguments: ["kind"], note: "kind=topic 还需 topicName；kind=group 还需 groupId。" },
  ].filter(route => has(route.suffix)).map(({ suffix, ...route }) => ({ ...route, tool: `${base}${suffix}` }));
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
