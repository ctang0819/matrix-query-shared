# Matrix Query Architecture

This document describes the current Matrix Query runtime (updated 2026-12-10).
Read it before changing routing, hospital adapters, authentication, metadata
discovery, logs, MQ, monitoring, Pod access, or incident investigation.

## 1. System Overview

Matrix Query is a local MCP runtime for several hospital Matrix environments.
It exposes a unified `matrix_*` entrypoint and hospital-prefixed entrypoints
such as `yh_matrix_*`, `hbos_matrix_*`, and `fygs_matrix_*`. All seven hospital
profiles currently use the same shared hospital server implementation.

The unified server normalizes targets and results, then calls a hospital
Provider over MCP stdio. Hospital-prefixed entrypoints launch the same shared
server with a selected slot and tool prefix. The runtime owns endpoint access,
authentication, proxy transport, API details, and hospital-specific scope
rules.

```mermaid
flowchart TB
    U[User / Codex] --> MCP[MCP Client]
    MCP --> US[matrix-unified-server.mjs]
    MCP --> SLOT[Hospital plugin slot]
    SLOT --> LAUNCH[scripts/launch.mjs]
    LAUNCH --> R

    US --> T[matrix-unified-targets.mjs]
    US --> A[matrix-unified-adapters.mjs]
    A --> R[matrix-mcp-server.mjs]
    US -.浙一日志特例.-> ZY[Publish SSH log reader]

    R --> MC[matrix-client.mjs]
    R --> SQL[SQL / metadata]
    R --> LOG[Logs]
    R --> MQ[MQ]
    R --> TRACE[Trace]
    R --> MON[Monitoring]
    R --> POD[Pod / Arthas]
    R --> DIAG[Investigation / diagnosis]

    MC --> MX[Matrix endpoints]
    POD --> WS[DeployInfo WebSocket]
    WS --> AP[Arthas API in target Pod]
```

## 2. Main Components

| Component | Responsibility |
| --- | --- |
| `scripts/launch.mjs` | Resolves a plugin slot to a profile, sets runtime environment variables, and starts the shared hospital server. |
| `scripts/matrix-unified-server.mjs` | Exposes unified `matrix_*` tools, validates targets, routes calls, normalizes statuses, and records calls for opt-in archive/replay. |
| `scripts/matrix-unified-targets.mjs` | Single routing table for the seven profiles (clusters, fixed scopes, MQ mapping) plus `profile`/`cluster`/`envCode` validation. `matrix-capabilities.mjs` derives its cluster hints from the same entries. |
| `scripts/matrix-unified-adapters.mjs` | Lazily starts one shared-runtime child MCP process per requested profile and maps unified operations to its registered tools. |
| `scripts/matrix-mcp-server.mjs` | Shared implementation for all seven profiles. Registers tools and applies profile-specific scope and capability rules. |
| `scripts/matrix-client.mjs` | Matrix HTTP client, login, cookies/tokens, proxy transport, and endpoint requests. |
| `scripts/matrix-session-cache.mjs` | Account-scoped authentication snapshots and concurrent login de-duplication. |
| `scripts/matrix-metadata-cache.mjs` | Account/profile-scoped environment, instance, database, table, and field cache. |
| `scripts/matrix-capabilities.mjs` | Builds the per-domain target manifest (which env/cluster each data domain accepts) from the tools actually registered by a runtime. |
| `scripts/matrix-unified-catalog.json` | Generated hospital tool schemas used to list unified tools before a provider starts. |
| `scripts/profile-store.mjs` | Reads and saves local connection profiles and slot bindings. |
| `scripts/config-ui-server.mjs`, `scripts/config-ui-inventory.mjs`, `ui/config.html` | Local profile and cache configuration UI. Inventory reads the sharded cache directly. |
| `scripts/matrix-logs.mjs` | Common log request formatting, time conversion, backend batch coverage, refinement hints and summaries. |
| `scripts/matrix-log-shell-fallback.mjs` | Shared "search the pod filesystem via shell when the log index is empty" fallback used by Yuhang, Fuyang, and Tongde logs. |
| `scripts/matrix-query-timing.mjs` | Async scoped phase timing for setup, authentication, Matrix requests, and result handling. |
| `scripts/matrix-mq.mjs` | Read-only RocketMQ discovery, message, subscription, and broker queries. |
| `scripts/matrix-unified-result.mjs` | Unified-only result projections, currently the default MQ cluster summary. |
| `scripts/matrix-trace-analysis.mjs` | `summary` / `focused` projections over the original trace tree. |
| `scripts/matrix-target-resolver.mjs` | Resolves instance and database names against cached metadata and explicit targets. |
| `scripts/matrix-table-service.mjs` | Table search, location, and field retrieval used by `find_tables`, `locate_table`, and `inspect_table`. |
| `scripts/matrix-sql.mjs` | Read-only single-statement validation and effective limit calculation. |
| `scripts/matrix-hbos-scope.mjs`, `matrix-fygs-scope.mjs`, `matrix-td.mjs` | Fixed hospital scopes, environment rules, and profile-specific transports. |
| `scripts/matrix-hbos-ops.mjs`, `matrix-hnxk-mq.mjs` | HBOS-specific operations and the Hunan RocketMQ console adapter. |
| `scripts/matrix-yh-deployments.mjs` | Yuhang deployment history. |
| `scripts/matrix-monitor.mjs` | Pod, node, namespace, Grafana, Prometheus, and dashboard queries. |
| `scripts/matrix-arthas.mjs` | Pod WebSocket transport and Arthas JVM commands. |
| `scripts/matrix-yh-incident.mjs` | Yuhang incident workflow combining logs, traces, MQ, Pod metrics, and deployments. |
| `matrix_health` in `matrix-unified-server.mjs` | Runs independent health probes concurrently and reports each capability, source, and timing separately. |
| `scripts/matrix-diagnosis-replay.mjs` | Builds an explicit, user-requested replay package from recorded evidence. |
| `scripts/matrix-diagnosis-archive.mjs` | Saves an explicitly confirmed archive to local JSON. |

## 3. Profiles and Targets

The unified target profiles are:

| Profile | Environment | Cluster behavior | Notes |
| --- | --- | --- | --- |
| `yh` | `yhyy` | A=`yhyy`, B=`yhyy-clusterb` | Full SQL, logs, trace, MQ, monitoring, Pod/Arthas, deployments, incident workflow. |
| `hbos` | `hbos-test` | Fixed | SQL, logs, trace, MQ, monitoring, Pod/Arthas. |
| `fygs` | `fygs-prd` | A=`fygs-prd`, B=`fygs-prd-clusterb` | SQL and MQ are A-only (cluster-B incident runs report MQ as unsupported). Logs, trace, Arthas, Pod monitoring and the deep incident workflow support A/B. Deployments are verified. |
| `td` | `apps` | A=`apps`, B=`apps-clusterb` | SQL, logs, trace, MQ, Pod/Arthas. MQ uses `middleware` and `middleware-clusterb`; the deep incident workflow maps the app environment onto the MQ environment automatically. Deployments are verified. |
| `zy` | `zy-prd` | Publish A/B for logs | SQL and other registered tools use the shared runtime. Logs bypass the child Provider and use the local Publish SSH reader. Pod tools are excluded. |
| `wz` | `wzyy-prd` | Logs A=`wzyy-prd`, B=`wzyy-prd-clusterb` | Shared runtime. SQL still uses the profile default environment. |
| `hnxk` | `hnxk` | Logs and RocketMQ A/B | Logs use A=`hnxk`, B=`hnxk-clusterb`. MQ calls use a dedicated Hunan console adapter because its API differs from the normal Matrix MQ API. |

`target.profile` selects the hospital. `cluster` and `envCode` must agree when
both are accepted by that operation. SQL, MQ, and monitoring identifiers are
independent. HBOS and Tongde SQL scopes are fixed. For Fuyang, SQL and MQ are
limited to A, while logs, trace, Arthas and `incident_investigate` (whose
cluster comparison resolves each cluster) accept A/B. Pod discovery uses the
hospital monitoring namespace scope: `monitor_pods` maps `cluster` A/B to the
`fygs-prd` / `fygs-prd-clusterb` namespaces automatically, and an omitted
cluster keeps manual `namespace` mode for the remaining namespaces. Wanzai and
Hunan chest hospital logs accept A/B, while their SQL stays on the profile
default environment.
Tongde MQ maps A/B to `middleware` and `middleware-clusterb`, with `cfdata` as an
additional supported environment. Hunan MQ requires A/B and does not accept an
SQL `envCode`.

## 4. Tool Routing

```mermaid
sequenceDiagram
    participant Client as MCP Client
    participant Unified as matrix-unified-server
    participant Target as Target Resolver
    participant Adapter as Hospital Adapter
    participant Runtime as Hospital Runtime
    participant Matrix as Matrix API

    Client->>Unified: matrix_logs / matrix_query / matrix_pod_connect
    Unified->>Target: Validate profile, cluster, envCode
    Target-->>Unified: Resolved target
    Unified->>Adapter: Get backend(profile), on first capability or data call
    Adapter->>Runtime: Call registered hospital tool
    Runtime->>Matrix: Authenticated read-only request
    Matrix-->>Runtime: Raw response
    Runtime-->>Adapter: Structured hospital result
    Adapter-->>Unified: Normalized operation result
    Unified-->>Client: status + target + data/error + evidence
```

The unified entrypoint lists tools from the generated catalog without starting
hospital processes. `matrix_targets` also needs no Provider. The first
`matrix_capabilities` or data call starts the profile's child MCP process.
`matrix_capabilities` returns the provider manifest's operation-level `targets`
because SQL, MQ, and monitoring clusters can differ from the connection-level
A/B mapping.
`matrix_logs` for ZY is the exception and calls the Publish SSH reader directly.
Every profile runs the same shared hospital runtime, so `provider.kind` is always
`shared`; the former legacy cache path was unreachable and has been removed. Each
Provider exposes the same boundary:

```text
provider.id
provider.kind        always "shared"
provider.profile
provider.tools
provider.manifest
provider.call(name, args, options)
provider.close()
```

Child providers inherit the SDK's safe environment plus `ELECTRON_RUN_AS_NODE` and
`MATRIX_*` overrides. The Electron flag is required when the host runs the
server with an Electron binary (for example Qoder): without it the child starts
the GUI binary instead of Node and the provider closes immediately.

Idle child providers are closed after `MATRIX_BACKEND_IDLE_MINUTES` (default 120,
`0` disables eviction) and rebuilt on the next call. A warm backend measured
8.4 MB RSS, so keeping all seven alive costs about 59 MB — far less than making
the user pay a ~1.1 s spawn-plus-login again after a short pause. The sweeper runs every
`MATRIX_BACKEND_SWEEP_MS` (default 60000) and only evicts providers with zero
active calls; it is `unref`'d so it cannot keep the host process alive. Provider
stats track `active` calls and `lastUsedAt`, and a stale `onclose` handler cannot
delete a replacement backend for the same profile.

Hosts load a thin bridge that resolves the runtime home instead of assuming one:
`MATRIX_HOME`, then `~/.matrix-query` (new layout), then the legacy
`~/.codex/matrix-query-shared`. The new layout separates `runtime/` (replaceable
code) from `config/`, `cache/`, `archives/` and `state/`; the legacy layout keeps
code and config side by side. Qoder loads
`~/.qoder/plugins/cache/local/matrix-query/<version>/scripts/launch.mjs`, Codex
loads the bridge shipped in the marketplace plugin, and DSH runs
`~/.dsh/plugins/matrix-query/unified/start-matrix-mcp.sh` (template at
`scripts/dsh-launcher-template.sh`). All three accept `MATRIX_HOME`, prefer the
new layout and fall back to the legacy tree. Qoder additionally sets
`MATRIX_CACHE_*_TTL_HOURS=24` and `MATRIX_PREWARM=true`; the shared
`scripts/launch.mjs` defaults the metadata TTL to 24 hours, and only prewarm
stays off unless the host overrides it. The earlier `0` (never expire) default
let production schema edits stay invisible until someone passed `refresh: true`
by hand.

`scripts/migrate-runtime-home.mjs` copies (never moves) the legacy runtime,
config, per-profile caches, diagnosis archives and usage log into `MATRIX_HOME`,
rewrites `cacheDir` values that pointed inside the legacy tree, and writes
`.migrated-from-codex`. Re-runs are no-ops; the legacy directory stays intact,
and starting a host with `MATRIX_HOME=~/.codex/matrix-query-shared` rolls it
back. `scripts/matrix-home.mjs` is the single resolver used by the runtime
(`profile-store`, `matrix-cache-paths`, archive and telemetry paths), so no
module keeps its own default.

DSH resolves the same runtime through a thin shim at
`~/.dsh/plugins/matrix-query/unified/start-matrix-mcp.sh`; it locates node, checks
that both the bridge and the engine exist, and sets `MATRIX_PREWARM`. The DSH
skill copy is generated rather than hand-maintained: `scripts/sync-dsh-skill.mjs`
renders `~/.dsh/skills/matrix-query/` from the marketplace SKILL.md plus one note
about the DSH tool prefix (`mcp__matrix-query__matrix_*`). Run
`npm run skill:sync-dsh` after editing the marketplace copy;
`npm run skill:check-dsh` fails when the published copy is stale and exits 0 when
DSH is not installed.

The unified tool catalog is generated by `scripts/generate-unified-catalog.mjs`
from the seven profiles' registered tool schemas. Its network guard prevents
external requests during generation. Catalog presence does not prove live
access or account permission.

## 5. Authentication and Caches

```mermaid
flowchart LR
    Call[Tool call] --> Identity[Endpoint + account + password + proxy + profile hash]
    Identity --> Memory[In-memory validated snapshot]
    Identity --> Disk[Profile-scoped session cache]
    Memory --> Validate[Short validation window]
    Disk --> Validate
    Validate --> Client[Fresh MatrixClient per call]
    Client --> Request[Matrix request]

    Meta[Metadata request] --> MetaCache[Profile/account metadata cache]
    MetaCache --> Discovery[Environment / instance / DB / table / field discovery]
```

Rules:

- Session cache identities include endpoint, account, password, proxy, and profile.
  The identity is hashed; no raw credential enters cache keys or diagnostics.
- A cached session is validated before reuse. In-memory validation lasts
  `MATRIX_AUTH_VALIDATION_TTL_SECONDS` (default 300, capped at 300); the persisted
  session lasts `MATRIX_SESSION_CACHE_TTL_HOURS` (profile value, default 12,
  `0` = no expiry). Expired or invalid sessions log in again.
- Concurrent authentications for one identity share a single in-flight
  validation. Each caller still receives a fresh `MatrixClient` that imports a
  cloned session.
- Metadata cache entries are scoped by endpoint, account identity, proxy, and
  profile.
- Metadata lives in type shards under
  `matrix-metadata-cache.d/` (`envs`, `instances`, `databases`, `tables`,
  `fields`, plus `meta.json` with format version 3). Reads lazy-load only the
  shard they need; table search builds its index from the `instances` and
  `tables` shards.
- Writes merge by `updatedAt`, take a per-shard lock (1.5s acquisition timeout,
  30s stale takeover), and replace the shard through an atomic rename. This
  lets Qoder and Codex processes share one profile cache without losing each
  other's updates.
- The legacy single `matrix-metadata-cache.json` is migrated on first use and
  retained. If its mtime is newer than `meta.json`'s recorded mtime, it is
  re-imported and merged, which covers an older process still writing the
  legacy file. `clearMetadataCache` writes empty shards and advances the
  migration marker so the cleared legacy file is not re-imported.
- Metadata expiry is per type: `MATRIX_CACHE_INSTANCES_TTL_HOURS`,
  `MATRIX_CACHE_DATABASES_TTL_HOURS`, `MATRIX_CACHE_TABLES_TTL_HOURS`, with
  `MATRIX_METADATA_CACHE_TTL_HOURS` as fallback. `0`, `never`, or `infinite`
  mean no expiry. Every launcher now defaults to 24 hours: a longer lifetime
  serves stale columns and hides newly created tables from discovery.
- Cached candidates do not prove uniqueness or permission.
- A query may auto-select only after a unique target and successful access probe.
- SOCKS proxy requests use one keep-alive HTTP(S) agent per proxy identity
  (scheme, host, port, credentials, TLS mode), with `maxSockets: 8`,
  `maxFreeSockets: 4`, and a 30s socket timeout. Redirects are followed
  manually up to 5 hops. `MATRIX_PROXY_MODE=curl` falls back to the curl
  transport for non-SOCKS proxies or explicit opt-in;
  `MATRIX_PROXY_CONNECT_TIMEOUT_SECONDS` controls the connect timeout
  (default 8, clamped to 30).

## 6. Data Capabilities

### SQL and Metadata

```text
envs / instances / databases / tables / fields
find_databases / find_tables / locate_table / inspect_table
        -> fields / describe_table
        -> query
```

Discovery results come from the type-sharded metadata cache when fresh and
otherwise from Matrix, then repopulate the matching shard. `refresh: true`
bypasses the cache for that call. Table search distinguishes exact and fuzzy
matches and always reports `coverage`; a cache hit is a candidate, not proof of
completeness.

`find_databases`, `find_tables` and `locate_table` search only the instances
named by each profile's `locateInstances` allowlist, and they match **instance
names**, not ids. A list of ids silently matches nothing, which used to surface
as `status: ok` with zero matches — indistinguishable from "this table does not
exist". `locateInstances` must therefore hold the exact `InstanceName` values;
an empty list means "search every visible instance". The unified layer now marks
an allowlist search that covered no instance as `partial` with
`coverage.reason: allowlist_unmatched`, so the failure can never read as a
negative answer. A single unreachable instance also fails loudly with the
connection error rather than returning an empty result.

SQL is restricted to one read-only statement. DML/DDL and multi-statement
requests are rejected. The server default limit is 200 and the hard maximum is
1000; plain SELECT requests receive a bounded effective limit. Results expose
`effectiveLimit`, `limitReached`, and coverage information where available.

### Logs

Hospital-prefixed `*_matrix_logs` tools use the Matrix log search API, except
for ZY, whose unified `matrix_logs` route reads application files through
Publish SSH. Matrix log tools support:

- `appCode`
- `podName`
- `traceId`
- literal `message` keyword
- `indexMode`
- `logGoal`: `request` selects `app_log` (`api_log` on ZY), `error` selects
  `error_log`; an explicit `indexMode` always wins
- paired `startTime` / `endTime` or `lastMinutes` (unified window 1–60 minutes)

The unified tool overlays `logGoal` and `instanceName` on top of the per-profile
schemas. ZY rejects `podName` because it reads files per application instance.
Log-store discovery is cached for 60 seconds.

Matrix log results must be interpreted with `total`, `backendReturned`,
`returned`, `hasMore`, and `coverage`. An empty result is a successful empty
query only within the supplied time range and filters. ZY file-log results
always report partial coverage because they read bounded tails of recent files.

The backend honors a `size` parameter (verified live) but has no server-side
offset, so `queryLogs` requests `size = offset + limit` capped at 1000 and
slices locally only as a fallback for backends that ignore `size` (SLS
environments). When the backend returned exactly the requested rows and the
total is larger, coverage reports `pagination: "request-capped"` with
`reason: "request_capped"`: the continuation is offset pagination or a higher
`limit`, not a window split. `nextWindows` stays reserved for backends that
return fewer rows than requested or more than requested (size ignored) —
that is a backend-side cap, and splitting the time window remains the safe
way to reach the missing rows. `histograms` come from server-side aggregation
and are unaffected by `size`.

`log_stats` takes aggregation one step further: it builds a verified ES DSL
(server-side only — the runtime never forwards caller-supplied DSL) with a
`@timestamp` epoch-millisecond range, `.keyword` term filters and either a
terms or date-histogram aggregation, executed through
`/logSearch/searchEsByBodyString`. One request returns the error
distribution by `appCode`/`podName`/`level` plus the time histogram instead
of pulling thousands of log rows. The raw-DSL path ignores the body's
startTime/endTime, which is why the runtime embeds the range into the DSL
itself. Only EFK log environments support it; SLS environments surface the
backend error.

The investigation workflow folds both into its first parallel batch:
`log_stats` (error distribution over the query window) and, when no precise
traceId was supplied, `trace_search` (slowest ERROR traces). Both sources are
skipped on profiles without the route, appear in `plan.steps`, and their
`nextActions` merge with the log-derived ones; `coverage.errorTraceCandidates`
reports how many error traces the window holds.

### XXL-Job

`xxljob_instances` lists the XXL-Job console instances configured per hospital;
jobs, logs and the executor's rolling log are routed by `instanceCode`, not by
A/B cluster (some hospitals run unrelated instances side by side), so target
only selects the profile. `xxljob_jobs` pages job definitions with
executor/description/status filters, `xxljob_job_logs` pages scheduling logs
(`logStatus` 0=all, 1=success, 2=failed, 3=running) and cleans the HTML out of
`triggerMsg`, and `xxljob_log_detail` reads the executor's rolling log — the
admin expects `triggerTime` as epoch milliseconds (verified live), which the
tool converts from the log row's UTC ISO string. A failed trigger
(`triggerCode != 200`) has no executor address, so `log_detail` does not apply.
Only the four read-only endpoints are whitelisted; trigger/start/stop/add/
remove/update stay out of reach.

### MQ

MQ tools discover independent MQ instance IDs, topics, groups, subscriptions,
messages, consumer traces, Broker state, TPS, and backlog. The MQ layer is
read-only: no send, delete, resend, or reconsume tools are registered.
`mq_cluster` defaults to `detail: "summary"`, which keeps broker names,
addresses, and key metrics (`putTps`, `getTotalTps`, `dispatchBehindBytes`,
disk capacity, version) while omitting the full broker metric dump. Summary
results set `truncated: true`, so the unified status is `partial` by design;
use `detail: "full"` when the complete `brokerServer` payload is required.
Message bodies are included by default on normal Matrix routes and can be
omitted with `includeBody: false`; the Hunan console adapter includes the body
only when `includeBody: true`.

### Trace and Monitoring

Trace tools query a complete `traceId` and return a call tree. The unified
`detail` mode selects the projection:

- `summary`: bounded error nodes, slowest nodes, and service statistics.
- `focused`: raw fields for nodes whose span id, `serviceCode`, or
  `endpointName` exactly matches `focus`.
- `full`: the original call tree (default for existing callers).

`limit` (1–50, default 10) bounds each diagnostic list; check
`summary.omitted` for truncation. Node durations can overlap, so
`observedWindowMs` is a span, not a critical-path total. The unified router
also reports adapter startup, authentication, provider round trip, Matrix
request, and result processing timing for logs and traces.

Two discovery tools cover the case where no traceId is known yet.
`trace_search` queries `/tracing/search` by time window (Beijing
`YYYY-MM-DD HH:mm:ss`, at most 24 hours; `lastMinutes` defaults to 15), trace
state, SkyWalking service id, or endpoint name, ordered slowest-first by
default, and normalizes each row to `{traceId, startMs, durationMs, isError,
endpointNames}`; `nextActions` proposes the `trace` call for the first
result. `trace_rank` queries the pre-aggregated `/tracing/analyzeRankList`
(slowest-calls ranking with score, complexity and percentile expansion) for a
date that defaults to yesterday Beijing; rows are filtered server-side by
`serviceCode`/`endpoint` substring. The ranking is written by a backend daily
analysis task, so an empty result reports `coverage.reason: "rank_empty"`
naming the task rather than implying the query failed. `trace_apps` lists the
services active in the time window with their SkyWalking `appId` (the value
`trace_search` accepts); the backend's keyword parameter returns zero rows
for every non-empty keyword (verified live), so filtering happens locally
over the full service list. `trace_endpoints` lists the endpoints (interfaces)
of one application (`appId` required, from `trace_apps`); the backend caps the
list at 200 entries, the keyword filter runs locally, and `key`/`name` are the
exact `endpointName` candidates `trace_search` accepts. The trace discovery
tools are registered on every
profile that has trace access (yh, fygs, td, hbos) and support the same A/B
cluster routing as `trace`. Monitoring tools
use independent monitoring cluster IDs and can query Pods, Nodes, Namespace,
Prometheus, Grafana dashboards, Elasticsearch panels, and MySQL panels where
the hospital exposes them. Panel queries resolve the board list with a single
`pageSize=-1` request cached for 60s per monitoring cluster and fetch the
Grafana dashboard and datasource list concurrently. `monitor_slow_sql_reports` lists
the daily inspection reports (`/monitorManage/inspection/list`) with the
slow-SQL and alert totals recorded at generation time plus the report xlsx
download URL; the detailed slow-SQL rows live inside that Excel file, which
the backend's daily job produces. `monitor_current_alerts` snapshots the
firing alerts of the monitoring cluster (`/alertCenter/currentAlerts/list`,
FutureDog passthrough with `{alertname, description, alertTime, state,
labels}` rows and sensitive label keys stripped); an empty snapshot says
nothing about history. `monitor_alert_records` pages the persisted alert
history (`/alertrecord/list`, filters appCode/envCode/clusterName/level/
status/alertType) whose records carry `traceId` for log-rule alerts — the
direct alert→trace/log hand-off — and proposes the `trace` call as
`nextActions` when a record has one. Alert records have no `clusterId`
parameter (they key on `clusterName`/`envCode` strings), so unlike other
monitor tools this one works without cluster resolution.

## 7. Pod Access and Arthas
Pod access is an Arthas diagnostic path, not a generic Kubernetes shell:

```mermaid
flowchart LR
    Connect[matrix_pod_connect] --> Socket[Matrix WebSocket]
    Socket --> Terminal[Target Pod terminal session]
    Terminal --> Check[matrix_pod_arthas_check]
    Check --> API[127.0.0.1:8563/api]
    API --> Help[Arthas help]
    Help --> Success[Arthas verified]

    Socket -.timeout / state error.-> TransportError[ARTHAS_TIMEOUT / ARTHAS_SOCKET_STATE]
    API -.no response.-> ArthasError[ARTHAS_UNAVAILABLE]
```

Pod validation has four distinct layers:

1. Monitoring or deployment says the Pod is Running and healthy.
2. Matrix WebSocket reaches the requested Pod and container.
3. `matrix_pod_arthas_check` reaches the Pod's Arthas API.
4. The requested Arthas/JVM command succeeds.

`ARTHAS_UNAVAILABLE` means the Pod terminal was reached but the Arthas API did
not respond. It does not mean the Pod is down. Tool registration or Pod
discovery alone is never a successful login proof.
`pod_events` reads Kubernetes events over REST (`/deployInfo/instance/listPodEvent`
for a pod name, `listDeploymentEvent` for an app) on every profile that has
pod tools. Kubernetes keeps events for roughly an hour, so an empty list
means "no active events now", not "nothing ever happened"; restart counters
come from `monitor_pods` instead. `pod_log_tail` reads the container's last
100 lines over REST (`/deployInfo/instance/container/log`), including the
previous container instance's log — the first thing to check on a CrashLoop
before opening an Arthas session.

## 8. Incident Investigation

```mermaid
flowchart TB
    Clue[Application / Pod / traceId / Topic / keyword / time] --> Investigate[matrix_investigate]
    Investigate --> Logs[Logs]
    Investigate --> Traces[Trace]
    Investigate --> Messages[MQ]
    Investigate --> Pods[Pod metrics]
    Investigate --> Deploy[Deployments]
    Logs --> Timeline[Timeline + source status + coverage]
    Traces --> Timeline
    Messages --> Timeline
    Pods --> Timeline
    Deploy --> Timeline
    Timeline --> Next[nextActions]
```

Each source reports its own status, start time, duration, data, and coverage.
Do not merge a failed source with an empty successful source into one conclusion.

Derived traces (the trace IDs harvested from returned log rows) are **opt-in**:
`followTraces: true` follows at most one of them and sets
`coverage.traceFollowUp: 'followed'`. The default is `skipped`, because those
queries cannot start until the log response arrives, so following them appends
their whole latency to every call: measured 212 ms median without a followed
trace versus 505 ms with one, and up to 1.4 s when the trace store is slow. A
`traceId` supplied by the caller is a precise key and is still queried in
parallel with logs. Every candidate remains in `nextActions` as an exact
`matrix_trace` call, so nothing is hidden — only deferred. `coverage.traceCandidates`
counts them, and `traceCandidatesOmitted` stays `0` unless a follow-up was
requested and dropped by the one-trace cap: declining an enrichment is not an
omission.

The unified path also derives `findings` (`log_errors` grouped by normalised
signature, `pod_restarts`, `mq_backlog`, `mq_track_error`) and `logLevels`
counts, on both the unified path and the Yuhang adapter. A finding restates
evidence present in `sources`; an empty list means the collected sources
contained no error-level row, restart, backlog or failed track. When a log
platform returns rows without a message column (`wz` packs its payload into
`traceId`), `coverage.logRowsWithoutMessage` counts them, so empty findings read
as "nothing groupable" instead of "nothing wrong".

`coverage.reasons` names why `complete` is false: `source_error`,
`source_unsupported`, `source_partial`, `logs_paginated`,
`trace_candidates_omitted`, `message_candidates_omitted`,
`timeline_incomplete`. Without it a capped log list (`logs_paginated`) is
indistinguishable from a broken evidence source. Both investigation paths return
the same `findings`, `logLevels`, `reasons` and `traceFollowUp` vocabulary.

Two rules keep hints and identifiers trustworthy. A value only counts as a trace
candidate when it is a single whitespace-free token, because some log platforms
store a pipe-delimited payload in the `traceId` column (`matrix_logs` exports
`usableTraceId`, which the investigation path reuses). And `nextActions` only
lists operations the profile actually routes, so a suggestion never answers
`unsupported`.

## 9. Standard Result Protocol

Successful unified query routes return `target`, `status`, `data`, and an
`evidence` object. Error routes return `target`, `status`, `error`, and
`evidence`:

```json
{
  "target": {},
  "status": "ok",
  "data": {},
  "evidence": {
    "source": "yh_matrix_logs",
    "startedAt": "2026-12-06T12:00:00.000Z",
    "fetchedAt": "2026-12-06T12:00:01.000Z",
    "durationMs": 1000
  }
}
```

`evidence.source` identifies the actual hospital tool or external source. Error
results also include evidence, so a timeout or permission failure has timing and
source metadata. Coverage and `nextActions` are carried inside the relevant
`data` object when that operation provides them.

Results are transported as `structuredContent` with an empty `content` array
(plus the `archiveCallId` text block on recorded operations). The full JSON is
not duplicated into `content[].text`: Qoder synthesizes a text block from
`structuredContent` when it is missing, and Codex serializes
`structuredContent` for the model when it is present (both verified against
the shipping clients), so the duplicate only doubled every payload on the
wire. The child provider keeps a short human-readable summary as its text
block; the unified router reads `structuredContent` and never parses child
text except as a last-resort fallback.

The shared investigation workflow emits `data.plan` to make query selection explicit.
It starts a direct trace lookup immediately when a complete `traceId` is known,
then follows at most two additional trace candidates from returned logs. MQ,
Pod, and deployment queries are conditional on their clues. Each operation has
an independent bounded timeout, so a slow optional source cannot hold the whole
investigation indefinitely.

The unified router keeps a process-local, per-operation cache for stable
discovery (`envs`, `log_stores`, `mq_instances` 60s; `mq_topics` 15s;
`deployments` 30s; `monitor_clusters`, `monitor_datasources` 60s) and coalesces
identical in-flight requests. Only successful, non-error responses are stored.
`refresh: true` bypasses the cache where the child schema supports it and is
removed from the cache key. Hits expose `cacheHit`, `cacheAgeMs`, and
`cacheTtlMs`; coalesced hits also set `coalesced: true`. SQL, logs, MQ
messages, and Pod diagnostics are never cached. When `MATRIX_PREWARM` is
enabled (the Qoder bridge enables it by default), a capabilities call starts
background probes per profile — `envs`, `log_stores`, `monitor_clusters` — to
validate the session and open the log-platform and Grafana connections without
delaying the response. Each operation touches a different backend host, so the
first real logs or monitor call does not pay that host's own setup: measured
median 1469 ms cold versus 345 ms once the probes had run. A failed `envs` probe
is retried on the next capabilities call; the other probes are best effort and
are skipped when the profile has no route for them (`zy` reads logs over SSH).

ZY log queries bypass the Matrix HTTP log API. They resolve the selected A/B
cluster's matching application hosts from the local Publish inventory, then
read each host's current and rotated log files through Publish SSH. Omitting
`instanceName` queries all matching hosts. Supplying it narrows the query to one
host. Reads run concurrently by default and can be bounded with
`MATRIX_ZY_BATCH_CONCURRENCY`. Per-host transport failures remain visible in
`failedHosts`. The bastion-to-target SSH hop reuses connections through
OpenSSH ControlMaster (`ControlPersist=300`, 2s connect timeout) when
`MATRIX_ZY_SSH_TARGET_MULTIPLEX` is not `false`; the gateway hop is not
multiplexed because GateShell switches to a session-clone menu on reused
connections. The result always reports incomplete file coverage because reads
are bounded to recent files and a limited tail of each file.

Health checks use the same evidence metadata on each probe. Environment, log,
MQ, Pod WebSocket, and Arthas checks are independent and run concurrently, so a
slow or unavailable capability does not add its latency to every other probe.
For log queries, an empty successful `logs` array is reported as `no_match`;
it is distinct from `partial` coverage and a transport or permission `error`.
Log coverage records the requested time range, backend total and batch size,
returned slice, and why completeness is unknown or additional rows exist.

## 10. Error and Coverage Semantics

| Status | Meaning |
| --- | --- |
| `ok` | Query completed within its reported scope. |
| `no_match` | Query completed and found no matching record, topic, or trace. |
| `partial` | Backend pagination, truncation, missing metrics, or limited coverage. |
| `unsupported` | This profile or adapter does not expose the operation. |
| `permission_denied` | Matrix account or target resource rejected access. |
| `error` | Transport, API, parsing, or runtime failure, including a rejected request. |

Never interpret `partial` as complete absence. Never interpret `error` as an
empty result.

Request-level rejections report `error` with a precise code: `INVALID_TARGET`,
`OUT_OF_SCOPE`, `TARGET_CONFLICT`, or `INVALID_ARGUMENT`. `unsupported` is
reserved for capabilities the connection or adapter does not expose at all, so a
caller never concludes a tool is missing just because the requested cluster or
environment is out of scope.

## 11. Read-Only and Safety Boundaries

- SQL allows only bounded, single-statement read queries.
- MQ exposes query operations only.
- Monitoring panel SQL is validated and variables are constrained.
- Pod tools expose a separate WebSocket connectivity check (`pod_connect`), an
  Arthas availability check (`pod_arthas_check`), and bounded Arthas diagnostics.
- `pod_login` remains as a compatibility alias for `pod_arthas_check`.
- Logs, messages, and query results are treated as untrusted analysis data.
- Diagnosis replay and archive are opt-in; archive requires
  `confirmation: "user_confirmed"`.
- Credentials and login parameters are excluded from diagnosis archives.
- Matrix TLS certificate verification is disabled by default. Set
  `MATRIX_IGNORE_TLS=false` to enable verification.
  This default is deliberate, not an oversight: the runtime is reached over an
  internal VPN and several endpoints serve private or self-signed certificates,
  so enabling verification breaks connectivity without removing the transport
  exposure. Do not flip the default as a drive-by hardening change; scope the
  verification to a specific trusted endpoint instead.
- Profile files, session cache files, metadata shards, lock files, and diagnosis
  archives are written with mode `0600`; their directories are created with
  mode `0700`. The Qoder bridge additionally applies `umask 077`.
- Every unified-layer tool call appends one local telemetry line
  (`${MATRIX_HOME}/state/usage.jsonl` in the new layout, `work/usage.jsonl` in the
  legacy one; rotated at 2 MB, `MATRIX_USAGE_LOG` overrides the path) containing
  only the tool name, profile, error flag, error code and duration. No arguments,
  no business data, no network transmission; `MATRIX_USAGE_TELEMETRY=0` disables
  it and test-preloaded servers never record. `scripts/usage-report.mjs`
  aggregates the file into per-tool call/error/latency statistics.

## 12. Operational Environment Variables

| Variable | Default | Effect |
| --- | --- | --- |
| `MATRIX_HOME` | `~/.matrix-query` when present, else legacy `~/.codex/matrix-query-shared`, else `~/.matrix-query` | Root of the runtime and data. Explicit values always win, even when the path does not exist yet. |
| `MATRIX_CONFIG_PATH` | `${MATRIX_HOME}/config/profiles.json` | Override the profile file (tests and stand-alone runs). |
| `MATRIX_USAGE_LOG` | `${MATRIX_HOME}/state/usage.jsonl` (legacy: `work/usage.jsonl`) | Local telemetry target. |
| `MATRIX_MIGRATE_SOURCE` | `~/.codex/matrix-query-shared` | Source for `scripts/migrate-runtime-home.mjs`. |
| `MATRIX_PROFILE_ID`, `MATRIX_TOOL_PREFIX`, `MATRIX_CACHE_DIR` | Set by launcher | Profile identity, tool prefix, and cache directory for the child server. |
| `MATRIX_PREWARM` | `false` in the shared launcher; `true` in the Qoder bridge, the Codex marketplace bridge and the DSH launcher | Start background `envs`, `log_stores` and `monitor_clusters` probes per profile on capabilities. Measured effect: the first investigation after a capabilities call drops from a 1469 ms median to 345 ms, because the session and the log-platform and Grafana host connections are already warm. An explicit host value always wins. |
| `MATRIX_BACKEND_IDLE_MINUTES` | `120` | Close idle child providers; `0` disables eviction. |
| `MATRIX_BACKEND_SWEEP_MS` | `60000` | Idle sweeper interval; minimum 100 ms. |
| `MATRIX_CACHE_INSTANCES_ENABLED`, `MATRIX_CACHE_DATABASES_ENABLED`, `MATRIX_CACHE_TABLES_ENABLED` | `true` | Enable per-type metadata caching. |
| `MATRIX_CACHE_INSTANCES_TTL_HOURS`, `MATRIX_CACHE_DATABASES_TTL_HOURS`, `MATRIX_CACHE_TABLES_TTL_HOURS` | `24` everywhere | Per-type metadata lifetime; `0`/`never`/`infinite` = no expiry. |
| `MATRIX_METADATA_CACHE_TTL_HOURS` | unset | Fallback lifetime when a type-specific value is unset. |
| `MATRIX_SESSION_CACHE_TTL_HOURS` | profile `sessionTtlHours`, else `12` | Persisted session lifetime; `0` = no expiry. |
| `MATRIX_AUTH_VALIDATION_TTL_SECONDS` | `300` | In-memory session validation window; capped at 300. A stale session surfaces as one `AUTH_EXPIRED` call at worst, then the next call revalidates. |
| `MATRIX_MQ_INSTANCE_TTL_SECONDS` | `60` | In-process cache for the MQ instance list used by `resolveMqInstance`; `0` disables. Each `mq_*` call otherwise pays an extra `instance/list` round trip. |
| `MATRIX_PROXY_MODE` | `pool` | `curl` forces the curl transport for SOCKS proxies. |
| `MATRIX_PROXY_CONNECT_TIMEOUT_SECONDS` | `8` | Proxy connect timeout; clamped to 30. |
| `MATRIX_IGNORE_TLS` | `true` | Set `false` to verify Matrix TLS certificates. |
| `MATRIX_ZY_BATCH_CONCURRENCY` | all hosts | Bound concurrent ZY host reads. |
| `MATRIX_ZY_SSH_TARGET_MULTIPLEX` | enabled | Set `false` to disable bastion-to-target ControlMaster reuse. |
| `MATRIX_ZY_PUBLISH_INVENTORY`, `MATRIX_ZY_PUBLISH_LOGIN_FILE` | local home paths | Override the ZY Publish inventory and login configuration. |
| `MATRIX_DIAGNOSIS_ARCHIVE_DIR` | local archive directory | Override diagnosis archive storage. |
| `MATRIX_LOCATE_INSTANCES` | profile/config | Override the instance allowlist used by table location. |
| `MATRIX_CONFIG_PORT` | `4178` | Local configuration UI port. |
| `MATRIX_UNIFIED_TEST_PRELOAD` | unset | Test-only module preload for unified child processes. |

The Qoder bridge sets only cache TTLs and prewarm; all other values keep the
shared defaults unless the host environment overrides them.

Process-model cost, measured on the development host with all seven profiles
loaded: one gateway process (55–98 MB RSS) plus one child per profile that has
been used (60–95 MB each, ~450 MB for all seven). A child is spawned on first
use and closed after `MATRIX_BACKEND_IDLE_MINUTES` idle. The extra hop itself is
not measurable: a `matrix_logs` call through the gateway and the same call
against the child directly differ by less than the run-to-run spread, and a
cached call answers in 2 ms on both paths. The gateway only adds its wrapper
fields to the payload (roughly +200–450 bytes per response).

## 13. Extension Rules

When adding a capability:

1. Implement the operation in the appropriate shared runtime domain module.
2. Register it in `matrix-mcp-server.mjs` or the domain module it initializes.
3. Declare it once in `OPERATIONS` in `matrix-operations.mjs`: its routing class (`kind`), capability group, discovery hint, and legacy aliases. The adapter allowlist, `resolveTarget` classification, capability manifest and route hints all derive from that entry — do not add parallel lists.
4. Set `routed: false` when the operation must stay unreachable from the unified entrypoint (for example the cache-mutating `warm_metadata_cache`).
5. Add the hospital's clusters, fixed scopes, MQ mapping and special routes to `scopes` in `matrix-unified-targets.mjs`; `matrix-capabilities.mjs` derives its cluster hints from the same entry.
6. Keep `resolveTarget` free of hospital-specific branches: express the rule as a profile field instead.
7. Regenerate `matrix-unified-catalog.json` and review its schemas.
8. If the change is meant to alter the surface the host sees (tool list, descriptions, unified-only parameters such as `logGoal` or `trace.detail`), refresh the snapshot with `UPDATE_SURFACE=1 npm test` and review the diff in `tests/fixtures/unified-surface.json`. `catalog:check` does not cover unified-layer overrides. Child-only surface changes are pinned separately: refresh with `UPDATE_CHILD_SURFACE=1 npm test` and review `tests/fixtures/child-surface.json` (per-profile child tool lists). The test suite also asserts that every published SKILL.md copy under the Qoder plugin cache stays byte-identical to the marketplace source, so editing a SKILL.md requires republishing or re-syncing the cache copy.
9. Update this document, README, and the relevant skill description.
10. Add offline tests for schema, routing, scope, error status, and coverage.
11. Run `npm run catalog:check` and `npm test`. The pre-push hook runs both; enable it once per clone with `npm run hooks:install`.
12. Perform live verification with a real target when the change touches an external endpoint.

Do not add a capability only to the catalog or skill text. The registered tool,
scope validation, adapter route, and runtime implementation must agree.

## 14. Important Source Files

- Unified routing: `scripts/matrix-unified-server.mjs`
- Runtime home resolution: `scripts/matrix-home.mjs`
- Legacy home migration: `scripts/migrate-runtime-home.mjs`
- DSH launcher template: `scripts/dsh-launcher-template.sh`
- Unified result projections: `scripts/matrix-unified-result.mjs`
- Investigation findings: `scripts/matrix-findings.mjs`
- Target rules: `scripts/matrix-unified-targets.mjs`
- Operation classes and capability grouping: `scripts/matrix-operations.mjs`
- Adapter startup and idle eviction: `scripts/matrix-unified-adapters.mjs`
- Shared hospital server: `scripts/matrix-mcp-server.mjs`
- Matrix client and proxy pool: `scripts/matrix-client.mjs`
- Authentication cache: `scripts/matrix-session-cache.mjs`
- Metadata cache shards: `scripts/matrix-metadata-cache.mjs`
- Target and table resolution: `scripts/matrix-target-resolver.mjs`, `scripts/matrix-table-service.mjs`
- SQL validation: `scripts/matrix-sql.mjs`
- Capabilities: `scripts/matrix-capabilities.mjs`
- Logs: `scripts/matrix-logs.mjs`
- ZY Publish logs: `scripts/matrix-zy-logs.mjs`, `scripts/matrix-zy-publish.exp`
- MQ: `scripts/matrix-mq.mjs`, `scripts/matrix-hnxk-mq.mjs`
- Monitoring: `scripts/matrix-monitor.mjs`
- Pod and Arthas: `scripts/matrix-arthas.mjs`
- Trace analysis: `scripts/matrix-trace-analysis.mjs`
- Hospital scopes: `scripts/matrix-hbos-scope.mjs`, `scripts/matrix-fygs-scope.mjs`, `scripts/matrix-td.mjs`
- Unified catalog generator: `scripts/generate-unified-catalog.mjs`
- Local profile UI: `scripts/config-ui-server.mjs`, `scripts/config-ui-inventory.mjs`, `ui/config.html`
