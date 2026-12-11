import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

test('MCP inspect, query and ambiguity return usable structured results offline',{timeout:10000}, async()=>{
 const cacheDir=await mkdtemp(path.join(tmpdir(),'matrix-core-mcp-'));
 const transport=new StdioClientTransport({
   command:process.execPath,stderr:'pipe',
   args:['--import',fileURLToPath(new URL('./fixtures/matrix-core-backend.mjs',import.meta.url)),fileURLToPath(new URL('../scripts/matrix-mcp-server.mjs',import.meta.url))],
   env:{MATRIX_PROFILE_ID:'zy',MATRIX_TOOL_PREFIX:'zy',MATRIX_CACHE_DIR:cacheDir,MATRIX_LOCATE_INSTANCES:'Fixture HIS'},
 });
 const client=new Client({name:'matrix-fixture-test',version:'1'});
 const target={envCode:'fixture',instanceId:7,dbCode:'fixture_db',tableCode:'fixture_order'};
 try {
   await client.connect(transport);
   const call=(suffix,args)=>client.callTool({name:'zy_matrix_'+suffix,arguments:{username:'fixture',password:'fixture',...args}},undefined,{timeout:3000});
   const direct = await call('query', {envCode:target.envCode, instanceName:'Fixture HIS', dbCode:target.dbCode, sql:'SELECT id FROM fixture_order LIMIT 2'});
   assert.equal(direct.isError, undefined);
   assert.equal(direct.structuredContent.target.instanceId, 7);
   assert.deepEqual(direct.structuredContent.rows, [{id:1},{id:2}]);
   const inspected=await call('inspect_table',{...target,keyword:target.tableCode,exact:true,sampleRows:2});
   assert.equal(inspected.isError,undefined,JSON.stringify(inspected));
   const data=inspected.structuredContent;
   assert.equal(data.status,'resolved'); assert.equal(data.fields[0].fieldCode,'id');
   assert.deepEqual(data.nextActions[0].arguments,target);
   assert.equal(data.nextActions[0].tool,'zy_matrix_query');
   const result=await call('query',{...data.nextActions[0].arguments,sql:'SELECT id FROM fixture_order LIMIT 500',limit:2});
   assert.equal(result.structuredContent.query.effectiveLimit,2);
   assert.equal(result.structuredContent.coverage.limitReached,true);
   const ambiguous=await call('query',{envCode:'fixture',sql:'SELECT id FROM fixture_order'});
   assert.equal(ambiguous.isError,true);
   assert.equal(ambiguous.structuredContent.error.code,'AMBIGUOUS_TARGET');
   assert.equal(ambiguous.structuredContent.error.candidates.length,2);
 } finally {
   await client.close();
   await transport.close();
   await rm(cacheDir,{recursive:true,force:true});
 }
});
