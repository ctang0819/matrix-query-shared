// Read-only checks against the configured Yuhang MQ center; never mutates MQ.
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const c=new Client({name:'verify-yh-mq',version:'1.0.0'});
const transport=new StdioClientTransport({command:process.execPath,args:[new URL('../scripts/launch.mjs',import.meta.url).pathname,'yh'],stderr:'pipe'});
const topicName='TOPIC_HBOS_MEDICATION_TASK_FORM';
async function call(suffix,args={}) {
 const r=await c.callTool({name:'yh_matrix_mq_'+suffix,arguments:args});
 assert(!r.isError,JSON.stringify(r));assert(r.structuredContent);return r.structuredContent;
}
try {
 await c.connect(transport);
 const {tools}=await c.listTools();const mq=tools.filter(t=>t.name.startsWith('yh_matrix_mq_'));
 assert.equal(mq.length,9);assert(mq.every(t=>t.annotations.readOnlyHint && !t.annotations.destructiveHint));
 assert(!tools.some(t=>/yh_matrix_mq_.*(send|delete|create|manage)/.test(t.name)));
 const instances=await call('instances');assert(instances.instances.some(i=>i.envCode==='yhyy-clusterb'));
 assert((await call('topic_types')).data.includes('normal'));
 for(const cluster of ['A','B']) {
  const t=await call('topics',{cluster,pageSize:2});assert(Array.isArray(t.data.dataSource));
  const g=await call('groups',{cluster,pageSize:2});assert(Array.isArray(g.data.dataSource));
  const info=await call('cluster',{cluster});assert(info.data.clusterInfo);
  const broker=Object.values(info.data.clusterInfo.brokerAddrTable)[0];
  const brokerAddr=Object.values(broker.brokerAddrs)[0];
  const config=await call('broker_config',{cluster,brokerAddr});assert(config.data && typeof config.data==='object');
  console.log(JSON.stringify({cluster,instanceId:t.target.instanceId,topicTotal:t.data.pageInfo.total,groupTotal:g.data.pageInfo.total,brokerConfig:true}));
 }
 const subscription=await call('subscriptions',{cluster:'A',kind:'topic',topicName});assert(Array.isArray(subscription.data.groups));
 const groupId=subscription.data.groups[0].groupId;
 assert(Array.isArray((await call('subscriptions',{cluster:'A',kind:'group',groupId})).data.topics));
 const list=await call('messages',{cluster:'A',topicName,searchWay:'topicName',startTime:'2026-11-13 09:02:30',endTime:'2026-11-13 09:02:40',pageSize:2});assert(Array.isArray(list.data.dataSource));
 const id=await call('messages',{cluster:'A',topicName,searchWay:'msgId',msgId:'647D60E400016E5FBA903FBD0973893B',pageSize:2});assert(id.data.dataSource.length);
 const detail=await call('message',{cluster:'A',topicName,msgId:id.data.dataSource[0].messageId});assert(detail.data.body);assert(Array.isArray(detail.data.messageTrackList));
 const msgKey=detail.data.key || id.data.dataSource[0].key;
 if(msgKey) {const key=await call('messages',{cluster:'A',topicName,searchWay:'msgKey',msgKey,pageSize:2});assert(Array.isArray(key.data.dataSource));console.log('Message Key query passed');}
 else {const key=await call('messages',{cluster:'A',topicName,searchWay:'msgKey',msgKey:'MATRIX_READONLY_SMOKE_NO_MATCH',pageSize:2});assert(Array.isArray(key.data.dataSource));console.log('Message Key empty-result query passed');}
 console.log('Read-only MCP discovery, Topic/Group subscriptions, all three message query modes, message body and consumption tracks passed.');
} finally {await c.close();}
