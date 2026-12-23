import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../src/store.mjs';
import {WorkBuddy} from '../src/upstream.mjs';
import {Hub} from '../src/gateway.mjs';
import {installTransport} from '../src/transport.mjs';

// Exercise the real billing and scheduling code against a loopback-only provider.
// Temporary credentials are fixtures, not an account. No external traffic is permitted.
const tmp=await mkdtemp(path.join(os.tmpdir(),'wb2api-checkin-')),calls=[];
let store,status=502;
const server=http.createServer(async(req,res)=>{
  for await(const _chunk of req){}
  calls.push({path:req.url,method:req.method,access:req.headers.authorization});
  res.writeHead(status,{'Content-Type':'application/json'});
  res.end(JSON.stringify(status===200?{code:0,msg:'success',data:{active:true,today_checked_in:true,today_credit:1,streak_days:3}}:{code:-1,message:'temporary mock refusal'}));
});
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
try{
  const day=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(new Date());
  const account=uid=>({uid,region:'cn',enabled:true,status:'idle',selected:uid==='probe-a',domain:'codebuddy.cn'});
  store=new Store(tmp);await store.init();installTransport(WorkBuddy);
  const up=new WorkBuddy(store,(target,options)=>fetch(target,options));
  // Redirect only known billing operations from this fixture to the loopback server.
  up.raw=async(a,url,options={})=>{
    const route=new URL(url).pathname;
    if(a.uid!=='probe-a'||options.kind==='refresh'||!['/v2/billing/meter/checkin-activity-status','/v2/billing/meter/daily-checkin'].includes(route))throw Error('Unexpected fixture provider request: '+url);
    const target=new URL(url);target.protocol='http:';target.host='127.0.0.1';target.port=server.address().port;
    return up.fetch(target,{method:options.method,headers:{...up.common(a,options.kind??'billing'),...options.headers},signal:options.signal,body:options.body&&JSON.stringify(options.body)});
  };
  for(const uid of ['probe-a','probe-b'])await store.saveAccount({uid,accessToken:'fixture-access',refreshToken:'fixture-refresh',expiresAt:Date.now()+600000});
  await store.mutate(s=>{s.accounts=[account('probe-a'),account('probe-b')];s.selected='probe-a';s.permissions={media:false,searchAgent:false};s.poolAccounts={'probe-a':{checkin:true,retryMinutes:30},'probe-b':{checkin:false}};s.checkin={enabled:true,hour:0,minute:0,retryMinutes:30};s.pool.allowRetry=false;s.auto={day,lastAttemptAt:1,scheduleKey:'manual-fixture'};});
  const hub=new Hub(store,up);
  await assert.rejects(()=>hub.checkin('probe-a',true),e=>e.status===503);
  assert.equal(calls.length,1);
  assert.equal(store.snapshot.accounts[0].checkin.result,'failed');
  const failedRow=store.snapshot.checkinHistory.at(-1);
  assert.equal(failedRow.lastResult,'failed');assert.ok(failedRow.nextAt>Date.now()+20*60000);
  // A scheduled pass while backoff is pending must make no provider call.
  await hub.tick(day);assert.equal(calls.length,1);
  await store.mutate(s=>{for(const row of s.checkinHistory)if(row.uid==='probe-a')row.nextAt=Date.now()-1;});
  const beforeRetry=Date.now();
  await hub.tick(day);
  assert.equal(calls.length,2,'expired retry window calls provider once');
  const retryRow=store.snapshot.checkinHistory.at(-1);
  assert.ok(retryRow.nextAt>beforeRetry+29*60000&&retryRow.nextAt<beforeRetry+31*60000,'failed retry receives finite backoff');
  assert.equal(store.snapshot.auto.failures,1);
  await hub.tick(day);assert.equal(calls.length,2,'pending backoff prevents another attempt');
  status=200;
  await store.mutate(s=>{s.auto={day:day+' (previous)',done:[],failures:0,lastAttemptAt:0};s.checkinHistory[0].nextAt=0;});
  await hub.tick(day);
  assert.equal(store.snapshot.accounts[0].checkin.result,'already');assert.deepEqual(store.snapshot.auto.done,['probe-a']);assert.equal(store.snapshot.auto.failures,0);
  assert.ok(calls.some(c=>c.path==='/v2/billing/meter/checkin-activity-status'&&c.access==='Bearer fixture-access'),JSON.stringify(calls));
  assert.ok(!calls.some(c=>c.path.includes('daily-checkin')),'already checked-in account must not claim again');
  assert.equal(store.snapshot.accounts[1].checkin,undefined);
  const count=calls.length;
  await hub.tick(day);assert.equal(calls.length,count,'completed daily claim must not be repeated');
} finally {
  await Promise.all([new Promise(resolve=>server.close(resolve)),store?.flush?.(),rm(tmp,{recursive:true,force:true})]);
}
console.log('PASS mock billing check-in, scheduling, backoff and no duplicate claim');
