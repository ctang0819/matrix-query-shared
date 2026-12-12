import { scopes } from './matrix-unified-targets.mjs';

/**
 * Target manifest for one hospital runtime.
 *
 * The unified entrypoint consumes exactly two things from here: `targets` (which
 * env/cluster each data domain accepts) and `registeredToolCount`. Capability
 * groups, discovery routes and workflow lists used to be assembled here as well,
 * but the unified layer derives its own view from the operations table and never
 * read them, so they were removed rather than kept in sync by hand.
 */
export function buildCapabilityManifest({ profileId, toolPrefix, profile = {}, fixedScope, registeredTools = [] } = {}) {
  const prefix = toolPrefix || profileId || "zy";
  const base = `${prefix}_matrix_`;
  const definitions = registeredTools instanceof Map ? [...registeredTools].map(([name, definition]) => ({ name, ...definition })) : [...registeredTools];
  const names = new Set(definitions.map(value => typeof value === "string" ? value : value.name));
  const has = suffix => names.has(`${base}${suffix}`);
  const envCode = fixedScope?.envCode || profile.envCode || null;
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
  if (has("xxljob_instances")) targets.xxljob = { instanceKind: "instanceCode", discoveryTool: `${base}xxljob_instances` };
  return {
    schemaVersion: 3,
    profileId: profileId || prefix,
    toolPrefix: prefix,
    registeredToolCount: names.size,
    targets,
  };
}