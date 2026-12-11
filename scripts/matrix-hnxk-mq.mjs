import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const consoles = Object.freeze({
  A: 'http://rocketmq-hnxk.cfuture.shop',
  B: 'http://rocketmq-hnxk-clusterb.cfuture.shop',
});
const paths = Object.freeze({
  topics: '/topic/list.query',
  byTime: '/message/queryMessageByTopic.query',
  byKey: '/message/queryMessageByTopicAndKey.query',
  detail: '/message/viewMessage.query',
});

async function query(origin, operation, params, proxy) {
  if (proxy?.scheme !== 'socks5h' || !proxy.host || !proxy.port) {
    throw new Error('湖南胸科 RocketMQ 需要 socks5h 代理。');
  }
  const url = new URL(paths[operation], origin);
  url.search = new URLSearchParams(params);
  const options = ['-q', '--fail', '--silent', '--show-error', '--connect-timeout', '5', '--max-time', '20',
    '--noproxy', '', '--proxy', `socks5h://${proxy.host}:${proxy.port}`, '--request', 'GET'];
  if (proxy.username || proxy.password) options.push('--proxy-user', `${proxy.username || ''}:${proxy.password || ''}`);
  let stdout;
  try { ({stdout} = await run('curl', [...options, '--url', url.href], {timeout: 22_000, maxBuffer: 16 * 1024 * 1024})); }
  catch { throw new Error('无法通过湖南胸科代理完成 RocketMQ 请求。'); }
  let payload;
  try { payload = JSON.parse(stdout); } catch { throw new Error('湖南胸科 RocketMQ 未返回 JSON。'); }
  if (payload?.status !== 0 && payload?.status !== '0') throw new Error('湖南胸科 RocketMQ 查询失败。');
  return payload.data;
}

function summarize(item) {
  return {messageId: item.msgId, topic: item.topic, tags: item.properties?.TAGS ?? item.tags ?? null,
    keys: item.properties?.KEYS ?? item.keys ?? null, storeTimestamp: item.storeTimestamp};
}

function listMessages(data, args) {
  if (!Array.isArray(data)) throw new Error('湖南胸科 RocketMQ 未返回消息列表。');
  return {topic: args.topic, matchedByConsole: data.length, offset: args.offset,
    messages: data.slice(args.offset, args.offset + args.limit).map(summarize)};
}

export function registerHnxkMqTools(server, {z, proxy}) {
  const cluster = z.enum(['A', 'B']).describe('湖南胸科 RocketMQ 集群，必填');
  const topic = z.string().trim().min(1).max(255);
  const page = {limit: z.number().int().min(1).max(200).default(20), offset: z.number().int().min(0).default(0)};
  const register = (suffix, description, fields, handler) => server.registerTool('hnxk_mq_' + suffix, {
    description, inputSchema: {cluster, ...fields}, annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false},
  }, async args => {
    const target = {cluster: args.cluster, consoleUrl: consoles[args.cluster]};
    try {
      const data = await handler(args, (op, params) => query(target.consoleUrl, op, params, proxy));
      const result = {...target, ...data};
      return {structuredContent: result, content: [{type: 'text', text: JSON.stringify(result)}]};
    }
    catch (error) { return {isError: true, structuredContent: {...target, error: error.message}, content: [{type: 'text', text: JSON.stringify({...target, error: error.message})}]}; }
  });
  register('topics', '列出湖南胸科 RocketMQ Topic。', {keyword: z.string().trim().max(255).default(''), ...page}, async (args, request) => {
    const data = await request('topics', {});
    const keyword = args.keyword.toLowerCase();
    const topics = (data?.topicList || []).filter(t => typeof t === 'string' && t.toLowerCase().includes(keyword)).sort();
    return {total: topics.length, offset: args.offset, topics: topics.slice(args.offset, args.offset + args.limit)};
  });
  register('messages', '按 Topic 和时间查询湖南胸科 RocketMQ 消息。', {topic, startMs: z.number().int().nonnegative().optional(), endMs: z.number().int().positive().optional(), ...page}, async (args, request) => {
    if ((args.startMs == null) !== (args.endMs == null)) throw new Error('startMs 和 endMs 需要同时提供。');
    const end = args.endMs ?? Date.now(); const begin = args.startMs ?? end - 15 * 60_000;
    if (begin >= end || end - begin > 86_400_000) throw new Error('查询范围不能超过 24 小时。');
    return {startMs: begin, endMs: end, ...listMessages(await request('byTime', {topic: args.topic, begin, end}), args)};
  });
  register('messages_by_key', '按 Topic 和消息 Key 查询湖南胸科 RocketMQ 消息。', {topic, key: z.string().trim().min(1).max(512), ...page}, async (args, request) => listMessages(await request('byKey', {topic: args.topic, key: args.key}), args));
  register('message_detail', '按 Topic 和消息 ID 查询湖南胸科 RocketMQ 消息详情。', {topic, messageId: z.string().trim().min(1).max(256), includeBody: z.boolean().default(false)}, async (args, request) => {
    const data = await request('detail', {topic: args.topic, msgId: args.messageId});
    if (!data?.messageView) throw new Error('湖南胸科 RocketMQ 未返回消息详情。');
    const message = summarize(data.messageView); if (args.includeBody) message.body = data.messageView.messageBody ?? null;
    return {message, consumption: data.messageTrackList ?? []};
  });
}
