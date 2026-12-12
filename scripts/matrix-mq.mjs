import { MatrixQueryError } from './matrix-client.mjs';
import { resolveLogEnv } from './matrix-logs.mjs';

const READ_ENDPOINTS = new Set(['instance/list','topic/type','topic/list','group/list','cluster/info','cluster/brokerConfig','topic/subDetail','group/subDetail','message/list','messagesByMsgId','messagesByMsgKey','message']);

export async function mqApi(client, endpoint, body = {}, method = 'POST') {
  if (!READ_ENDPOINTS.has(endpoint) || method !== (endpoint === 'topic/type' ? 'GET' : 'POST')) throw new MatrixQueryError('MQ 中心仅允许已核实的只读查询接口。', { code: 'MQ_OPERATION_FORBIDDEN' });
  const response = await client.request(`${client.apiPrefix}/middlewareManage/mq/${endpoint}`, method === 'GET' ? {} : {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok || response.json?.success !== true) throw new MatrixQueryError(response.json?.errorMsg || response.json?.message || `MQ 接口失败 (HTTP ${response.status})`, { code: 'MQ_REQUEST_FAILED' });
  return { data: response.json.data ?? null, success: true };
}

const MQ_INSTANCE_TTL_MS = (() => {
  const seconds = Number(process.env.MATRIX_MQ_INSTANCE_TTL_SECONDS ?? 60);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
})();
const instanceCache = new Map();

export async function mqInstances(client) {
  const key = client.baseUrl || '';
  const cached = MQ_INSTANCE_TTL_MS ? instanceCache.get(key) : null;
  if (cached && Date.now() < cached.expiresAt) return cached.instances;
  const { data } = await mqApi(client, 'instance/list');
  if (!Array.isArray(data?.instances)) throw new MatrixQueryError('MQ 实例接口未返回 instances 数组。', { code: 'INVALID_MQ_RESPONSE' });
  if (MQ_INSTANCE_TTL_MS) instanceCache.set(key, { instances: data.instances, expiresAt: Date.now() + MQ_INSTANCE_TTL_MS });
  return data.instances;
}

export async function resolveMqInstance(client, args, options = {}) {
  const envCode = options.fixed || args.cluster || args.envCode ? resolveLogEnv(args, options) : null;
  const instances = await mqInstances(client);
  // Resolve current metadata each time; MQ instance IDs are not SQL instance IDs.
  const candidates = instances.filter(row =>
    (!envCode || row.envCode === envCode) &&
    (!options.fixedInstanceName || row.instanceName === options.fixedInstanceName) &&
    (args.instanceId == null || String(row.id) === String(args.instanceId)) &&
    (!args.instanceName || row.instanceName === args.instanceName)
  );
  const matches = !envCode && args.instanceId == null && !args.instanceName ? candidates.filter(row => row.envCode === (options.defaultEnvCode || 'yhyy')) : candidates;
  if (matches.length !== 1) {
    // An instance that exists but belongs to another environment is the most
    // common miss, and reporting it as "not found" sends the caller looking for
    // an id it already has. Name the environment mismatch and list what is valid.
    const requested = args.instanceId == null && !args.instanceName ? null : instances.find(row =>
      (args.instanceId != null && String(row.id) === String(args.instanceId)) ||
      (args.instanceName && row.instanceName === args.instanceName));
    const usable = (matches.length ? matches : instances.filter(row => !envCode || row.envCode === envCode))
      .map(({id,instanceName,envCode})=>({id,instanceName,envCode}));
    const message = requested && envCode && requested.envCode !== envCode
      ? `MQ 实例「${requested.instanceName}」属于环境 ${requested.envCode}，当前目标环境是 ${envCode}。请选择该环境下的实例，或显式指定 cluster/envCode。`
      : 'MQ 实例未找到或不唯一，请先列出实例并指定 instanceId/instanceName 或 A/B 集群。';
    throw new MatrixQueryError(message, {
      code: 'MQ_INSTANCE_UNRESOLVED',
      hint: requested
        ? `实例 ${requested.id}「${requested.instanceName}」的 envCode 是 ${requested.envCode}；本次可用的实例：${usable.map(row => `${row.id} ${row.instanceName}(${row.envCode})`).join('、') || '无'}。`
        : undefined,
      candidates: usable,
    });
  }
  return matches[0];
}

const required = (args, keys) => {
  for (const key of keys) if (typeof args[key] !== 'string' || !args[key].trim()) throw new MatrixQueryError(`缺少 MQ 参数 ${key}`, { code: 'INVALID_MQ_ARGUMENT' });
};
const pick = (args, keys) => Object.fromEntries(keys.filter(key => args[key] != null).map(key => [key, args[key]]));
export function buildMqOperation(operation, args) {
  const page = { pageIndex: args.pageIndex ?? 1, pageSize: args.pageSize ?? 20 };
  switch (operation) {
    case 'topics': {
      const topicName = args.topicName?.trim();
      if (args.exact) required({topicName}, ['topicName']);
      return ['topic/list', {...page, ...pick({...args, topicName}, ['topicName','messageType'])}];
    }
    case 'groups': return ['group/list', {...page,...pick(args,['groupId'])}];
    case 'cluster': return ['cluster/info', {}];
    case 'broker': required(args,['brokerAddr']); return ['cluster/brokerConfig',pick(args,['brokerAddr'])];
    case 'subscriptions': {
      const key = args.kind === 'topic' ? 'topicName' : 'groupId'; required(args,[key]);
      return [`${args.kind}/subDetail`,pick(args,[key])];
    }
    case 'messages': {
      required(args,['topicName']);
      const payload = {...page,...pick(args,['topicName'])};
      if (args.searchWay === 'msgId') { required(args,['msgId']); return ['messagesByMsgId',{...payload,msgId:args.msgId}]; }
      if (args.searchWay === 'msgKey') { required(args,['msgKey']); return ['messagesByMsgKey',{...payload,msgKey:args.msgKey}]; }
      required(args,['startTime','endTime']);
      const parse = value => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? Date.parse(value.replace(' ','T')+'+08:00') : NaN;
      const start=parse(args.startTime), end=parse(args.endTime);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end<=start) throw new MatrixQueryError('MQ 时间需为北京时间 YYYY-MM-DD HH:mm:ss，且结束时间晚于开始时间。',{code:'INVALID_MQ_TIME'});
      if (end - start > 24 * 60 * 60 * 1000) throw new MatrixQueryError('MQ Topic 时间范围最多 24 小时，请缩小范围后重试。',{code:'MQ_TIME_RANGE_TOO_LARGE'});
      return ['message/list',{...payload,...pick(args,['startTime','endTime'])}];
    }
    case 'message': required(args,['topicName','msgId']); return ['message',pick(args,['topicName','msgId'])];
    default: throw new MatrixQueryError('未知 MQ 操作',{code:'INVALID_MQ_OPERATION'});
  }
}

export async function runMqOperation(client, operation, args, options = {}) {
  // Validate the read operation before network I/O.
  const [endpoint,payload] = buildMqOperation(operation,args);
  const instance = await resolveMqInstance(client,args,options);
  const result = await mqApi(client,endpoint,{instanceId:instance.id,...payload});
  if (operation === 'topics' && !Array.isArray(result.data?.dataSource)) {
    throw new MatrixQueryError('MQ Topic 接口未返回 dataSource 数组。', {code: 'INVALID_MQ_RESPONSE'});
  }
  const exactTopic = operation === 'topics' && args.exact;
  const topicRows = exactTopic ? result.data.dataSource : null;
  const exactRows = topicRows?.filter(row => row?.name === payload.topicName);
  const total = result.data?.pageInfo?.total;
  const knownTotal = (typeof total === 'number' || (typeof total === 'string' && /^\d+$/.test(total)))
    && Number.isSafeInteger(Number(total)) && Number(total) >= 0;
  const exactComplete = Boolean(exactTopic && payload.pageIndex === 1 && knownTotal && topicRows.length === Number(total));
  const hasNextPage = Boolean(exactTopic && knownTotal && payload.pageIndex * payload.pageSize < Number(total));
  return {
    target:{instanceId:instance.id,instanceName:instance.instanceName,envCode:instance.envCode},
    coverage: {
      complete: exactTopic ? exactComplete : !(operation === 'messages' || operation === 'topics' || operation === 'groups'),
      truncated: false,
      pagination: operation === 'messages' || operation === 'topics' || operation === 'groups' ? 'backend' : 'none',
    },
    ...result,
    ...(exactTopic ? {
      data: {...result.data, dataSource: exactRows},
      topicMatch: {
        topicName: payload.topicName,
        status: exactRows.length ? 'found' : exactComplete ? 'no_match' : 'unresolved',
        scannedOnPage: topicRows.length,
        nextPageIndex: hasNextPage ? payload.pageIndex + 1 : null,
      },
    } : {}),
  };
}

export function registerMqTools(server, { z, makeClient, toolResult, errorResult, toolPrefix = 'yh', scope = {} }) {
  const envOptions = {
    fixed: scope.fixed,
    fixedInstanceName: scope.fixedInstanceName,
    defaultEnvCode: scope.defaultEnvCode || 'yhyy',
    envCodes: scope.envCodes || ['yhyy', 'yhyy-clusterb'],
    clusters: scope.clusters || { A: 'yhyy', B: 'yhyy-clusterb' },
    invalidMessage: scope.invalidMessage,
  };
  const target = {
    ...(!scope.fixed ? { cluster:z.enum(Object.keys(envOptions.clusters)).optional().describe('MQ 集群；未指定实例时使用默认环境') } : {}),
    envCode:z.string().optional(),
    instanceId:z.union([z.string().min(1),z.number().int().positive()]).optional().describe(`MQ 实例 ID，须从 ${toolPrefix}_matrix_mq_instances 获取，不能使用 SQL 实例 ID`),
    instanceName:z.string().min(1).optional().describe('MQ 实例完整名称'),
  };
  const page={pageIndex:z.number().int().min(1).default(1),pageSize:z.number().int().min(1).max(100).default(20)};
  const str=()=>z.string().min(1);
  const register=(suffix,description,schema,handler)=>server.registerTool(`${toolPrefix}_matrix_mq_${suffix}`,{
    description,inputSchema:schema,annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async args=>{try{return toolResult(await handler(await makeClient({}),args),'Matrix MQ 中心只读查询结果');}catch(error){return errorResult(error);}});
  const op=(name,description,schema,operation)=>register(name,description,{...target,...schema},(c,a)=>runMqOperation(c,operation,a,envOptions));
  register('instances','列出 MQ 中心实例及环境 Code；用于解析实例 ID。',{},async c=>{
    const instances=await mqInstances(c);
    return {instances:scope.fixed?instances.filter(row=>envOptions.envCodes.includes(row.envCode) && (!envOptions.fixedInstanceName || row.instanceName === envOptions.fixedInstanceName)):instances};
  });
  register('topic_types','列出 MQ Topic 类型。',{},async c=>mqApi(c,'topic/type',{},'GET'));
  op('topics','分页查询 Topic。已知完整名称时传 topicName 和 exact=true，结果仅保留同名项；无匹配时核对 topicMatch.status。只查已知 Topic 的订阅或消息时，直接调用对应工具。',{...page,topicName:z.string().trim().min(1).optional(),exact:z.boolean().default(false),messageType:str().optional()},'topics');
  op('groups','分页查询消费 Group 列表，可按 Group ID 筛选。',{...page,groupId:str().optional()},'groups');
  op('cluster','查询 MQ Cluster、Broker 状态、TPS 和生产消费计数。',{},'cluster');
  op('broker_config','查看指定 Broker 配置，brokerAddr 来自 MQ cluster 返回的 brokerAddrTable。',{brokerAddr:str()},'broker');
  op('subscriptions','查询 Topic 的订阅组、积压量和上次消费时间，或 Group 的订阅 Topic。',{kind:z.enum(['topic','group']),topicName:str().optional(),groupId:str().optional()},'subscriptions');
  op('messages','按 Topic 时间范围、Message ID 或 Message Key 查询消息。Topic 查询必须指定北京时间起止范围。',{...page,topicName:str(),searchWay:z.enum(['topicName','msgId','msgKey']),msgId:str().optional(),msgKey:str().optional(),startTime:str().optional(),endTime:str().optional()},'messages');
  op('message','查询消息详情、完整消息体、生产者信息、消费轨迹和消费错误。',{topicName:str(),msgId:str()},'message');
}
