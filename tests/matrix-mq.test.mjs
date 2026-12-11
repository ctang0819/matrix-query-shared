import test from 'node:test';
import assert from 'node:assert/strict';
import {z} from 'zod';
import {buildMqOperation,mqApi,resolveMqInstance,runMqOperation,registerMqTools} from '../scripts/matrix-mq.mjs';
const instanceResponse={ok:true,json:{success:true,data:{instances:[{id:13,instanceName:'A MQ',envCode:'yhyy'},{id:12,instanceName:'B MQ',envCode:'yhyy-clusterb'}]}}};

test('MQ instance routing uses current metadata and rejects cross-cluster IDs',async()=>{
 const c={apiPrefix:'/v1',request:async()=>instanceResponse};
 assert.equal((await resolveMqInstance(c,{cluster:'B'})).id,12);
 assert.equal((await resolveMqInstance(c,{})).id,13);
 await assert.rejects(resolveMqInstance(c,{cluster:'A',instanceId:12}),error=>{
  // The id exists but belongs to B; saying "not found" would be wrong.
  assert.equal(error.code,'MQ_INSTANCE_UNRESOLVED');
  assert.match(error.message,/属于环境 yhyy-clusterb/);
  assert.match(error.hint,/envCode 是 yhyy-clusterb/);
  assert.match(error.hint,/13 A MQ/);
  assert.deepEqual(error.candidates,[{id:13,instanceName:'A MQ',envCode:'yhyy'}]);
  return true;
 });
});
test('query modes enforce identifiers, time ranges and preserve pagination',()=>{
 assert.deepEqual(buildMqOperation('messages',{searchWay:'msgKey',topicName:'T',msgKey:'K',pageIndex:2,pageSize:5}),['messagesByMsgKey',{pageIndex:2,pageSize:5,topicName:'T',msgKey:'K'}]);
 assert.throws(()=>buildMqOperation('messages',{searchWay:'msgId',topicName:'T'}));
 assert.throws(()=>buildMqOperation('messages',{searchWay:'topicName',topicName:'T',startTime:'2026-11-13 09:00:00',endTime:'2026-11-13 08:00:00'}));
 assert.equal(buildMqOperation('messages',{searchWay:'topicName',topicName:'T',startTime:'2026-11-13 08:00:00',endTime:'2026-11-13 09:00:00'})[0],'message/list');
 assert.throws(()=>buildMqOperation('messages',{searchWay:'topicName',topicName:'T',startTime:'2026-11-13 08:00:00',endTime:'2026-11-14 09:00:00'}),{code:'MQ_TIME_RANGE_TOO_LARGE'});
 assert.deepEqual(buildMqOperation('subscriptions',{kind:'group',groupId:'G'}),['group/subDetail',{groupId:'G'}]);
});
test('write endpoints and unknown operations are rejected before network I/O',async()=>{
 let calls=0;const c={apiPrefix:'/v1',request:async()=>{calls++;return instanceResponse;}};
 for(const endpoint of ['topic/create','topic/delete','group/create','group/delete','message/send','message/resend','message/../message/send']) await assert.rejects(mqApi(c,endpoint,{}),{code:'MQ_OPERATION_FORBIDDEN'});
 await assert.rejects(mqApi(c,'topic/list',{},'DELETE'),{code:'MQ_OPERATION_FORBIDDEN'});
 for(const operation of ['send','resend','topic_manage','group_manage']) await assert.rejects(runMqOperation(c,operation,{}));
 assert.equal(calls,0);
});
test('only read tools are exposed and backend errors are not empty success',async()=>{
 const registered=[];registerMqTools({registerTool:(name,definition)=>registered.push({name,...definition})},{z});
 assert.equal(registered.length,9);
 assert(registered.every(t=>t.annotations.readOnlyHint && !t.annotations.destructiveHint));
 assert(registered.every(t=>!/(send|manage|delete|create)/.test(t.name)));
 await assert.rejects(mqApi({apiPrefix:'/v1',request:async()=>({ok:true,status:200,json:{success:false,errorMsg:'denied'}})},'topic/list'),/denied/);
});

test('exact Topic only returns matching names and treats an incomplete miss as unresolved', async () => {
  let data = {dataSource:[{name:'SETTLE'},{name:'SETTLE_RETRY'}],pageInfo:{total:2}};
  const c = {apiPrefix:'/v1', request:async (route, options) => {
    if (route.endsWith('/instance/list')) return instanceResponse;
    assert.equal(JSON.parse(options.body).topicName, 'SETTLE');
    return {ok:true,json:{success:true,data}};
  }};
  const args = {cluster:'A',topicName:' SETTLE ',exact:true,pageSize:2};
  const found = await runMqOperation(c,'topics',args);
  assert.deepEqual(found.data.dataSource,[{name:'SETTLE'}]);
  assert.equal(found.topicMatch.status,'found');
  assert.equal(found.coverage.complete,true);
  data = {dataSource:[{name:'SETTLE_RETRY'},{name:'SETTLE_OTHER'}],pageInfo:{total:4}};
  const partial = await runMqOperation(c,'topics',args);
  assert.equal(partial.topicMatch.status,'unresolved');
  assert.equal(partial.topicMatch.nextPageIndex,2);
  data.pageInfo.total = 2;
  assert.equal((await runMqOperation(c,'topics',args)).topicMatch.status,'no_match');
});
