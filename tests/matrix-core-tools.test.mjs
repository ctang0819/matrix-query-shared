import test from 'node:test';
import assert from 'node:assert/strict';
import {z} from 'zod';
import {createTableService,selectTable} from '../scripts/matrix-table-service.mjs';
import {registerCoreTools} from '../scripts/matrix-core-tools.mjs';
import {prepareReadOnlySql,sqlCoverage} from '../scripts/matrix-sql.mjs';
const target={instanceId:1,instanceName:'HIS',envCode:'A',dbCode:'db',tableCode:'orders'};
function fixture(names=['orders']) {
 const calls=[];
 const cache={listCachedInstances:async()=>[{InstanceId:1,InstanceName:'HIS'}],listCachedDatabases:async()=>['db'],listCachedTables:async()=>names,listCachedFields:async()=>[{name:'id'}],searchCachedTables:async()=>({matches:[],total:0,coverage:{complete:false}})};
 const client={envCode:'A',queryRows:async args=>{calls.push(args);return[];}};
 return {cache,client,calls};
}
test('selection rejects unknown, truncated and multiple locations even if only one is accessible',()=>{
 assert.equal(selectTable([{...target,accessible:true},{...target,instanceId:2,accessible:null}],{complete:true}),null);
 assert.equal(selectTable([{...target,accessible:true}],{complete:true,truncated:true}),null);
 assert.equal(selectTable([{...target,accessible:true},{...target,instanceId:2,accessible:false}],{complete:true}),null);
});
test('inspect returns complete metadata for explicit exact target without table enumeration',async()=>{
 const f=fixture();f.cache.listCachedTables=async()=>{throw new Error('unnecessary scan');};
 const r=await createTableService({cache:f.cache}).inspect(f.client,{...target,keyword:'orders',exact:true,sampleRows:2});
 assert.equal(r.status,'resolved');assert.equal(r.fields.length,1);assert.equal(f.calls.length,2);assert.match(f.calls[1].sqlContent,/LIMIT 2$/);
});
test('limited discovery and timed-out probes cannot auto-select',async()=>{
 const f=fixture(['orders','orders_archive']);const service=createTableService({cache:f.cache,getSearchConfig:async()=>({probeTimeoutMs:5})});
 assert.equal((await service.locate(f.client,{keyword:'orders',limit:1})).selected,null);
 f.client.queryRows=()=>new Promise(()=>{});
 const r=await service.locate(f.client,{keyword:'orders',exact:true});assert.equal(r.selected,null);assert.equal(r.matches[0].accessible,null);
});
test('partial metadata failure is retained rather than interpreted as unique target',async()=>{
 const f=fixture();f.cache.listCachedDatabases=async()=>['db','missing'];f.cache.listCachedTables=async(c,id,db)=>{if(db==='missing')throw Error('denied');return ['orders'];};
 const r=await createTableService({cache:f.cache}).locate(f.client,{keyword:'orders'});
 assert.equal(r.selected,null);assert.equal(r.coverage.errors.length,1);
});
test('SQL parser honors literals and effective limits, rejecting write operations',()=>{
 assert.equal(prepareReadOnlySql("select 'delete; # hi' as note from orders LIMIT 5",200).effectiveLimit,5);
 assert.match(prepareReadOnlySql('select * from orders LIMIT 50000',20).sql,/LIMIT 20$/);
 assert.match(prepareReadOnlySql('select * from orders limit 30 offset 4',10).sql,/limit 10 offset 4$/);
 assert.match(prepareReadOnlySql('select * from orders -- tail',3).sql,/LIMIT 3 -- tail$/);
 for(const sql of ['delete from orders','select 1; select 2','select * into outfile \'x\' from orders','select sleep(1)','select /*!50000 1 */'])assert.throws(()=>prepareReadOnlySql(sql));
 assert.equal(sqlCoverage(Array(5),prepareReadOnlySql('select * from orders limit 5')).limitReached,true);
 assert.equal(sqlCoverage([],prepareReadOnlySql('show tables')).truncated,null);
});
test('registered query bypasses discovery for explicit target and blocks ambiguous auto-query',async()=>{
 const f=fixture(['orders','orders_archive']); const handlers=new Map();
 registerCoreTools({register:(name,def,fn)=>handlers.set(name,args=>fn(z.object(def.inputSchema).parse(args))),z,makeClient:async()=>f.client,toolResult:d=>d,resolveDatabaseCode:async a=>a.dbCode,resolveInstanceTarget:async()=>target,cache:f.cache});
 const query=handlers.get('zy_matrix_query');
 await query({...target,sql:'select * from orders limit 500',limit:3});
 assert.equal(f.calls.length,1);assert.match(f.calls[0].sqlContent,/limit 3$/);
 f.cache.listCachedDatabases=async()=>['db','second'];
 await assert.rejects(query({sql:'select * from orders'}),{code:'AMBIGUOUS_TARGET'});
 assert(f.calls.slice(1).every(call=>call.sqlContent.startsWith('SELECT 1')));
});
