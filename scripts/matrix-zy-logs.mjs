import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLogRequest } from './matrix-logs.mjs';
import { fail } from './matrix-unified-targets.mjs';
import { elapsedMs } from './matrix-query-timing.mjs';

const bridge = fileURLToPath(new URL('./matrix-zy-publish.exp', import.meta.url));
const directory = '/home/admin/logs/bootstrap';
const files = {
  error_log: directory + '/log-error.log', info_log: directory + '/log-info.log',
  result_log: directory + '/log-result.log', api_log: directory + '/log-api.log',
  mq_log: directory + '/log-mq.log', slow_sql_log: directory + '/log-slow-sql.log',
  console_log: directory + '/console_log.log', db_biz_log: directory + '/db_biz.log',
};
const maxBytes = 256 * 1024;
const appPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const hostPattern = /^([AB])-(?:qc-)?([a-z0-9]+(?:-[a-z0-9]+)*)-(\d+)$/i;
const accepted = new Set(['appCode', 'instanceName', 'indexMode', 'traceId', 'message',
  'startTime', 'endTime', 'lastMinutes', 'detail', 'limit', 'offset']);

// EDAS calls this application app-station-manage, while ECS names omit app-.
const hostApp = app => app === 'app-station-manage' ? 'station-manage' : app;

function privateIp(ip) {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const commonLogDirs = new Set(['bootstrap', 'arthas', 'arthas-cache', 'configclient', 'eagleeye', 'hsf', 'metrics', 'pandolet', 'pandora', 'monitor', 'tomcat-monitor', 'vipsrv-logs']);

export function selectZyLogFile(discoveredFiles, appCode, indexMode) {
  const baseName = path.basename(files[indexMode]);
  const app = String(hostApp(appCode)).toLowerCase();
  const baseApp = app.replace(/-service$/, '');
  const tokens = [...new Set(`${app} ${baseApp}`.split(/[^a-z0-9]+/).filter(token => token.length >= 3))];
  const candidates = discoveredFiles.filter(item => path.basename(item.path) === baseName);
  const scored = candidates.map(item => {
    const directoryName = path.basename(path.dirname(item.path)).toLowerCase();
    if (commonLogDirs.has(directoryName)) return null;
    let score = 0;
    if (directoryName === app) score += 100;
    if ([`service-${app}`, `app-${app}`, `${app}-service`, `service-${baseApp}`, `app-${baseApp}`, `${baseApp}-service`].includes(directoryName)) score += 95;
    if (directoryName.includes(app)) score += 80;
    for (const token of tokens) if (directoryName.includes(token)) score += 10;
    return score > 0 ? {path: item.path, score} : null;
  }).filter(Boolean).sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));
  return scored[0]?.path || null;
}

export function selectZyHosts(inventory, cluster, appCode, instanceName) {
  const matches = new Map();
  for (const line of inventory.split('\n')) {
    const row = /^\|\s*([AB])\s*\|\s*\x60([^\x60]+)\x60\s*\|\s*\x60([0-9.]+)\x60\s*\|/.exec(line);
    if (!row) continue;
    const [, rowCluster, name, ip] = row;
    const parsed = hostPattern.exec(name);
    if (rowCluster !== cluster || parsed?.[1] !== cluster || parsed[2].toLowerCase() !== hostApp(appCode).toLowerCase() ||
        (instanceName && instanceName !== name) || !privateIp(ip)) continue;
    if (!matches.has(name)) matches.set(name, new Set());
    matches.get(name).add(ip);
  }
  if (!matches.size) fail('ZY_INSTANCE_NOT_FOUND', 'Publish 清单未找到匹配应用和集群的实例。');
  const names = [...matches.keys()].sort();
  const unique = names.filter(candidate => matches.get(candidate).size === 1);
  if (names.some(candidate => matches.get(candidate).size > 1) && unique.length === 0) {
    fail('ZY_INSTANCE_IP_CONFLICT', '匹配实例存在不同的 IP，请复核 Publish 清单。');
  }
  if (!instanceName && unique.length === 0) fail('ZY_INSTANCE_IP_CONFLICT', '匹配实例存在不同的 IP，请复核 Publish 清单。');
  return unique.map(name => ({name, ip: [...matches.get(name)][0], candidates: names.length}));
}

export function selectZyHost(inventory, cluster, appCode, instanceName) {
  const hosts = selectZyHosts(inventory, cluster, appCode, instanceName);
  if (!instanceName && hosts.length > 1) fail('ZY_INSTANCE_AMBIGUOUS', '匹配到多个浙一实例，请提供 instanceName。');
  return hosts[0];
}

export function parsePublishLogin(source) {
  const entry = /^spawn ssh ([A-Za-z0-9_.-]+)@([A-Za-z0-9][A-Za-z0-9.-]*) -p ([1-9][0-9]{0,4})[ \t\r]*$/m.exec(source);
  if (!entry || Number(entry[3]) > 65535) fail('ZY_SSH_CONFIG_INVALID', 'Publish 登录配置缺少有效的 SSH 入口。');
  const [, user, gateway, port] = entry;
  const prompt = '"' + user + '@' + gateway + "'s password:\"";
  const line = source.split('\n').find(value => value.trimStart().startsWith(prompt));
  const password = line?.trimStart().slice(prompt.length).match(/^\s*\{send "([^"\\$\[\]\r\n]+)\\r"\}\s*$/)?.[1];
  if (!password) fail('ZY_SSH_CONFIG_INVALID', 'Publish 登录配置缺少支持的密码提示格式。');
  return {gateway, port, user, password};
}

function readRemote({gateway, port, user, password}, host, file, signal) {
  const token = 'ZY_' + randomBytes(12).toString('hex');
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/expect', ['-f', bridge], {
      signal, timeout: 35000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (!error) {
        const encoded = stdout.replace(/\s/g, '');
        if (/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) && encoded.length % 4 === 0) {
          const buffer = Buffer.from(encoded, 'base64');
          if (buffer.length <= maxBytes + 1) {
            const stages = /^ZY_TIMING (\d+) (\d+) (\d+) (\d+)$/m.exec(stderr);
            const timing = stages ? {
              gatewayPromptMs: Number(stages[1]),
              gatewayAuthMs: Number(stages[2]),
              publishShellMs: Number(stages[3]),
              targetReadMs: Number(stages[4]),
            } : undefined;
            return resolve({buffer, timing});
          }
        }
        return reject(Object.assign(new Error('Publish 返回的日志格式无效。'), {code: 'ZY_LOG_RESPONSE_INVALID'}));
      }
      if (error.killed && !signal?.aborted) return reject(Object.assign(new Error('Publish 日志读取超过进程时限。'), {code: 'ZY_SSH_TIMEOUT'}));
      const code = Number(error.code);
      const errors = {
        21: '无法到达堡垒机的 SSH 登录提示，请检查连接和主机密钥。',
        22: '堡垒机拒绝认证。',
        23: 'GateShell 未显示已登记的 Publish 入口。',
        24: '未能进入 Publish Shell。',
        25: '目标实例的 SSH 连接或日志读取失败。',
        26: '读取实例日志超时或连接中断。',
        27: '目标主机名与清单不一致，请复核资产记录。',
        28: '目标日志文件不可读或不存在。',
        43: '目标实例未找到匹配的应用日志文件。',
      };
      reject(Object.assign(new Error(errors[code] || 'Publish 日志传输中断或本机 Expect 不可用。'),
        {code: ({22: 'ZY_SSH_PERMISSION_DENIED', 26: 'ZY_SSH_TIMEOUT', 27: 'ZY_SSH_HOST_MISMATCH', 28: 'ZY_LOG_FILE_UNAVAILABLE', 43: 'ZY_APP_LOG_DIR_NOT_FOUND'})[code] || 'ZY_SSH_FAILED'}));
    });
    child.stdin.on('error', () => {});
    child.stdin.end([gateway, port, user, password, host.ip, host.name, file, maxBytes + 1, token, ''].join('\n'));
  });
}

export async function discoverZyLogFiles(target, appCode, instanceName, signal) {
  if (typeof appCode !== 'string' || !appPattern.test(appCode)) fail('INVALID_ARGUMENT', '浙一日志需要提供有效 appCode。');
  const inventoryFile = process.env.MATRIX_ZY_PUBLISH_INVENTORY || path.join(homedir(), 'Documents', '应用服务器-Publish资产清单.md');
  const loginFile = process.env.MATRIX_ZY_PUBLISH_LOGIN_FILE || path.join(homedir(), 'Downloads', 'baoleiji (1).sh');
  const inventory = await readFile(inventoryFile, 'utf8').catch(() => fail('ZY_INVENTORY_UNAVAILABLE', '无法读取本机 Publish 主机清单。'));
  const host = selectZyHost(inventory, target.cluster, appCode, instanceName);
  const config = await readFile(loginFile, 'utf8').catch(() => fail('ZY_SSH_CONFIG_UNAVAILABLE', '无法读取本机 Publish 登录配置。'));
  const discoveryKey = hostApp(appCode).replace(/-service$/i, '');
  const transfer = await readRemote(parsePublishLogin(config), host, `__DISCOVER_LOGS__:${discoveryKey}`, signal);
  const text = transfer.buffer.toString('utf8');
  const files = text.split('\n').map(line => {
    const match = /^(\S+)\s+(\d+)\s+(\d{4}-\d\d-\d\d)\s+(\d\d:\d\d:\d\d(?:\.\d+)?)$/.exec(line.trim());
    if (match) return {path: match[1], bytes: Number(match[2]), modifiedAt: `${match[3]}T${match[4]}+08:00`};
    const pathOnly = /^(\/\S+\.(?:log|out))$/.exec(line.trim());
    return pathOnly ? {path: pathOnly[1]} : null;
  }).filter(Boolean);
  return {source: 'zy_publish_ssh', host, files, coverage: {complete: false, note: '固定目录发现结果；仅列出当前实例最近的日志文件候选。'}};
}

function bounded(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) {
    fail('INVALID_ARGUMENT', name + ' 必须为 ' + min + ' 至 ' + max + ' 的整数。');
  }
  return value;
}

export function filterZyLogs(buffer, args, window, host) {
  const {appCode, traceId, message, detail, offset, limit} = args;
  const tailTruncated = buffer.length > maxBytes;
  const firstLine = buffer.indexOf(10);
  const raw = (tailTruncated ? buffer.subarray(firstLine < 0 ? buffer.length : firstLine + 1) : buffer)
    .toString('utf8').replace(/\r\n/g, '\n');
  const logs = [];
  let entry;
  function finish() {
    if (entry && entry.ms >= window.start && entry.ms < window.end &&
        (!traceId || entry.text.includes(traceId)) && (!message || entry.text.includes(message))) logs.push(entry);
  }
  for (const line of raw.split('\n')) {
    const stamp = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:[.,](\d{3}))?(?=\s|$)/.exec(line);
    if (stamp) {
      finish();
      const time = stamp[1] + 'T' + stamp[2] + (stamp[3] ? '.' + stamp[3] : '') + '+08:00';
      entry = {time, ms: Date.parse(time), text: line};
    } else if (entry && line) {
      entry.text += '\n' + line;
    }
  }
  finish();
  logs.sort((a, b) => b.ms - a.ms);
  const maxChars = detail === 'full' ? 4000 : 600;
  const page = logs.slice(offset, offset + limit).map(entry => ({
    time: entry.time, appCode, instanceName: host.name,
    message: entry.text.length > maxChars ? entry.text.slice(0, maxChars) + '…' : entry.text,
    ...(entry.text.length > maxChars ? {messageTruncated: true} : {}),
    ...(traceId ? {traceId} : {}),
  }));
  const hasMore = offset + page.length < logs.length;
  return {logs: page, matchedInRead: logs.length, returned: page.length, offset,
    hasMore, nextOffset: hasMore ? offset + page.length : null,
    coverage: {complete: false, bytesRead: buffer.length, tailTruncated,
      rotatedFilesRead: true,
      rotatedFilesLimit: 5,
      note: '按文件修改时间读取应用目录下最近 5 份当前或轮转日志；其他实例和更早文件未纳入。'}};
}

export async function queryZyLogs(target, args, signal) {
  const unknown = Object.keys(args).find(key => !accepted.has(key));
  if (unknown) fail('INVALID_ARGUMENT', '浙一文件日志不支持参数 ' + unknown + '。');
  const {appCode, instanceName, traceId, message} = args;
  if (typeof appCode !== 'string' || appCode.length > 100 || !appPattern.test(appCode)) {
    fail('INVALID_ARGUMENT', '浙一日志需要提供应用名 appCode。');
  }
  if (instanceName !== undefined) {
    const selected = typeof instanceName === 'string' && instanceName.length <= 120 && hostPattern.exec(instanceName);
    if (!selected || selected[1] !== target.cluster || selected[2] !== hostApp(appCode)) {
      fail('INVALID_ARGUMENT', 'instanceName 必须匹配应用名和目标集群。');
    }
  }
  for (const key of ['traceId', 'message']) {
    const value = args[key];
    if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 512 ||
        /[\x00-\x1f\x7f]/.test(value))) fail('INVALID_ARGUMENT', key + ' 格式无效。');
  }
  const indexMode = args.indexMode ?? 'error_log';
  if (typeof indexMode !== 'string' || !Object.hasOwn(files, indexMode)) fail('INVALID_ARGUMENT', '浙一日志支持 error_log、info_log、result_log、api_log、mq_log、slow_sql_log、console_log 和 db_biz_log。');
  const detail = args.detail ?? 'summary';
  if (!['summary', 'full'].includes(detail)) fail('INVALID_ARGUMENT', 'detail 必须为 summary 或 full。');
  const limit = bounded(args.limit ?? 10, 1, 50, 'limit');
  const offset = bounded(args.offset ?? 0, 0, 10000, 'offset');
  for (const key of ['startTime', 'endTime']) {
    const value = args[key];
    if (value !== undefined && !['string', 'number'].includes(typeof value)) {
      fail('INVALID_ARGUMENT', key + ' 必须是日期字符串或时间戳。');
    }
  }
  const lastMinutes = bounded(args.lastMinutes ?? 5, 1, 60, 'lastMinutes');
  const range = buildLogRequest({startTime: args.startTime, endTime: args.endTime, lastMinutes});
  const window = {start: Number(range.startTime) * 1000, end: Number(range.endTime) * 1000};
  if (window.end - window.start > 3600000) fail('INVALID_LOG_TIME', '浙一日志单次最多查一小时。');
  const inventoryFile = process.env.MATRIX_ZY_PUBLISH_INVENTORY ||
    path.join(homedir(), 'Documents', '应用服务器-Publish资产清单.md');
  const loginFile = process.env.MATRIX_ZY_PUBLISH_LOGIN_FILE ||
    path.join(homedir(), 'Downloads', 'baoleiji (1).sh');
  const inventory = await readFile(inventoryFile, 'utf8').catch(() =>
    fail('ZY_INVENTORY_UNAVAILABLE', '无法读取本机 Publish 主机清单，请核对 MATRIX_ZY_PUBLISH_INVENTORY。'));
  const config = await readFile(loginFile, 'utf8').catch(() =>
    fail('ZY_SSH_CONFIG_UNAVAILABLE', '无法读取本机 Publish 登录配置，请核对 MATRIX_ZY_PUBLISH_LOGIN_FILE。'));
  const hosts = selectZyHosts(inventory, target.cluster, appCode, instanceName);
  const login = parsePublishLogin(config);
  const readOne = async host => {
    const discoveryKey = hostApp(appCode).replace(/-service$/i, '');
    const baseName = path.basename(files[indexMode]);
    const file = `auto:${discoveryKey}/${baseName}`;
    const remoteStarted = performance.now();
    const transfer = await readRemote(login, host, `__APP_LOG__:${discoveryKey}:${baseName}`, signal);
    const remoteMs = elapsedMs(remoteStarted);
    const filterStarted = performance.now();
    const data = filterZyLogs(transfer.buffer, {appCode, traceId, message, detail, offset: 0, limit: 50}, window, host);
    const filterMs = elapsedMs(filterStarted);
    return {host, file, attempts: 1, timing: {...transfer.timing, remoteMs, filterMs}, data};
  };
  const results = new Array(hosts.length);
  const configuredConcurrency = Number(process.env.MATRIX_ZY_BATCH_CONCURRENCY || 0);
  const concurrency = configuredConcurrency > 0 ? Math.max(1, Math.min(hosts.length, configuredConcurrency)) : hosts.length;
  let cursor = 0;
  const worker = async () => {
    while (cursor < hosts.length) {
      const index = cursor++;
      try { results[index] = {status: 'fulfilled', value: await readOne(hosts[index])}; }
      catch (reason) { results[index] = {status: 'rejected', reason}; }
    }
  };
  await Promise.all(Array.from({length: Math.min(concurrency, hosts.length)}, () => worker()));
  const succeeded = results.filter(result => result.status === 'fulfilled').map(result => result.value);
  const failed = results.flatMap((result, index) => result.status === 'rejected' ? [{host: hosts[index].name, ip: hosts[index].ip, code: result.reason?.code || 'ZY_SSH_FAILED', message: result.reason?.message}] : []);
  const logs = succeeded.flatMap(result => result.data.logs).sort((left, right) => String(right.time).localeCompare(String(left.time)));
  const page = logs.slice(offset, offset + limit);
  return {logs: page, matchedInRead: logs.length, returned: page.length, offset,
    hasMore: offset + page.length < logs.length, nextOffset: offset + page.length < logs.length ? offset + page.length : null,
    totalHosts: hosts.length, successfulHosts: succeeded.length, failedHosts: failed,
    source: 'zy_publish_ssh', hosts: succeeded.map(result => ({
      instanceName: result.host.name, ip: result.host.ip, file: result.file, attempts: result.attempts,
      timing: result.timing, bytesRead: result.data.coverage.bytesRead, tailTruncated: result.data.coverage.tailTruncated,
    })),
    indexMode, timeRange: {startTime: range.startTime, endTime: range.endTime, timezone: 'Asia/Shanghai'},
    coverage: {complete: false, hostsComplete: failed.length === 0, hostCount: hosts.length, successfulHosts: succeeded.length, failedHosts: failed.length, concurrency, rotatedFilesRead: true, note: '按目标集群应用的全部实例并发读取当前日志及轮转文件尾部。'}};
}
