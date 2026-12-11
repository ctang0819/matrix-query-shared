import * as metadata from './matrix-metadata-cache.mjs';

const norm = value => String(value ?? '').trim().toLowerCase();
const instanceId = row => row.InstanceId ?? row.id ?? row.instanceId;
const instanceName = row => row.InstanceName ?? row.name ?? row.instanceName;
const tableKey = row => JSON.stringify([row.instanceId, row.dbCode, row.tableCode]);
const quote = value => '`' + String(value).replaceAll('`', '``') + '`';
function problem(code, message, extra = {}) { return Object.assign(new Error(message), { code, ...extra }); }
export async function mapBounded(items, fn, concurrency = 4) {
  const output = new Array(items.length); let cursor = 0;
  await Promise.all(Array.from({length: Math.min(concurrency, items.length)}, async () => {
    while (cursor < items.length) { const i = cursor++; output[i] = await fn(items[i], i); }
  }));
  return output;
}
const rank = (name, keyword) => name === keyword ? 100 : norm(name) === norm(keyword) ? 90 : norm(name).includes(norm(keyword)) ? 50 : -1;

// Exported to test the selection boundary separately from network/cache behaviour.
export function selectTable(matches, coverage) {
  if (coverage.complete !== true || coverage.truncated || matches.some(row => row.accessible == null)) return null;
  // Permission is not evidence of business intent. Multiple actual locations remain ambiguous.
  return matches.length === 1 && matches[0].accessible === true ? matches[0] : null;
}

export function createTableService({ cache = metadata, getSearchConfig = async () => ({ instances: [] }) } = {}) {
  async function scope(client, args) {
    const envCode = args.envCode || client.envCode;
    if (!envCode) throw problem('MISSING_ENV', 'Specify an environment before searching tables.');
    const visible = (await cache.listCachedInstances(client, {envCode, clusterProperty: args.clusterProperty || 'mysql', refresh: args.refresh})).filter(row => (row.envCode ?? row.EnvCode ?? envCode) === envCode);
    const config = await getSearchConfig();
    if (args.instanceNames?.length && (args.instanceId != null || args.instanceName)) {
      throw problem('TARGET_CONFLICT', 'Use instanceNames or an explicit instanceId/instanceName pair.');
    }
    const requested = args.instanceId != null ? [String(args.instanceId)] : args.instanceName ? [args.instanceName] : args.instanceNames ?? config.instances ?? [];
    const missing = [], chosen = [];
    for (const value of requested) {
      const rows = visible.filter(row => String(instanceId(row)) === String(value) || norm(instanceName(row)) === norm(value));
      if (rows.length !== 1) { missing.push(value); continue; }
      if (args.instanceId != null && args.instanceName && norm(instanceName(rows[0])) !== norm(args.instanceName)) throw problem('TARGET_CONFLICT', 'instanceId and instanceName identify different instances.');
      chosen.push(rows[0]);
    }
    if (missing.length && (args.instanceId != null || args.instanceName)) throw problem('TARGET_NOT_FOUND', 'Explicit instance is missing or ambiguous in the requested environment.', {candidates: missing});
    const all = [...new Map((requested.length ? chosen : visible).map(row => [String(instanceId(row)), row])).values()];
    const selected = all.slice(0, args.maxInstances ?? all.length);
    return { envCode, instances: selected, coverage: {scope:'requested_instances', source:'metadata', requested, missing,
      searched: selected.map(row=>({instanceId:instanceId(row),instanceName:instanceName(row)})),
      truncated: selected.length < all.length, complete: missing.length === 0 && selected.length === all.length} };
  }

  async function search(client, args = {}) {
    if (!String(args.keyword || '').trim()) throw problem('MISSING_TABLE', 'keyword must be a nonempty table name or fragment.');
    const {envCode, instances, coverage: scopeCoverage} = await scope(client,args);
    const limit = args.limit ?? 20, errors = []; let matches = [], source;
    const cacheOptions = {envCode, clusterProperty: args.clusterProperty || 'mysql', allowedInstanceIds: instances.map(instanceId),
      dbCode: args.dbCode, limit, matchMode: args.exact ? 'exact' : 'fuzzy'};
    if (!args.refresh && !args.requireComplete) {
      const cached = await cache.searchCachedTables(client,args.keyword,cacheOptions);
      if (cached.matches.length) {
        const names = new Map(instances.map(row => [String(instanceId(row)), instanceName(row)]));
        const filtered = cached.matches.filter(row=>names.has(String(row.instanceId)) && (!args.exact || row.tableCode === args.keyword)).map(row=>({...row,envCode,instanceName:names.get(String(row.instanceId))}));
        return {matches:filtered.slice(0,limit), total:cached.total, coverage:{...scopeCoverage, ...cached.coverage, source:'cache',
          complete:false, mayBePartial:true, truncated:scopeCoverage.truncated || cached.coverage.truncated || cached.total > limit}};
      }
    }
    source = args.refresh ? 'live' : 'metadata';
    const groups = await mapBounded(instances, async row => {
      const id = instanceId(row), name = instanceName(row);
      try {
        const dbs = args.dbCode ? [args.dbCode] : await cache.listCachedDatabases(client,{envCode,instanceId:id,refresh:args.refresh});
        return dbs.map(db=>({envCode, instanceId:id,instanceName:name,dbCode:typeof db==='string'?db:db.dbCode})).filter(db=>db.dbCode);
      } catch(error) { errors.push({instanceId:id,code:error.code||'METADATA_FAILED',message:error.message}); return []; }
    });
    const groupsOfTables = await mapBounded(groups.flat(), async target => {
      try {
        const names = await cache.listCachedTables(client,target.instanceId,target.dbCode,{envCode,refresh:args.refresh});
        return names.filter(name=>args.exact ? name===args.keyword : rank(name,args.keyword)>=0).map(tableCode=>({...target,tableCode}));
      } catch(error) { errors.push({...target,code:error.code||'METADATA_FAILED',message:error.message}); return []; }
    });
    matches = [...new Map(groupsOfTables.flat().map(row=>[tableKey(row),row])).values()];
    matches.sort((a,b)=>rank(b.tableCode,args.keyword)-rank(a.tableCode,args.keyword) || tableKey(a).localeCompare(tableKey(b)));
    const total = matches.length, truncated = scopeCoverage.truncated || total > limit;
    return {matches:matches.slice(0,limit),total,coverage:{...scopeCoverage,source,complete:scopeCoverage.complete && !truncated && !errors.length,
      truncated, mayBePartial:!args.refresh, freshness: args.refresh?'live':'cache_or_live', errors}};
  }

  async function probe(client,args,candidates) {
    const config = await getSearchConfig(); const cap = args.maxProbes ?? config.maxProbeCandidates ?? 5;
    return mapBounded(candidates,async (target,index)=>{
      if (args.probe === false || index >= cap) return {...target,accessible:null,probeStatus:'not_requested'};
      const timeoutMs = config.probeTimeoutMs ?? 5000;
      const controller = new AbortController(); let timer;
      try {
        await Promise.race([client.queryRows({...target,sqlContent:`SELECT 1 FROM ${quote(target.tableCode)} LIMIT 1`,signal:controller.signal}),
          new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(problem('PROBE_TIMEOUT','Table access probe timed out.'));},timeoutMs);})]);
        return {...target,accessible:true,probeStatus:'verified'};
      } catch(error) {
        // Unknown/transport failures must never remove a candidate from the ambiguity set.
        const denied = ['PERMISSION_DENIED','SQL_PERMISSION_DENIED','FORBIDDEN'].includes(error.code);
        return {...target,accessible:denied?false:null,probeStatus:denied?'denied':'unknown',probeError:{code:error.code||'PROBE_FAILED',message:error.message}};
      } finally { clearTimeout(timer); }
    },config.probeConcurrency ?? 2);
  }

  async function locate(client,args) {
    // Only a fresh enumeration can certify uniqueness. Probe-free calls may use cached metadata.
    const searchResult = await search(client,{...args,refresh: args.probe !== false || args.refresh,requireComplete:true});
    const matches = await probe(client,args,searchResult.matches);
    const selected = selectTable(matches,searchResult.coverage);
    return {...searchResult,matches,selected,status:selected?'resolved':matches.length || !searchResult.coverage.complete || searchResult.coverage.mayBePartial?'unresolved':'not_found',
      nextActions:selected ? [{action:'query',arguments:{envCode:selected.envCode,instanceId:selected.instanceId,dbCode:selected.dbCode,tableCode:selected.tableCode}}]
        : [{action:'inspect_table',arguments:{keyword:args.keyword,envCode:args.envCode},requires:['explicit instanceId and dbCode, or a narrower exact table name'],reason:'Confirm a unique complete target before querying.'}]};
  }

  async function inspect(client,args) {
    // Explicit instance+database+exact table bypasses broad scans and still verifies access.
    let resolved;
    if ((args.instanceId != null || args.instanceName) && args.dbCode && args.exact) {
      const {envCode,instances,coverage} = await scope(client,args);
      const matches = await probe(client,args,instances.map(row=>({envCode,instanceId:instanceId(row),instanceName:instanceName(row),dbCode:args.dbCode,tableCode:args.keyword})));
      resolved = {matches,total:matches.length,coverage,selected:selectTable(matches,coverage)};
    } else resolved = await locate(client,args);
    if (!resolved.selected) return {...resolved,fields:[],sampleRows:[]};
    const target = resolved.selected;
    const results = await Promise.allSettled([
      cache.listCachedFields(client,target.instanceId,target.dbCode,target.tableCode,{envCode:target.envCode,refresh:args.refresh}),
      args.sampleRows > 0 ? client.queryRows({...target,sqlContent:`SELECT * FROM ${quote(target.tableCode)} LIMIT ${args.sampleRows}`}) : Promise.resolve([]),
    ]);
    const errors = results.flatMap((result,i)=> result.status==='rejected' ? [{stage:i===0?'fields':'sample',code:result.reason?.code||'QUERY_FAILED',message:result.reason?.message}] : []);
    const fields = results[0].status==='fulfilled' ? results[0].value : [];
    if (!fields.length && !errors.some(e=>e.stage==='fields')) errors.push({stage:'fields',code:'EMPTY_FIELDS',message:'No column metadata returned; confirm table and metadata permission.'});
    return {...resolved,fields,sampleRows:results[1].status==='fulfilled'?results[1].value:[],errors,
      status:errors.length?'partial':'resolved', sampleCoverage:{requested:args.sampleRows||0,complete:null,scope:'sample'},
      nextActions:[{action:'query',arguments:{envCode:target.envCode,instanceId:target.instanceId,dbCode:target.dbCode,tableCode:target.tableCode}}]};
  }
  return {search,locate,inspect,scope};
}
