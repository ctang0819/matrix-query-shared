import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import WebSocket from 'ws';
import { SocksClient } from 'socks';
import { MatrixQueryError } from './matrix-client.mjs';

const MAX_RESPONSE = 256 * 1024;
const fail = (code, message) => new MatrixQueryError(message, { code });
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const clean = value => value.replace(/\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[()][A-Z0-9])/g, '').replaceAll('\r', '');

export function arthasTarget({ cluster, envCode, appCode, podName, clusterEnvs, fixedEnvCode }) {
  const defaultClusters = {A: 'yhyy', B: 'yhyy-clusterb'};
  const selectedEnv = clusterEnvs ? clusterEnvs[cluster] : (envCode || fixedEnvCode || defaultClusters[cluster]);
  if (!selectedEnv || (clusterEnvs && !cluster) || (cluster && !clusterEnvs && !defaultClusters[cluster]) || !/^[a-z0-9](?:[a-z0-9-]{0,118}[a-z0-9])?$/.test(appCode) ||
      !/^([a-z0-9-]+)$/.test(podName) || podName.length > 253 || !podName.startsWith(appCode + '-')) {
    throw fail('ARTHAS_TARGET_INVALID', '请指定目标环境及该应用的一个 Pod。');
  }
  return { ...(cluster ? {cluster} : {}), envCode: selectedEnv, appCode, podName, containerName: appCode };
}

export async function openArthasTransport(client, target) {
  if (!client?.baseUrl) throw fail('ARTHAS_OUT_OF_SCOPE', '当前连接未提供 Matrix 服务地址。');
  const proxy = client.proxy;
  const base = new URL(client.baseUrl);
  const url = new URL('/v1/appManage/deployInfo/instance/ws', base);
  url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams({
    appCode: target.appCode, envCode: target.envCode, instName: target.podName,
    containerName: target.containerName, previous: 'false', action: 'shell',
  });
  let socket;
  if (proxy?.host && proxy?.port) {
    try {
      ({ socket } = await SocksClient.createConnection({
        command: 'connect', destination: { host: url.hostname, port: Number(url.port) || (url.protocol === 'wss:' ? 443 : 80) }, timeout: 5000,
        proxy: { host: proxy.host, port: Number(proxy.port), type: 5, userId: proxy.username, password: proxy.password },
      }));
    } catch {
      throw fail('ARTHAS_MATRIX_CONNECT', '连接 Matrix 代理失败。');
    }
  }
  let ws;
  try {
    ws = new WebSocket(url, {
      origin: base.origin, handshakeTimeout: 5000, maxPayload: MAX_RESPONSE,
      ...(socket ? {createConnection: () => socket} : {}),
      headers: {
        ...(client.cookieJar ? { Cookie: client.cookieJar } : {}),
        ...(client.token ? { token: client.token } : {}),
        ...(client.authInfo ? { authinfo: client.authInfo } : {}),
      },
    });
  } catch {
    socket?.destroy();
    throw fail('ARTHAS_MATRIX_CONNECT', '无法初始化 Matrix WebSocket。');
  }

  let buffer = '';
  let bytes = 0;
  let decoder;
  let pending;
  let closed = false;
  const close = () => { closed = true; ws.terminate(); socket?.destroy(); };
  const rejectPending = error => {
    if (!pending) return;
    const op = pending;
    pending = undefined;
    clearTimeout(op.timer);
    op.reject(error);
  };
  const wait = (parse, timeout) => new Promise((resolve, reject) => {
    if (closed || pending) return reject(fail('ARTHAS_SOCKET_STATE', 'Matrix 终端连接不可用。'));
    buffer = '';
    bytes = 0;
    decoder = new StringDecoder('utf8');
    pending = { parse, resolve, reject, timer: setTimeout(() => {
      rejectPending(fail('ARTHAS_TIMEOUT', '等待 Arthas 响应超时。'));
      close();
    }, timeout) };
  });
  ws.on('error', () => rejectPending(fail('ARTHAS_MATRIX_CONNECT', 'Matrix WebSocket 握手或传输失败。')));
  ws.on('close', () => {
    closed = true;
    rejectPending(fail('ARTHAS_MATRIX_CLOSED', 'Matrix 终端在返回结果前断开。'));
  });
  ws.on('open', () => ws.send(JSON.stringify({ operation: 'resize', cols: 200, rows: 40 })));
  ws.on('message', message => {
    if (!pending) return;
    bytes += message.length;
    if (bytes > MAX_RESPONSE) {
      rejectPending(fail('ARTHAS_RESPONSE_TOO_LARGE', 'Arthas 响应超过大小限制。'));
      close();
      return;
    }
    buffer += decoder.write(message);
    try {
      const result = pending.parse(clean(buffer));
      if (result === undefined) return;
      const op = pending;
      pending = undefined;
      clearTimeout(op.timer);
      op.resolve(result);
    } catch (error) { rejectPending(error); }
  });

  try {
    await wait(raw => {
      for (const line of raw.split('\n')) {
        let info;
        try { info = JSON.parse(line); } catch { continue; }
        if (!info?.podName) continue;
        if (info.namespace !== target.envCode || info.podName !== target.podName ||
            info.containerName !== target.containerName) {
          throw fail('ARTHAS_TARGET_MISMATCH', 'Matrix 回报的环境、Pod 或容器与请求不一致。');
        }
        return true;
      }
    }, 8000);
    // Matrix Studio also waits briefly after receiving the Pod metadata.
    await new Promise(resolve => setTimeout(resolve, 650));
  } catch (error) {
    close();
    throw error;
  }

  return {
    close,
    // 在 Pod 登录 Shell 里直接执行命令并以标记截取输出；不依赖 Pod 内的
    // Arthas（Arthas 的 exec 动作只接受 Arthas 命令，shell 管道会返回 FAILED）。
    async shell(command) {
      const id = randomUUID().replaceAll('-', '');
      const begin = 'PODSH_BEGIN_' + id;
      const end = 'PODSH_END_' + id;
      const line = `printf '\\n${begin}\\n'; ${command}; printf '\\n${end}:%s\\n' "$?"`;
      const response = wait(raw => {
        const text = raw.split('\n');
        const i = text.indexOf(begin);
        const j = text.findIndex((value, index) => index > i && value.startsWith(end + ':'));
        if (i < 0 || j < 0) return;
        return { exit: text[j].slice(end.length + 1), output: text.slice(i + 1, j).join('\n') };
      }, 20000);
      ws.send(line + '\r', error => {
        if (error) rejectPending(fail('ARTHAS_MATRIX_CLOSED', '无法向 Matrix 终端发送命令。'));
      });
      return response;
    },
    async api(request) {
      const id = randomUUID().replaceAll('-', '');
      const start = 'ARTHAS_BEGIN_' + id;
      const end = 'ARTHAS_END_' + id;
      const command = [
        `printf '\\nARTHAS_BEGIN_%s\\n' '${id}'`,
        `curl --noproxy '*' -sS --max-time 6 -H 'Content-Type: application/json' --data ${quote(JSON.stringify(request))} -w '\\n%{http_code}\\n' 'http://127.0.0.1:8563/api'`,
        `printf 'ARTHAS_END_%s\\n' '${id}'`,
      ].join('; ');
      const response = wait(raw => {
        const text = raw.split('\n');
        const i = text.lastIndexOf(start);
        const j = text.indexOf(end, i + 1);
        if (i < 0 || j < 0) return;
        // The shell can append prompt or terminal lines after curl's status.
        // Find the last standalone HTTP status line before our end marker.
        let statusIndex = -1;
        for (let k = j - 1; k > i; k--) {
          if (/^\d{3}$/.test(text[k]?.trim() || '')) { statusIndex = k; break; }
        }
        const status = statusIndex >= 0 ? text[statusIndex].trim() : '';
        if (status === '000') throw fail('ARTHAS_UNAVAILABLE', '目标 Pod 的 Arthas HTTP API 未响应。');
        if (status === '401' || status === '403') throw fail('ARTHAS_AUTH_REQUIRED', '目标 Arthas HTTP API 要求授权。');
        if (status !== '200') throw fail('ARTHAS_HTTP_ERROR', 'Arthas HTTP 请求失败，状态：' + (/^\d{3}$/.test(status) ? status : '未知'));
        const payload = text.slice(i + 1, statusIndex >= 0 ? statusIndex : j).join('\n');
        let result;
        try { result = JSON.parse(payload); }
        catch { throw fail('ARTHAS_INVALID_RESPONSE', 'Arthas 没有返回有效 JSON。'); }
        if (!result || typeof result.state !== 'string') throw fail('ARTHAS_INVALID_RESPONSE', 'Arthas 响应缺少任务状态。');
        return result;
      }, 8500);
      ws.send(command + '\r', error => {
        if (error) rejectPending(fail('ARTHAS_MATRIX_CLOSED', '无法向 Matrix 终端发送请求。'));
      });
      return response;
    },
  };
}

function requireState(response, expected = 'SUCCEEDED') {
  if (response.state !== expected) {
    throw fail('ARTHAS_ACTION_FAILED', 'Arthas 返回非预期状态：' + String(response.state).slice(0, 50));
  }
  return response;
}

function results(response) {
  const body = response.body;
  return Array.isArray(body) ? body : Array.isArray(body?.results) ? body.results : [];
}

export async function runPodShellCommand(client, target, command) {
  const transport = await openArthasTransport(client, arthasTarget(target));
  try {
    const result = await transport.shell(command);
    const output = typeof result?.output === 'string' ? result.output : '';
    const items = output.trim() ? [{ type: 'output', body: output }] : [];
    return { target, command, results: items, exitCode: result?.exit };
  } finally { transport.close(); }
}

export function registerPodTools(server, {
  z, getClient, toolResult, errorResult, toolPrefix = 'yh', label = 'Matrix', clusterEnvs = null, fixedEnvCode = null,
}) {
  const target = {
    ...(clusterEnvs ? {cluster: z.enum(Object.keys(clusterEnvs))} : {}),
    appCode: z.string().min(1).max(120),
    podName: z.string().min(1).max(253).describe('目标应用的完整 Pod 名称'),
  };
  const normalizeTarget = args => arthasTarget({...args, clusterEnvs, fixedEnvCode});
  const register = (suffix, description, inputSchema, handler) => server.registerTool(`${toolPrefix}_matrix_${suffix}`, {
    description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async args => {
    try { return toolResult(await handler(args), `${label} Pod 查询结果`); }
    catch (error) { return errorResult(error); }
  });
  const checkArthas = async args => {
    const normalized = normalizeTarget(args);
    const transport = await openArthasTransport(await getClient(), normalized);
    try {
      const response = requireState(await transport.api({ action: 'exec', command: 'help' }));
      return { target: normalized, connected: true, results: results(response) };
    } finally { transport.close(); }
  };
  register('pod_connect', `验证 ${label} Pod 的 Matrix 终端连通性，不检查 Arthas。`, target, async args => {
    const normalized = normalizeTarget(args);
    const transport = await openArthasTransport(await getClient(), normalized);
    transport.close();
    return { target: normalized, connected: true, checked: 'websocket' };
  });
  register('pod_events', `查询 ${label} Pod 或 Deployment 的 K8s 事件（调度失败、探针失败、重启、OOM 等）。`, {
    ...(clusterEnvs ? {cluster: z.enum(Object.keys(clusterEnvs)).optional().describe('集群；默认 A')} : {}),
    kind: z.enum(['pod', 'deployment']).default('pod'),
    podName: z.string().min(1).max(253).optional().describe('kind=pod 时必填；完整 Pod 名称'),
    appCode: z.string().min(1).max(120).optional().describe('kind=deployment 时必填；应用 CODE'),
  }, async args => {
    if (args.kind === 'pod' && !args.podName) throw fail('INVALID_ARGUMENT', 'kind=pod 需要提供 podName。');
    if (args.kind === 'deployment' && !args.appCode) throw fail('INVALID_ARGUMENT', 'kind=deployment 需要提供 appCode。');
    const envCode = clusterEnvs ? (clusterEnvs[args.cluster ?? 'A'] ?? fixedEnvCode) : fixedEnvCode;
    if (!envCode) throw fail('ARTHAS_TARGET_INVALID', '无法确定目标环境。');
    const client = await getClient();
    const params = new URLSearchParams({ envCode });
    const path = args.kind === 'deployment'
      ? (params.set('appCode', args.appCode), 'listDeploymentEvent')
      : (params.set('instName', args.podName), 'listPodEvent');
    const response = await client.request(`${client.apiPrefix}/appManage/deployInfo/instance/${path}?${params}`);
    if (!response.ok || response.json?.success !== true) {
      throw fail('POD_EVENTS_FAILED', response.json?.errorMsg || `Pod 事件查询失败 (HTTP ${response.status})`);
    }
    const events = (Array.isArray(response.json.data) ? response.json.data : []).map(event => ({
      type: event?.type ?? null,
      reason: event?.reason ?? null,
      message: typeof event?.message === 'string' ? event.message.slice(0, 600) : event?.message ?? null,
      lastUpdateTime: event?.lastUpdateTime ?? null,
    }));
    return {
      target: { envCode, ...(args.cluster ? {cluster: args.cluster} : {}) }, kind: args.kind,
      ...(args.kind === 'pod' ? {podName: args.podName} : {appCode: args.appCode}),
      events, returned: events.length,
      coverage: 'K8s 事件通常只保留约 1 小时；空列表表示当前没有活跃事件，不代表从未发生。重启次数等长期指标请用 monitor_pods。',
    };
  });
  register('pod_log_tail', `读取 ${label} Pod 容器最后 100 行日志（含上一次崩溃前的日志，排查重启/CrashLoop 时直接看 previous）。`, {
    ...(clusterEnvs ? {cluster: z.enum(Object.keys(clusterEnvs)).optional().describe('集群；默认 A')} : {}),
    appCode: z.string().min(1).max(120).describe('应用 CODE；容器名默认与应用同名'),
    podName: z.string().min(1).max(253).describe('完整 Pod 名称'),
    container: z.string().max(120).optional().describe('容器名，默认取 appCode'),
  }, async args => {
    const envCode = clusterEnvs ? (clusterEnvs[args.cluster ?? 'A'] ?? fixedEnvCode) : fixedEnvCode;
    if (!envCode) throw fail('ARTHAS_TARGET_INVALID', '无法确定目标环境。');
    const client = await getClient();
    const response = await client.request(`${client.apiPrefix}/appManage/deployInfo/instance/container/log`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appCode: args.appCode, envCode, instName: args.podName, containerName: args.container ?? args.appCode }),
    });
    if (!response.ok || response.json?.success !== true) {
      throw fail('POD_LOG_TAIL_FAILED', response.json?.errorMsg || `容器日志查询失败 (HTTP ${response.status})`);
    }
    const data = response.json.data ?? {};
    const toLines = text => (typeof text === 'string' && text.trim() && !/^获取.*日志失败/.test(text.trim())
      ? text.replace(/\r/g, '').split('\n').filter(line => line.trim()).slice(0, 100).map(line => line.slice(0, 1000))
      : null);
    const current = toLines(data.currentLog);
    const previous = toLines(data.previousLog);
    return {
      target: { envCode, ...(args.cluster ? {cluster: args.cluster} : {}) },
      appCode: args.appCode, podName: args.podName, container: args.container ?? args.appCode,
      current: current ?? { unavailable: data.currentLog },
      ...(previous ? {previous} : {}),
      coverage: 'current 为容器当前最后 100 行；previous 为上一次容器实例（崩溃前）的最后 100 行，CrashLoop 排查优先看它。行级截断 1000 字符。',
    };
  });
  register('pod_arthas_check', `验证 ${label} Pod 的 Arthas API 和命令执行能力。`, target, checkArthas);
  // Keep the old name for callers that already use it; it means an Arthas check.
  register('pod_login', `兼容入口：登录并验证 ${label} Pod 的 Arthas 诊断能力。`, target, checkArthas);
}

export function createArthasService({ connect, ttlMs = 120_000 }) {
  const tasks = new Map();
  let starting = 0;
  const withConnection = async (target, run) => {
    const conn = await connect(target);
    try { return await run(conn.api); } finally { conn.close(); }
  };
  const remove = (handle, task) => {
    clearTimeout(task.timer);
    tasks.delete(handle);
  };
  const closeSession = async (api, task) => {
    requireState(await api({ action: 'close_session', sessionId: task.sessionId }));
  };
  const useTask = async (handle, run) => {
    const task = tasks.get(handle);
    if (!task) throw fail('ARTHAS_TASK_NOT_FOUND', '任务不存在或已关闭。服务重启后，本地任务 ID 失效。');
    if (task.busy) throw fail('ARTHAS_TASK_BUSY', '该任务正在处理另一个请求。');
    task.busy = true;
    try { return await withConnection(task.target, api => run(task, api)); }
    finally { task.busy = false; }
  };
  const expire = async (handle, task) => {
    if (!tasks.has(handle)) return;
    if (task.busy) {
      task.timer = setTimeout(() => void expire(handle, task), 1000).unref();
      return;
    }
    remove(handle, task);
    try { await withConnection(task.target, api => closeSession(api, task)); } catch { /* Best effort; dashboard has a finite run count. */ }
  };

  return {
    async exec(target, command) {
      return withConnection(target, async api => {
        const response = requireState(await api({ action: 'exec', command }));
        const output = results(response);
        const status = output.find(item => item?.type === 'status');
        if (!status || status.statusCode !== 0) throw fail('ARTHAS_COMMAND_FAILED', 'Arthas 命令没有成功退出。');
        return { target, command, jobId: response.body?.jobId, results: output };
      });
    },
    async start(target, command) {
      if (tasks.size + starting >= 6) throw fail('ARTHAS_TASK_LIMIT', '本服务的 Arthas 任务已达上限。');
      starting++;
      try {
        return await withConnection(target, async api => {
          const session = requireState(await api({ action: 'init_session' }));
          const { sessionId, consumerId } = session;
          if (!sessionId) throw fail('ARTHAS_INVALID_RESPONSE', 'Arthas 没有返回会话 ID。');
          try {
            if (!consumerId) throw fail('ARTHAS_INVALID_RESPONSE', 'Arthas 没有返回消费者 ID。');
            const job = requireState(await api({ action: 'async_exec', sessionId, command }), 'SCHEDULED');
            const jobId = job.body?.jobId;
            if (!Number.isInteger(jobId)) throw fail('ARTHAS_INVALID_RESPONSE', 'Arthas 没有返回任务 ID。');
            const handle = randomUUID();
            const task = { target, sessionId, consumerId, jobId, terminal: false, busy: false };
            task.timer = setTimeout(() => void expire(handle, task), ttlMs).unref();
            tasks.set(handle, task);
            return { target, command, taskId: handle, jobId, jobStatus: job.body?.jobStatus, retentionSeconds: ttlMs / 1000 };
          } catch (error) {
            try { await closeSession(api, { sessionId }); } catch { /* Preserve the original failure. */ }
            throw error;
          }
        });
      } finally { starting--; }
    },
    async poll(handle) {
      return useTask(handle, async (task, api) => {
        const response = requireState(await api({ action: 'pull_results', sessionId: task.sessionId, consumerId: task.consumerId }));
        const data = results(response).filter(item => item?.jobId === task.jobId && ['dashboard', 'status'].includes(item.type));
        const status = data.find(item => item.type === 'status');
        if (status) task.terminal = true;
        return { target: task.target, taskId: handle, jobId: task.jobId, finished: task.terminal, results: data };
      });
    },
    async close(handle) {
      return useTask(handle, async (task, api) => {
        let cancelled = false;
        if (!task.terminal) {
          const response = await api({ action: 'interrupt_job', sessionId: task.sessionId });
          if (response.state === 'SUCCEEDED' && response.body?.jobId === task.jobId && response.body?.jobStatus === 'TERMINATED') {
            task.terminal = true;
            cancelled = true;
          }
        }
        await closeSession(api, task);
        remove(handle, task);
        return { target: task.target, taskId: handle, jobId: task.jobId, cancelled, sessionClosed: true };
      });
    },
  };
}

export function registerArthasTools(server, {
  z, getClient, toolResult, errorResult, toolPrefix = 'yh', label = 'Matrix', clusterEnvs = null, fixedEnvCode = null,
}) {
  const service = createArthasService({ connect: async target => openArthasTransport(await getClient(), target) });
  const target = {
    ...(clusterEnvs ? {cluster: z.enum(Object.keys(clusterEnvs))} : {}),
    appCode: z.string().min(1).max(120),
    podName: z.string().min(1).max(253).describe('目标应用的完整 Pod 名称'),
  };
  const task = { taskId: z.string().uuid().describe(`由 ${toolPrefix}_matrix_arthas_start 返回的本地任务 ID`) };
  const register = (suffix, description, inputSchema, handler, readOnlyHint = true) =>
    server.registerTool(`${toolPrefix}_matrix_arthas_${suffix}`, {
      description, inputSchema, annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false },
    }, async args => {
      try { return toolResult(await handler(args), `${label} Pod 诊断结果`); }
      catch (error) { return errorResult(error); }
    });
  const normalizeTarget = args => arthasTarget({...args, clusterEnvs, fixedEnvCode});
  register('help', `发现指定 ${label} Pod 当前 Arthas 实例的命令清单。清单可能包含本插件尚未开放的命令。`, target,
    args => service.exec(normalizeTarget(args), 'help'));
  register('exec', `通过目标 ${label} Pod 已启动的 Arthas 查询版本、内存或采样繁忙线程。`, {
    ...target, command: z.enum(['version', 'memory', 'thread']),
    top: z.number().int().min(1).max(5).optional().describe('thread 的繁忙线程数量，默认 3'),
    sampleMs: z.number().int().min(100).max(1000).optional().describe('thread 的采样间隔，默认 200 毫秒'),
  }, args => {
    if (args.command !== 'thread' && (args.top !== undefined || args.sampleMs !== undefined)) {
      throw fail('ARTHAS_ARGUMENT_INVALID', 'top 和 sampleMs 仅适用于 thread。');
    }
    const command = args.command === 'thread' ? `thread -n ${args.top ?? 3} -i ${args.sampleMs ?? 200}` : args.command;
    return service.exec(normalizeTarget(args), command);
  });
  register('start', '启动有限次数的 Arthas dashboard 采样。使用 poll 读取增量结果，结束后用 cancel 关闭本次会话。', {
    ...target, command: z.literal('dashboard'),
    intervalMs: z.number().int().min(1000).max(2500).default(1000),
    samples: z.number().int().min(1).max(8).default(3),
  }, args => service.start(normalizeTarget(args), `dashboard -i ${args.intervalMs} -n ${args.samples}`), false);
  register('poll', '读取当前 MCP 服务创建的 Arthas 任务的增量结果。', task, args => service.poll(args.taskId), false);
  register('cancel', '取消当前 MCP 服务创建的任务并关闭该任务的 Arthas 会话；也可关闭已结束的任务。', task, args => service.close(args.taskId), false);
}
