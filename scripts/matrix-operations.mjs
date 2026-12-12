// Single source of truth for what an operation *is*.
//
// Before this table the same knowledge was copied six times: the child tool
// registration, the adapter's 48-entry `supported` allowlist, `classify()` in
// matrix-unified-targets, `capabilitySpecs` and `routes` in matrix-capabilities,
// and the `workflows` lists. Two of those copies caused real bugs (a capability
// hint leaked a backend tool name, and a profile lookup disagreed between two
// files). Everything derivable now derives from here.
//
// The capability groups, discovery hints and workflow lists are gone: the
// unified entrypoint never exposed them, so they were removed instead of being
// re-derived.
//
// Fields
//   kind     routing class used by resolveTarget: sql | logs | trace | mq |
//            monitor | pod | deployment | diagnosis | meta
//   pods     monitor_* operation addressed by namespace instead of clusterId
//   routed   false when the unified entrypoint must not forward the operation
//   aliases  legacy child tool names registered instead of `<prefix>_matrix_<suffix>`
export const OPERATIONS = {
  // --- SQL and metadata -----------------------------------------------------
  envs: {kind: 'sql'},
  instances: {kind: 'sql'},
  tables: {kind: 'sql'},
  fields: {kind: 'sql'},
  databases: {kind: 'sql'},
  describe_table: {kind: 'sql'},
  find_databases: {kind: 'sql'},
  find_tables: {kind: 'sql'},
  locate_table: {kind: 'sql'},
  inspect_table: {kind: 'sql'},
  query: {kind: 'sql'},
  // Registered by the child but deliberately not routable from the unified
  // entrypoint: they mutate local cache state instead of reading hospital data.
  warm_metadata_cache: {kind: 'sql', routed: false},
  clear_metadata_cache: {kind: 'sql', routed: false},

  // --- Logs, traces, deployments -------------------------------------------
  logs: {kind: 'logs'},
  log_stores: {kind: 'logs'},
  log_stats: {kind: 'logs'},
  trace: {kind: 'trace'},
  trace_envs: {kind: 'trace'},
  trace_apps: {kind: 'trace'},
  trace_search: {kind: 'trace'},
  trace_rank: {kind: 'trace'},
  trace_endpoints: {kind: 'trace'},
  deployments: {kind: 'deployment'},

  // --- MQ -------------------------------------------------------------------
  mq_instances: {kind: 'mq'},
  mq_topic_types: {kind: 'mq'},
  mq_topics: {kind: 'mq', aliases: ['hnxk_mq_topics']},
  mq_groups: {kind: 'mq'},
  mq_cluster: {kind: 'mq'},
  mq_broker_config: {kind: 'mq'},
  mq_subscriptions: {kind: 'mq'},
  mq_messages: {kind: 'mq', aliases: ['hnxk_mq_messages', 'hnxk_mq_messages_by_key']},
  mq_message: {kind: 'mq', aliases: ['hnxk_mq_message_detail']},

  // --- XXL-Job (routed by instanceCode, not by cluster) ---------------------
  xxljob_instances: {kind: 'jobs'},
  xxljob_jobs: {kind: 'jobs'},
  xxljob_job_logs: {kind: 'jobs'},
  xxljob_log_detail: {kind: 'jobs'},
  xxljob_failed_summary: {kind: 'jobs'},

  // --- Monitoring -----------------------------------------------------------
  monitor_clusters: {kind: 'monitor'},
  monitor_overview: {kind: 'monitor'},
  monitor_nodes: {kind: 'monitor'},
  monitor_pods: {kind: 'monitor', pods: true},
  monitor_namespaces: {kind: 'monitor'},
  monitor_node_history: {kind: 'monitor'},
  monitor_alerts: {kind: 'monitor'},
  monitor_dashboards: {kind: 'monitor'},
  monitor_dashboard: {kind: 'monitor'},
  monitor_datasources: {kind: 'monitor'},
  monitor_metrics: {kind: 'monitor'},
  monitor_label_values: {kind: 'monitor'},
  monitor_panel_query: {kind: 'monitor'},
  monitor_slow_sql_reports: {kind: 'monitor'},
  monitor_current_alerts: {kind: 'monitor'},
  monitor_alert_records: {kind: 'monitor'},

  // --- Pod and Arthas -------------------------------------------------------
  arthas_help: {kind: 'pod'},
  arthas_exec: {kind: 'pod'},
  arthas_start: {kind: 'pod'},
  arthas_poll: {kind: 'pod'},
  arthas_cancel: {kind: 'pod'},
  pod_connect: {kind: 'pod'},
  pod_events: {kind: 'pod'},
  pod_log_tail: {kind: 'pod'},
  pod_arthas_check: {kind: 'pod'},
  pod_login: {kind: 'pod'},

  // --- Opt-in diagnosis -----------------------------------------------------
  diagnosis_archive: {kind: 'diagnosis'},
  diagnosis_replay: {kind: 'diagnosis'},
  incident_investigate: {kind: 'diagnosis'},

  // --- Unified-layer operations (no hospital route) -------------------------
  targets: {kind: 'meta', routed: false},
  capabilities: {kind: 'meta', routed: false},
  health: {kind: 'meta', routed: false},
  pod_candidates: {kind: 'meta', routed: false},
  investigate: {kind: 'meta', routed: false},
};

export const KIND_OF = operation => OPERATIONS[operation]?.kind ?? 'meta';

/** Suffixes the unified router may forward to a hospital backend. */
export const ROUTED = Object.keys(OPERATIONS).filter(name => OPERATIONS[name].routed !== false);

/** Legacy child tool name -> suffix, derived from `aliases`. */
export const ALIASES = Object.fromEntries(Object.entries(OPERATIONS)
  .flatMap(([suffix, operation]) => (operation.aliases ?? []).map(alias => [alias, suffix])));