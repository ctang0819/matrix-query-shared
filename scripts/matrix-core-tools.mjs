import { createTableService } from './matrix-table-service.mjs';
import { prepareReadOnlySql, sqlCoverage, extractSingleTable } from './matrix-sql.mjs';
export function registerCoreTools({register,z,makeClient,toolResult,resolveInstanceTarget,resolveDatabaseCode,getSearchConfig,cache}) {
 const service=createTableService({getSearchConfig,cache});
 const target={username:z.string().optional(),password:z.string().optional(),envCode:z.string().optional(),instanceId:z.number().int().positive().optional(),instanceName:z.string().trim().min(1).optional()};
 const search={...target,keyword:z.string().trim().min(1),dbCode:z.string().trim().min(1).optional(),instanceNames:z.array(z.string().trim().min(1)).optional(),clusterProperty:z.literal('mysql').optional(),exact:z.boolean().default(false),limit:z.number().int().min(1).max(100).default(20),maxInstances:z.number().int().min(1).max(50).optional(),refresh:z.boolean().default(false)};
 const probe={probe:z.boolean().default(true),maxProbes:z.number().int().min(1).max(10).default(5)};
 for(const [suffix,method,extra,description] of [
  ['find_tables','search',{},'按明确环境和实例范围搜索表；缓存命中仅代表候选，完整性见 coverage。'],
  ['locate_table','locate',probe,'定位表并探测访问权限。截断、未探测或多个目标时不返回 selected。'],
  ['inspect_table','inspect',{...probe,sampleRows:z.number().int().min(0).max(20).default(0)},'表名位置未知时一次定位并读取字段和可选样例；已知实例/库/精确表时传 exact=true 走短路径。']]) {
  register('zy_matrix_'+suffix,{description,inputSchema:{...search,...extra}},async args=>{
   const client=await makeClient(args);
   if(args.dbCode) args.dbCode=await resolveDatabaseCode({dbCode:args.dbCode,profileId:client.profileId});
   const result = await service[method](client,args);
   if (result.nextActions) result.nextActions = result.nextActions.map(({action,...rest}) => ({action,tool:client.toolPrefix ? client.toolPrefix+'_matrix_'+action : undefined,...rest}));
   return toolResult(result,'Matrix table discovery');
  });
 }
 register('zy_matrix_query',{description:'已知实例、库、表时直接只读查询，无需重复 capabilities/inspect。缺 dbCode 只支持单表精确解析；候选不唯一时不执行。',inputSchema:{...target,dbCode:z.string().trim().min(1).optional(),tableCode:z.string().trim().min(1).optional(),sql:z.string().min(1),limit:z.number().int().min(1).max(1000).default(200)}},async args=>{
  const query=prepareReadOnlySql(args.sql,args.limit);
  const client=await makeClient(args); let dbCode=args.dbCode,autoResolved=null,options={...args};
  if(!dbCode){
   const table=extractSingleTable(query.sql);
   if(!table || (args.tableCode && table!==args.tableCode)) throw Object.assign(new Error('Specify dbCode for joins, qualified names, or ambiguous SQL.'),{code:'MISSING_DB_CODE'});
   const found=await service.locate(client,{...args,keyword:table,exact:true,limit:100,maxProbes:5});
   if(!found.selected) throw Object.assign(new Error('A unique table target was not established. Specify instanceId and dbCode.'),{code:'AMBIGUOUS_TARGET',candidates:found.matches,coverage:found.coverage});
   autoResolved=found.selected; options={...options,...found.selected}; dbCode=found.selected.dbCode;
  }
  if (!autoResolved) dbCode=await resolveDatabaseCode({dbCode,profileId:client.profileId});
  const target=await resolveInstanceTarget(client,{...options,dbCode});
  const rows=await client.queryRows({envCode:args.envCode||client.envCode,...target,dbCode,tableCode:args.tableCode||autoResolved?.tableCode,sqlContent:query.sql});
  return toolResult({rows,target:{envCode:args.envCode||client.envCode,...target,dbCode,tableCode:args.tableCode||autoResolved?.tableCode||null},autoResolved,query,coverage:sqlCoverage(rows,query)},`Returned ${rows.length} rows.`);
 });
}
