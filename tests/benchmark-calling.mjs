// Synthetic repeatable baseline; never contacts a hospital.
import {performance} from 'node:perf_hooks';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createAuthenticationManager} from '../scripts/matrix-session-cache.mjs';
import {createMetadataCache} from '../scripts/matrix-metadata-cache.mjs';
const wait=()=>new Promise(r=>setTimeout(r,2));
let network=0;const disk=new Map();
const auth=createAuthenticationManager({store:{get:async k=>disk.get(k),set:async(k,v)=>disk.set(k,v)},createClient:()=>({login:async()=>{network++;await wait();},getLoginUserInfo:async()=>{network++;await wait();return{success:true};},exportSession:()=>({baseUrl:'http://fixture',token:'test'}),importSession:()=>{}})});
const options={baseUrl:'http://fixture',username:'fixture',password:'fixture'};
await auth(options);network=0;
const referenceTimes=[];
for(let i=0;i<30;i++){const start=performance.now();await wait();referenceTimes.push(performance.now()-start);}
referenceTimes.sort((a,b)=>a-b);
const times=[];
for(let i=0;i<30;i++){const start=performance.now();await auth(options);times.push(performance.now()-start);}
assert.equal(network,0);times.sort((a,b)=>a-b);
const directory=await mkdtemp(path.join(tmpdir(),'matrix-benchmark-'));
try{
 const cache=createMetadataCache({filePath:path.join(directory,'cache.json'),flushDelayMs:20});
 let loads=0;const client={baseUrl:'http://fixture',cacheIdentity:'fixture',listTables:async()=>{loads++;return['orders'];}};
 await Promise.all(Array.from({length:100},(_,i)=>cache.listCachedTables(client,1,'db'+i)));
 await cache.flushMetadataCache();
 const statistics=cache.getMetrics();
 assert.equal(statistics.writes,1);
 console.log(JSON.stringify({fixture:true,authentication:{warmCalls:30,reference:{validationRequests:30,p50Ms:referenceTimes[14],p95Ms:referenceTimes[28]},current:{validationRequests:network,p50Ms:times[14],p95Ms:times[28]}},metadata:{loadedDatabases:loads,referenceWritesPerEntry:loads,currentWrites:statistics.writes}},null,2));
}finally{await rm(directory,{recursive:true,force:true});}
