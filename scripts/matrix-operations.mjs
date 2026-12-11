// Single source of truth for what an operation *is*.
//
// Before this table the same knowledge was copied six times: the child tool
// registration, the adapter's `supported` allowlist, `classify()` in
// matrix-unified-targets, `capabilitySpecs` and `routes` in
// matrix-capabilities, and the `workflows` lists. They drifted: a capability
// hint leaked a backend tool name, and a profile lookup disagreed between two
// files. Everything that can be derived now derives from here.
//
// Fields
//   kind        routing class used by resolveTarget: sql | logs | trace | mq |
//               monitor | pod | deployment | diagnosis | meta
//   pods        monitor_* operation that is addressed by namespace instead of clusterId
//   capability  capability name reported by matrix_capabilities; grouped by value
//   mode        'all' requires every member of the group, 'any' (default) requires one
//   routed      false when the unified layer handles the call itself
//   route       discovery hint surfaced in the capability manifest
//   aliases     legacy tool names the child registers instead of `<prefix>_matrix_<suffix>`
export const OPERATIONS = {
  // --- SQL and metadata -----------------------------------------------------
  envs: {kind: 'sql', capability: 'metadata', mode: 'all'},
  instances: {kind: 'sql', capability: 'metadata', mode: 'all'},
  tables: {kind: 'sql', capability: 'metadata', mode: 'all'},
  fields: {kind: 'sql',
    route: {when: '只需已知表的字段', required: ['dbCode', 'tableCode'],
      note: '目标有歧义时补充实例 ID 或名称。'}},
  databases: {kind: 'sql'},
  describe_table: {kind: 'sql', capability: 'describe_table'},
  find_databases: {kind: 'sql'},
  find_tables: {kind: 'sql', capability: 'table_search',
    route: {when: '只需搜索表名候选', required: ['keyword']}},
  locate_table: {kind: 'sql', capability: 'table_location'},
  inspect_table: {kind: 'sql', capability: 'table_inspection',
    route: {when: '有表名但目标不明，需要定位及字段', required: ['keyword'],
      note: '可用返回的明确目标继续 query。'}},
  query: {kind: 'sql', capability: 'readonly_sql',
    route: {when: '已有可执行的只读 SQL，需要核对业务记录', required: ['sql'],
      note: '按工具参数填写已知的库与实例。实例可用 ID 或名称指定，唯一目标可由插件解析。'}},
  // Registered by the child but deliberately not routable from the unified
  // entrypoint: they mutate local cache state instead of reading hospital data.
  warm_metadata_cache: {kind: 'sql', capability: 'metadata_cache', routed: false},
  clear_metadata_cache: {kind: 'sql', routed: false},

  // --- Logs, traces, deployments -------------------------------------------
  logs: {kind: 'logs', capability: 'logs',
    route: {when: '已有错误关键词、服务名或故障时刻，需要找日志证据',
      note: '按现有线索组合过滤条件。目标日志库明确时直接查。'}},
  log_stores: {kind: 'logs'},
  trace: {kind: 'trace', capability: 'trace',
    route: {when: '已有完整 traceId，需要调用树', required: ['traceId']}},
  trace_envs: {kind: 'trace'},
  deployments: {kind: 'deployment', capability: 'deployments',
    route: {when: '核对应用的发布版本、时间和状态', required: ['appCode']}},

  // --- MQ -------------------------------------------------------------------
  mq_instances: {kind: 'mq'},
  mq_topic_types: {kind: 'mq'},
  mq_topics: {kind: 'mq', aliases: ['hnxk_mq_topics']},
  mq_groups: {kind: 'mq'},
  mq_cluster: {kind: 'mq'},
  mq_broker_config: {kind: 'mq'},
  mq_subscriptions: {kind: 'mq',
    route: {when: '需要订阅关系或积压', required: ['kind'],
      note: 'kind=topic 还需 topicName；kind=group 还需 groupId。'}},
  mq_messages: {kind: 'mq', capability: 'mq',
    aliases: ['hnxk_mq_messages', 'hnxk_mq_messages_by_key'],
    route: {when: '已有 Topic 和消息 Key，需要定位消息',
      required: ['topicName', 'searchWay', 'msgKey'], suggestedArguments: {searchWay: 'msgKey'}}},
  mq_message: {kind: 'mq', aliases: ['hnxk_mq_message_detail'],
    route: {when: '已有 Topic 与消息 ID，需要消息体/消费轨迹',
      required: ['topicName', 'msgId']}},

  // --- Monitoring -----------------------------------------------------------
  monitor_clusters: {kind: 'monitor', capability: 'monitor'},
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

  // --- Pod and Arthas -------------------------------------------------------
  arthas_help: {kind: 'pod'},
  arthas_exec: {kind: 'pod', capability: 'arthas'},
  arthas_start: {kind: 'pod'},
  arthas_poll: {kind: 'pod'},
  arthas_cancel: {kind: 'pod'},
  pod_connect: {kind: 'pod', capability: 'pod_connection'},
  pod_arthas_check: {kind: 'pod', capability: 'pod_arthas'},
  pod_login: {kind: 'pod', capability: 'pod_shell'},

  // --- Opt-in diagnosis -----------------------------------------------------
  diagnosis_archive: {kind: 'diagnosis', capability: 'diagnosis_archive'}, 
  diagnosis_replay: {kind: 'diagnosis', capability: 'diagnosis_replay'},
  incident_investigate: {kind: 'diagnosis', capability: 'incident_investigation',
    route: {when: '故障证据分散在日志、链路、MQ 和 Pod，需要关联排查',
      note: '至少提供应用、Pod、traceId、Topic、日志关键词或明确时间段。'}},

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