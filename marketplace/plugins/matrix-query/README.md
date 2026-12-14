# Sextant 六分仪（Matrix Query）

用六分仪的姿势排查医院业务故障：像用星夹角定出船位一样，用日志、链路、MQ 三源交叉定出故障点——只读 SQL、应用日志、链路追踪、MQ 消息、监控告警、定时任务，统一入口，七个 Matrix 环境开箱即用。

插件 ID 仍为 `matrix-query`（与三宿主既有安装、技能引用和遥测保持兼容），对外名称是 Sextant / 六分仪。

运行在 Qoder / Codex 里作为 MCP 插件，由各宿主的 AI 智能体驱动排查流程；本插件提供全部数据能力与安全边界。

## 支持的医院与能力

| 医院 | 环境 | SQL | 日志 | 链路 | MQ | 监控 | XXL-Job | 告警 |
|---|---|---|---|---|---|---|---|---|
| 余杭一院 | 生产 A/B | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| HBOS 测试 | 测试 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 富阳骨伤 | 生产 A/B | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 同德医院 | 生产 A/B | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 万载 | 生产 A/B | ✅ | ✅ | — | ✅ | ✅ | — | ✅ |
| 湖南胸科 | 生产 A/B | ✅ | ✅ | — | ✅ | ✅ | — | ✅ |
| 浙一 | 生产 | ✅ | Publish 文件 | ✅ | — | — | — | — |

实际可用能力以 `matrix_capabilities` 返回为准；账号无权限的数据源会明确报 `permission_denied`。

## 安装

```sh
unzip matrix-query-plugin-v*.zip && cd matrix-query-plugin-v*
sh install.sh
```

`install.sh` 会：

1. 把共享运行时装到 `${MATRIX_HOME:-~/.matrix-query}/runtime`（已有安装只更新代码，**凭据与缓存保留**）；检测到旧版 `~/.codex/matrix-query-shared` 时会提示迁移
2. 注册 Codex 本地插件市场并安装插件（无 codex CLI 时跳过）
3. 打开配置向导 `http://127.0.0.1:4178/wizard`

**Qoder 用户**：另需在 设置 → 插件 → 本地安装 选择 `plugin/matrix-query`（或 zip）。

## 首次配置

向导四步：选择医院 → 填 Matrix 账号密码（可选代理）→ 测试连接 → 保存。凭据只存在本机 `${MATRIX_HOME:-~/.matrix-query}/config/profiles.json`（权限 0600），不随查询外泄。保存后重启 Qoder/Codex 生效。

已配置的医院随时可重跑向导更新凭据；已填内容会自动带出，密码留空表示保持不变。

## 日常使用

重启后直接用自然语言：

- `列出 Matrix 可用连接`
- `查余杭 hbos-mc 最近十分钟的 A/B 集群错误日志`
- `追踪这个 Tid 的完整链路并找出最慢节点`
- `现在余杭有哪些未恢复的告警？`
- `汇总今天 XXL-Job 失败最多的任务`

复杂故障直接描述现象，智能体会按「错误分布 → 链路 → 日志 → MQ → 数据库」的证据链自动取证。

## 安全边界

- 所有查询**只读**：SQL 仅允许 SELECT/SHOW/EXPLAIN，MQ/XXL-Job 仅查询接口，无任何写入端点
- 本地遥测只记录工具名/医院/错误/耗时，不含业务数据；`MATRIX_USAGE_TELEMETRY=0` 可关闭
- 连接仅监听 127.0.0.1；诊断归档需显式确认

## 更新与卸载

- 更新：用新 zip 重跑 `install.sh`（凭据保留），重启宿主
- 旧版迁移：`node ${MATRIX_HOME:-~/.matrix-query}/runtime/scripts/migrate-runtime-home.mjs`（复制不删除，旧目录可回滚；回滚时以 `MATRIX_HOME=~/.codex/matrix-query-shared` 启动宿主）
- 卸载：`codex plugin remove matrix-query`；Qoder 在设置里停用；删除 `${MATRIX_HOME:-~/.matrix-query}` 清掉全部本地数据

## 故障排查

- 连接失败：跑 `sh install.sh --runtime-only` 后执行 `node ${MATRIX_HOME:-~/.matrix-query}/runtime/scripts/config-ui-server.mjs`，在向导/管理页重新测试连接
- 工具行为疑问：`matrix_health` 检查适配器与认证状态；`matrix_capabilities` 查看该医院实际可用的工具
