# 浙一应用日志

## 调用与范围

使用统一插件 `matrix_logs`，传 `target: {"profile":"zy","cluster":"A"}` 或 B，以及 `appCode`。默认 A、`error_log`、最近 5 分钟、10 条摘要。固定起止时间单次最多一小时，`limit` 为 1–50。`detail: "full"` 当前每条最多 4000 字符，摘要最多 600 字符。`podName` 不适用于此文件查询。

```json
{
  "target": {"profile": "zy", "cluster": "A"},
  "appCode": "adb-service",
  "indexMode": "result_log",
  "startTime": "2026-12-06 10:00:00",
  "endTime": "2026-12-06 10:10:00",
  "message": "待核验的业务编号",
  "limit": 10
}
```

示例时间和关键词需替换为事件证据。支持 `error_log`、`info_log`、`result_log`、`api_log`、`mq_log`、`slow_sql_log`、`console_log`、`db_biz_log`。`traceId` 和 `message` 同时提供时均需命中，当前按日志文本包含关系筛选。

省略 `instanceName` 会并发连接清单匹配的全部应用实例，每台一次 SSH 完成目录选择与读取。指定 `instanceName` 会缩小到该实例，只有证据指向具体主机时才使用。`MATRIX_ZY_BATCH_CONCURRENCY` 可由运行环境限制并发，默认按全部匹配实例并发。按主机保留失败，避免一个失败丢失其他主机结果。

## 应用目录和读取边界

业务日志位于应用对应目录，`/home/admin/logs/bootstrap/` 是启动日志。当前生产读取依次尝试 `/home/admin/logs/<app>-service`、`service-<app>`、`app-<app>`、`<app>`。`adb-service` 的目录键为 `adb`，`app-station-manage` 按服务器应用名 `station-manage` 匹配。

当前远程读取选择第一个存在的候选目录，再查目标文件名前缀，含下一层日期目录和 gzip 文件，按修改时间取最近 5 份，分别截取尾部，总传输预算约 256 KiB。文件选择尚未按故障时间定位。旧时间窗即使筛选正确，也可能未读取对应文件。

现有 JavaScript 目录候选评分支持应用名片段，远程生产读取仍使用上述四个候选。目录缺失或无匹配文件时，继续核验名称包含应用名或部分名称、且含目标业务日志的目录。候选目录应以服务器实际文件验证，首个目录存在但为空时还需检查其他候选。

## 解读结果与补查

- 对照 `totalHosts`、`successfulHosts`、`failedHosts`，失败记录包含主机名、IP 和错误码。`hosts` 包含成功主机与读取字节数。
- `coverage.hostsComplete` 仅针对本次选择出的清单主机。清单存在同名 IP 冲突时还需核对被排除的记录，整体日志 `coverage.complete` 当前保持 false。
- `hosts.file` 当前为 `auto:...` 选择标记，实际文件绝对路径尚未回传。`rotatedFilesRead` 当前为实现标记，无法据此确认实际读过哪些轮转文件。
- `tailTruncated: false` 仅反映聚合缓冲检查，逐文件尾部仍可能被截断。`hasMore: false` 表示已合并记录的分页结束，文件覆盖仍有边界。
- 每台主机最多参与合并 50 条匹配记录，`matchedInRead` 当前统计合并候选数。高 offset 可能遗漏单主机更多命中，优先缩小时间窗和线索。
- 有主机读成功时统一结果为 `partial`，全部失败为 `error`。零命中只表示本次读取片段内未命中。

失败时根据实际错误区分堡垒机连接、认证、Publish 入口、目标 SSH、主机名校验和文件读取。`ZY_SSH_FAILED` 当前也可能包含日志读取或脚本失败，应结合服务器登录与文件证据定位。并发失败需先核验具体主机和错误，再按证据调整并发。文件缺失时核验业务日志目录与日志类型。历史故障需核验对应日期及轮转文件是否实际读取。
