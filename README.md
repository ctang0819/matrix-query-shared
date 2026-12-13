# Matrix Query Shared Runtime

For the full architecture, routing model, data flows, safety boundaries, and
extension checklist, read [`ARCHITECTURE.md`](./ARCHITECTURE.md) first.

Use `matrix_health` for a bounded capability check. It reports adapter,
environment, logs, MQ, Pod WebSocket, and Arthas checks separately; provide
`appCode` and `podName` to include the Pod checks.

The independent health probes run concurrently. Each probe keeps its own source,
status, and timing evidence, so one slow hospital capability does not delay the
other checks or get mistaken for a global failure. A successful log query with
zero rows is returned as `no_match`, while incomplete coverage remains
`partial` and transport or permission failures remain `error` or
`permission_denied`.

Unified query results include an `evidence` object with source, start time,
fetch time, and duration. Existing `target`, `status`, `data`, `coverage`, and
`nextActions` fields remain unchanged.

For profiles using the shared investigation workflow, `matrix_investigate`
returns a clue-routed `data.plan`. A supplied `traceId` is
queried in parallel with logs; MQ, Pod, and deployment checks are added only
when their corresponding clues or flags are present. The plan uses shorter
timeouts for monitoring and metadata checks, and longer bounded timeouts for
logs, traces, and message bodies.

Stable discovery calls use a per-operation in-memory cache (60s for
environments, log stores, MQ instances, monitoring clusters and datasources;
15s for MQ topics; 30s for deployments) and merge identical concurrent
requests. Only successful responses are stored. Query results, logs, messages,
SQL, and Pod diagnostics are never cached by this layer. Cache hits are marked
as `evidence.cacheHit: true` with `cacheAgeMs` and `cacheTtlMs`.

Log results expose a normalized `coverage` object with the requested time
range, backend total when available, backend batch size, returned slice, and a
reason such as `backend_more_rows` or `backend_total_unknown`. Treat
`partial` as an incomplete search and narrow the time range before concluding
that a record is absent.

`matrix_pod_candidates` uses recent application logs (pass `indexMode` such as
`app_log` when the application does not write to `error_log`) to return complete
Pod names for the next `pod_connect` or `pod_login` call. It is read only and marks
the result as potentially incomplete because silent or newly started Pods may
not have emitted a log yet.

Hospital backends are exposed through a common Provider boundary. Shared and
legacy runtimes both provide `id`, `kind`, `profile`, `tools`, `manifest`,
`call()`, and `close()`; unified routing no longer depends on a concrete client
implementation.

All seven Matrix profiles start the same MCP server implementation from `scripts/matrix-mcp-server.mjs`. Their plugin entrypoints pass a slot (`yh`, `hbos`, `fygs`, `td`, `zy`, `wz`, or `hnxk`); `scripts/launch.mjs` resolves that slot to a profile, sets the profile cache directory, and starts the server with the configured metadata cache lifetime.

## Configuration

Run `node scripts/config-ui-server.mjs` and open `http://127.0.0.1:4178` to manage endpoints, environment and default targets, credentials, proxies, search instance scopes, and cache directories. Metadata caching is configurable per type; the shared runtime defaults to no expiry, while the Qoder bridge sets a 24-hour TTL. The Cache page exposes one button to refresh all visible environments, instances, databases, and tables. Environment options are loaded from the selected endpoint; choosing an environment loads its instances, and choosing an instance loads its databases. Profiles are bound to one of the seven entrypoint slots. Slots are entrypoint bindings, not separate implementations. Restart the affected plugin after changing its assignment or connection settings.

The runtime home resolves `MATRIX_HOME`, then `~/.matrix-query` (new layout: `runtime/` plus `config/`, `cache/`, `archives/`, `state/`), then the legacy `~/.codex/matrix-query-shared`. `scripts/migrate-runtime-home.mjs` copies legacy data into the new home, rewrites legacy `cacheDir` values, and leaves the source intact for rollback. Profiles are stored at `${MATRIX_HOME}/config/profiles.json` with mode `0600`. Password fields are write-only in the UI: stored values are never returned by the configuration API. Each profile has its own metadata and session cache directory.

## Runtime

- `scripts/launch.mjs`: profile and slot selection, environment setup, shared server startup.
- `scripts/matrix-mcp-server.mjs`: one implementation of all Matrix tools.
- `scripts/matrix-client.mjs`: endpoint, authentication, proxy, and query transport.
- `scripts/matrix-metadata-cache.mjs` and `scripts/matrix-session-cache.mjs`: profile-scoped cache behavior.
- `scripts/config-ui-server.mjs` and `ui/config.html`: local configuration UI and API.

### Calling optimization

Each of the seven installed entrypoints exposes `<prefix>_matrix_capabilities`.
Use it when the hospital environment or cluster scope is unknown; reuse the
returned targets within the conversation. If the environment, instance, database and table are already
known, call `query` directly, or `fields` for columns only. For an unknown
table location, use `inspect_table` and reuse the returned target. For a known
instance, database and exact table name, set `exact: true` to avoid enumerating
tables. Omit `sampleRows` unless examples are needed.

Cache discovery suggests candidates only. Automatic selection requires a
unique candidate and a successful permission check within the reported search
scope. Missing scopes, truncated results and inconclusive probes leave
`selected` empty. An explicit target is checked against the requested
environment. SQL reports `effectiveLimit` and `limitReached`; without a
backend total, result completeness is unknown. Metadata errors and malformed
SQL responses are returned as errors instead of empty successful results.

Metadata cache entries are isolated by connection and account and stored in
per-type shards under `matrix-metadata-cache.d/`; legacy unscoped entries are
ignored and warm up again on use. Authentication snapshots are validated in
memory for 60 seconds by default and persisted for 12 hours; concurrent
authentications share a validation. Sessions created with the old cache format
may need a fresh login. Restart or reconnect existing MCP sessions to load tool
changes.

Offline verification: `node --test tests/*.test.mjs`,
`node tests/verify-mcp-contract.mjs` and `node tests/benchmark-calling.mjs`.
The benchmark uses local fixtures and measures authentication requests and
metadata cache writes; it does not estimate production latency.

Login passwords follow the endpoint's advertised password mode: mode `0` uses SHA1 and mode `1` uses RSA PKCS#1 v1.5 with the endpoint-provided public key.

MCP plugin manifests point directly to this shared runtime; plugin cache directories do not own active server code.

## HBOS test data queries

The `matrix-query-hbos` local plugin uses the `hbos` profile and exposes `hbos_matrix_*` tools. The runtime enforces the endpoint, the `hbos-test` environment (HBOS1.0测试基准环境), and MySQL instance membership. The default instance is `hbos测试`; other MySQL instances must be listed by Matrix in that environment. Read-only SQL still requires Matrix database and table permissions.

## Yuhang log search

The `yh` slot also exposes `yh_matrix_log_stores` and `yh_matrix_logs`. These reuse the slot's active endpoint, session and proxy. The verified log environments are A=`yhyy` and B=`yhyy-clusterb`. Log tools are registered only on the Yuhang slot.

`yh_matrix_logs` accepts `cluster` (A/B) or `envCode`, `indexMode` (default `error_log`), `appCode`, `podName`, `traceId`, `message`, paired `startTime`/`endTime`, or `lastMinutes` (default 5). Local date/time strings use Asia/Shanghai. `limit` and `offset` slice the backend batch. Keep the same fixed time window when reading additional slices.

Verified read-only endpoints: GET `/v1/logManage/logSearch/indexModeList?envCode=...`; POST `/v1/logManage/logSearch/query` with `envCode`, `indexMode`, Unix-second strings `startTime`/`endTime`, `filterIs` (`appCode:...`, `podName:...`, `traceId:...`, `envCode:...`) and optional `message`. Unit checks: `node --test tests/matrix-logs.test.mjs`. Restart/reconnect the `matrix-yh` MCP server after runtime changes so tool discovery includes the new tools. The skill is installed at `~/.codex/skills/matrix-query-yh/SKILL.md`.

## Yuhang MQ center (read only)

The `yh` slot exposes nine query tools: `yh_matrix_mq_instances`, `yh_matrix_mq_topic_types`, `yh_matrix_mq_topics`, `yh_matrix_mq_groups`, `yh_matrix_mq_cluster`, `yh_matrix_mq_broker_config`, `yh_matrix_mq_subscriptions`, `yh_matrix_mq_messages`, and `yh_matrix_mq_message`. MQ instance IDs resolve dynamically from `instance/list`, independently of SQL instances. Targets accept A/B cluster, environment Code, MQ instance ID or exact instance name; default A. All target conditions must agree. Message queries support Topic plus China local time range (`YYYY-MM-DD HH:mm:ss`), Message ID, or Message Key. Message details preserve bodies and consumption tracks/errors. Lists use backend pagination (default page 1, size 20; max size 100).

The user explicitly prohibits MQ writes. No create/delete/send/resend tools are registered, and `scripts/matrix-mq.mjs` restricts transport to the verified query endpoint allowlist. POST query endpoints remain read only. Do not bypass this restriction with direct HTTP or another client. The MQ skill reference is `~/.codex/skills/matrix-query-yh/references/mq-center.md`.

Offline checks: `node --test tests/matrix-mq.test.mjs`. Explicit online read-only verification: `node tests/verify-mq-live.mjs`. Restart/reconnect `matrix-yh` after changing runtime code to refresh tool discovery.

## Fuyang and Yuhang monitoring

The `fygs` and `yh` slots each register 13 `fygs_matrix_monitor_*` or `yh_matrix_monitor_*` tools from `scripts/matrix-monitor.mjs`. They read the monitoring cluster, resource overview, node and Pod pages, namespaces, node history, dashboard alerts, basic monitoring dashboards, panel definitions, data sources, PromQL instant/range queries, label values, and stored Grafana panel queries. Monitoring cluster IDs resolve independently from SQL and MQ instance IDs. Cluster resources include multiple namespaces.

Panel queries support the configured Prometheus, Elasticsearch and MySQL sources through `/grafana/api/tsdb/query`. MySQL queries use stored dashboard targets with SELECT validation and constrained variables. Date variables in saved SQL determine the effective SQL window. Raw series/tables preserve nulls, expose errors and truncation, and include Grafana transformation definitions. Data source credentials and alert notification secrets are omitted from tool results.

Offline checks use `node --test tests/matrix-monitor.test.mjs`. Live validation covered MCP tool discovery, resource pagination, namespace filtering, node history endpoints, label discovery and panel queries for all three source types. Reconnect the Fuyang MCP server to discover the added tools in an existing client session.

Yuhang uses its existing profile proxy and `http://matrix.hzyhyy.cn`, resolving the hospital monitoring cluster by name `余杭一院`. Pod namespaces `yhyy` and `yhyy-clusterb` select A/B. Resource results report `complete=false` when backend samples are fewer than the page metadata declares. Select a discovered datasource explicitly when multiple Prometheus sources exist.

## Pod Arthas diagnostics

Every Matrix slot except ZY exposes `*_matrix_pod_connect`,
`*_matrix_pod_arthas_check`, and the compatibility alias
`*_matrix_pod_login`, plus
`*_matrix_arthas_help`,
`*_matrix_arthas_exec`, `*_matrix_arthas_start`, `*_matrix_arthas_poll`, and
`*_matrix_arthas_cancel`. Yuhang, Fuyang, and Tongde accept an explicit A/B
cluster; HBOS, Wanzai, and Hunan Chest use their fixed environment. ZY remains
excluded because its Publish-only endpoint does not expose the Pod terminal.

`pod_connect` checks only the Matrix WebSocket and Pod/container identity.
`pod_arthas_check` performs a real Arthas check and reads the target Pod's
command list. The old `pod_login` name is retained as an alias for that Arthas
check. The tools reuse an already running Arthas HTTP API in the selected container
through that profile's Matrix endpoint, credentials, and proxy. If the target
has no reachable Arthas HTTP API, select a different Pod or ask an operator to
start Arthas through the existing workflow.

`help` discovers the installed Arthas command list. `exec` currently accepts
`version`, `memory`, and `thread` (1–5 threads, 100–1000 ms). `start` supports
bounded `dashboard` sampling (1–8 samples, 1000–2500 ms). Read each batch with
`poll`, then call `cancel` to close the tool-owned session, whether the job
finished or is still running. Task handles are local to the MCP process and
expire after two minutes. Reconnect the affected MCP plugin to pick up the
tools.

## Yuhang incident investigation

`yh_matrix_incident_investigate` combines bounded log search with trace, MQ
and Pod lookups. It returns per-source status, a Beijing time timeline,
observations, and follow-up queries for raw details. Use `compareClusters: true`
to run the same log window on both clusters. MQ and traces are queried by ID
and Pod monitoring is a current snapshot. With an application code, set
`includeDeployments: true` to include recent deployments. Use
`yh_matrix_deployments` to page through deployment history. Reconnect the
plugin to discover the new tools in an existing client session.

## Zhejiang First Hospital application logs

The unified plugin routes `matrix_logs` with `target.profile: "zy"` through
the existing GateShell account and the Publish jump host. Set `target.cluster`
to A or B (default A) and provide `appCode`. Use `instanceName` when an
application has more than one matching instance; the tool refuses to guess
between multiple valid hosts. The result identifies the selected instance,
its IP and the log file. The tool checks the SSH host keys and verifies the
instance hostname before reading the log.

```json
{"target":{"profile":"zy","cluster":"A"},"appCode":"ac","instanceName":"A-ac-01","indexMode":"info_log","lastMinutes":10}
```

`error_log`, `info_log`, `result_log`, `api_log`, `mq_log`, `slow_sql_log`,
`console_log`, and `db_biz_log` read the corresponding current files after a
verified remote discovery. The resolver prefers the application-specific log
directory, normally `/home/admin/logs/<app>-service/`,
`/home/admin/logs/service-<app>/`, or `/home/admin/logs/app-<app>/` (for example
`/home/admin/logs/ac-service/`, `/home/admin/logs/service-foundation/`, and
`/home/admin/logs/app-station-manage/`). The bootstrap directory is startup
logging and is never used as an application-log fallback. Current and rotated
files matching the selected log type are read together, limited to the five
most recently modified files per application directory. Search by `message` or `traceId` using
literal matches. The query supports a time range of up to one hour in
Asia/Shanghai, a maximum of 50 entries and the last 256 KiB of one file.
Results report partial coverage. File selection currently uses modification time, not the incident timestamp. Each offset applies to the file as read at
query time. Date subdirectories up to one level deep and gzip rotations are included among the latest five matching files. Older files remain outside this bounded read.

On this Mac, the runtime uses `/usr/bin/expect`, the existing local
`~/Downloads/baoleiji (1).sh` as login data and
`~/Documents/应用服务器-Publish资产清单.md` as the instance inventory.
Set `MATRIX_ZY_PUBLISH_LOGIN_FILE` or `MATRIX_ZY_PUBLISH_INVENTORY` in the
MCP server environment to use other local paths. The tool reads the login
configuration without executing the downloaded script. Restart the unified
MCP connection after updating the runtime.

## Unified Matrix Query plugin

The local marketplace under `marketplace/` contains the `Matrix Query` plugin.
It starts `scripts/matrix-unified-server.mjs` and exposes `matrix_*` tools.
Use `matrix_targets` for connection IDs and `matrix_capabilities` for each
connection's per-domain environment and cluster targets. Tool listing reads a bundled catalog without
starting the hospital adapters. The selected adapter starts on its first
capability check or query, and live routing uses that adapter's registered tools.
After changing adapter tool definitions, run `node scripts/generate-unified-catalog.mjs`
to update the catalog and `node scripts/generate-unified-catalog.mjs --check` to
check it against all seven entrypoints offline.

Investigation sources include `startedAt` and `durationMs`, including failed
steps. Steps can run in parallel, so their durations should not be added to
estimate total investigation time. Source timings include adapter startup, authentication, provider round trip, Matrix request and result processing when the route supports them. Source timings are included when a user
manually archives the investigation.

Diagnosis archives distinguish initial investigations from rechecks through
optional `context.collection`. Use `context.keyEvidence` to connect a saved
call to an observed finding and its effect on the diagnosis or next check.
Schema version 2 keeps structured responses and omits plain text blocks that
exactly duplicate them. Existing version 1 files remain readable as JSON.

Example input for `matrix_investigate`:

```json
{"target":{"profile":"yh"},"appCode":"hbos-mc","lastMinutes":10,"compareClusters":true,"includeDeployments":true}
```

All seven connections now reuse the shared Matrix tool server. Hunan-specific
RocketMQ console calls remain a dedicated shared-runtime module because their
console API differs from the normal Matrix MQ API. Each connection still uses
its existing login, proxy and session cache. Capability discovery reads
registered tools without querying hospital systems. Runtime permission and
coverage are reported per query.

To install this local package:

```sh
codex plugin marketplace add /Users/xiniuyiliao/.codex/matrix-query-shared/marketplace
codex plugin add matrix-query@matrix-unified-local
```

Run the offline regression tests with `node --test tests/matrix-unified.test.mjs`.
When `instanceName` is omitted, the unified query resolves every matching
instance in the selected A/B cluster and reads them concurrently, then merges
and time-sorts the results. Supplying `instanceName` restricts the query to one
host for targeted verification. By default all matching instances are queried
concurrently. Set `MATRIX_ZY_BATCH_CONCURRENCY` only when a lower concurrency is
needed for a constrained jump host. Per-host failures remain in `failedHosts`,
and an incomplete batch is reported as `partial` even when it returns zero rows.
Each host now performs directory selection and file reading in one Publish SSH
session, avoiding the previous two-login timeout path.

### Diagnostic trace views and log coverage

For unified `matrix_trace`, use `detail: "summary"` for bounded error spans, slow spans, service statistics and timing coverage; `detail: "focused"` with `focus` selects exact span id, serviceCode or endpointName for node-level details. `detail: "full"` (default) preserves the original tree. `limit` bounds each displayed list. Nested/concurrent durations overlap, so the observed timestamp window is not a critical-path calculation.

For unified `matrix_logs` and `matrix_investigate`, use `logGoal: "error"` for exceptions or `logGoal: "request"` for request entry and trace discovery. Request queries select `app_log` on Matrix and `api_log` on ZY Publish. An explicit `indexMode` takes precedence; use the target's actual log store where it differs.

For capped indexed logs, `coverage.refinement` lists available narrowing filters and optionally sample application and Pod values. `coverage.nextWindows` proposes two overlapping intervals when splitting is possible. Check each result against its actual query scope.

Direct indexed log and trace calls report adapter wait, provider round trip, and result processing in `evidence.timing`. Provider timing includes client setup, authentication, and Matrix request time including response decoding. These timings nest rather than add together.
