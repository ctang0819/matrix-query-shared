// Explicit read-only smoke check against the configured Yuhang endpoint.
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const c=new Client({name:'verify-yh-logs',version:'1.0.0'});
const transport=new StdioClientTransport({command:process.execPath,args:[new URL('../scripts/launch.mjs',import.meta.url).pathname,'yh'],stderr:'pipe'});
try {
  await c.connect(transport);
  const listed=await c.listTools();
  for(const name of ['yh_matrix_log_stores','yh_matrix_logs','yh_matrix_query']) assert(listed.tools.some(t=>t.name===name),name);
  console.log('MCP tool discovery passed');
  const endTime=Math.floor(Date.now()/1000),startTime=endTime-60;
  for (const cluster of ['A','B']) {
    const stores=await c.callTool({name:'yh_matrix_log_stores',arguments:{cluster}});
    assert(!stores.isError,JSON.stringify(stores));assert(stores.structuredContent.stores.includes('error_log'));
    const result=await c.callTool({name:'yh_matrix_logs',arguments:{cluster,startTime,endTime,limit:2}});
    assert(!result.isError,JSON.stringify(result));
    const r=result.structuredContent;assert.equal(r.target.cluster,cluster);assert(r.logs.length<=2);
    console.log(JSON.stringify({cluster,envCode:r.target.envCode,stores:stores.structuredContent.stores,returned:r.returned,total:r.total,backendReturned:r.backendReturned}));
  }
  const filtered=await c.callTool({name:'yh_matrix_logs',arguments:{cluster:'A',startTime:'2026-11-13 09:06:00',endTime:'2026-11-13 09:06:20',appCode:'hbos-mc',traceId:'17a77dbfb9c54f5c90e19b628067270a.18789561.17945317509530897',message:'consume message failed',limit:5,detail:'full'}});
  assert(!filtered.isError,JSON.stringify(filtered));
  const f=filtered.structuredContent;
  assert(f.logs.length>0,'Known screenshot log must be found');
  for(const row of f.logs) {assert.equal(row.traceId,'17a77dbfb9c54f5c90e19b628067270a.18789561.17945317509530897');assert.match(row.message,/consume message failed/);assert.match(row.message,/MedicationTaskFormConsumer/);}
  console.log(JSON.stringify({filteredScreenshotTrace:true,returned:f.returned,total:f.total,stackPreserved:true}));
  const conflict=await c.callTool({name:'yh_matrix_logs',arguments:{cluster:'B',envCode:'yhyy'}});
  assert(conflict.isError);console.log('MCP conflict handling passed');
} finally {await c.close();}
