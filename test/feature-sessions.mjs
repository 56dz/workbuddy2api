import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),tmp=await fs.mkdtemp(path.join(os.tmpdir(),'wb2api-session-'));
let child,upstream;
const password='fixture-only-password';let stderr='';const sleep=ms=>new Promise(r=>setTimeout(r,ms));
try{
  upstream=http.createServer(async(req,res)=>{
    for await(const _ of req){}
    const {pathname}=new URL(req.url,'http://127.0.0.1');res.setHeader('Content-Type','application/json');
    if(pathname==='/v2/videos/generations'){res.end(JSON.stringify({code:0,data:{id:'test-video',status:'processing'}}));return;}
    if(pathname==='/v2/videos/tasks'){res.end(JSON.stringify({code:0,data:{status:'completed',data:[{url:'https://example.com/test.mp4'}]}}));return;}
    if(pathname==='/v2/credits'){res.end(JSON.stringify({code:0,data:{remaining:120}}));return;}
    res.statusCode=404;res.end(JSON.stringify({code:-1,error:'unknown fixture route '+pathname}));
  });
  await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
  child=spawn(process.execPath,['src/main.mjs','--host','127.0.0.1','--port','0','--prefix','/wb2api','--data',tmp],{cwd:root,env:{...process.env,WB2API_ADMIN_PASSWORD:password,WB2API_PRINT_KEY:'0',WB2API_PORT_FILE:path.join(tmp,'runtime-port.txt')},stdio:['ignore','pipe','pipe']});
  let ready='';child.stdout.on('data',p=>{if(/listening on http:\/\/127\.0\.0\.1:\d+\/wb2api/.test(String(p)))ready+=p;});child.stderr.on('data',p=>stderr+=p);
  let port;for(let i=0;i<50;i++){port=(await fs.readFile(path.join(tmp,'runtime-port.txt'),'utf8').catch(()=> '')).trim();if(port||child.exitCode!==null)break;await sleep(100);}
  assert.ok(port,'runtime port was not written: exit='+child.exitCode+' '+stderr);
  const base='http://127.0.0.1:'+port+'/wb2api';
  assert.equal((await fetch(base+'/healthz',{signal:AbortSignal.timeout(5000)})).status,200,stderr);
  const call=async(url,body,cookie,headers={})=>{const response=await fetch(base+url,{method:'POST',signal:AbortSignal.timeout(5000),headers:{'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{}),...headers},body:JSON.stringify(body)});const raw=await response.text();let data;try{data=JSON.parse(raw);}catch{}return {status:response.status,headers:response.headers,raw,data};};
  assert.equal((await fetch(base+'/healthz',{signal:AbortSignal.timeout(5000)})).status,200,stderr);
  const login=await call('/api/auth/login',{password});assert.equal(login.status,200,login.raw+' '+stderr);const cookie=login.headers.get('set-cookie')?.split(';')[0];assert.ok(cookie);
  let state;try{state=await (await fetch(base+'/api/state',{headers:{Cookie:cookie},signal:AbortSignal.timeout(5000)})).json();}catch(e){throw Error(e+' '+stderr);}
  assert.ok(state.featureSlot);assert.equal(state.featureGrants?.hasOwnProperty(state.featureSlot),false);
  // Mint on an explicit test slot; it is scoped to this ephemeral fixture credential and listener.
  const testSlot='fixture-session';const unauthToken=await call('/api/feature/token/'+testSlot,{});assert.equal(unauthToken.status,401,unauthToken.raw);const forgedToken=await call('/api/feature/token/'+testSlot,{},null,{'X-WB-Local':'feature'});assert.equal(forgedToken.status,401,forgedToken.raw);const granted=await call('/api/feature/token/'+testSlot,{},cookie);const grant=granted.data;assert.equal(granted.status,200,granted.raw);assert.equal(grant.slot,testSlot);assert.ok(grant.capability);
  const feature=async (route,body,{token=grant.capability,slot=grant.slot,headers={}}={})=>call('/api/feature/'+slot+'?'+new URLSearchParams({slot,grant:token,head:'/wb2api'+route}),body,null,{'X-WB-Local':'feature',...headers});
  const platform=await feature('/v1/plugins/diagnostics',{action:'platform',arguments:{}},{headers:{Cookie:cookie}});
  assert.equal(platform.status,200,'http='+platform.status+' body='+platform.raw.slice(0,600)+' stderr='+stderr);
  assert.match(platform.headers.get('content-type'),/application\/x-ndjson/);
  const meta=JSON.parse(Buffer.from(platform.headers.get('x-wb-local-result'),'base64url').toString('utf8'));assert.equal(meta.done,true);const result=platform.raw.trimEnd().split('\n');assert.equal(result.length,3);assert.equal(result[0],Buffer.from(JSON.stringify(meta)).toString('base64'));assert.equal(result[2],meta.hash);
  const answer=JSON.parse(Buffer.from(result[1],'base64').toString('utf8'));assert.equal(answer.ok,true);assert.equal(answer.platform,process.platform);assert.equal(result[2],createHash('sha256').update(JSON.stringify(answer)).digest('hex'));
  assert.equal((await feature('/v1/models',{action:'platform'})).status,403);
  assert.equal((await feature('/v1/images/generations',{action:'platform'},{token:'wrong-grant'})).status,403);
  assert.equal((await call('/v1/plugins/diagnostics',{action:'platform',arguments:{}})).status,404);
  await fetch(base+'/api/auth/logout',{method:'POST',headers:{'Content-Type':'application/json',Cookie:cookie},body:'{}'});
  const fresh=await call('/api/auth/login',{password});assert.equal(fresh.status,200,fresh.raw);const freshCookie=fresh.headers.get('set-cookie')?.split(';')[0];assert.ok(freshCookie);
  const live=await call('/api/feature/token/expired-session',{},freshCookie);const expired=live.data;assert.equal(live.status,200,live.raw);assert.equal(expired.slot,'expired-session');const remaining=expired.expiresAt-Date.now();assert.ok(Number.isFinite(expired.expiresAt)&&remaining>0&&remaining<=125000,'remaining='+remaining+' expiry='+expired.expiresAt+' now='+Date.now());
  const targetUrl='/v1/plugins/diagnostics';const responseUrl=await call('/api/feature/'+expired.slot+'?'+new URLSearchParams({slot:expired.slot,grant:expired.capability,head:'/wb2api'+targetUrl}),{action:'platform',arguments:{}},freshCookie,{'X-WB-Local':'feature'});
  assert.equal(responseUrl.status,200,responseUrl.raw.slice(0,500));const rawLines=responseUrl.raw.trimEnd().split('\n');assert.equal(rawLines.length,3);assert.equal(rawLines[2],createHash('sha256').update(Buffer.from(rawLines[1],'base64')).digest('hex'));
  const replay=await fetch(base+'/api/feature/'+grant.slot+'?'+new URLSearchParams({slot:grant.slot,grant:grant.capability,head:'/wb2api/v1/plugins/diagnostics'}),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'diagnostics',arguments:{action:'platform'}}),signal:AbortSignal.timeout(3000)});assert.equal(replay.status,403);await replay.text();
  // Verify the UI fallback with one genuine diagnostics response. Its returned grant can
  // issue another session but never performs a paid operation or accepts arbitrary output.
  const proof=await call('/api/feature/token/verify',{header:platform.headers.get('x-wb-local-result'),body:result[1]},freshCookie);
  assert.equal(proof.status,200,proof.raw);assert.equal(proof.data.enabled,true);assert.ok(proof.data.capability&&proof.data.slot);
  const badProof=await call('/api/feature/token/verify',{header:platform.headers.get('x-wb-local-result'),body:result[1].replace(/^./,c=>c==='A'?'B':'A')},freshCookie);assert.equal(badProof.status,400,badProof.raw);
  const proofless=await feature('/v1/plugins/diagnostics',{action:'platform',arguments:{}},{token:proof.data.capability,slot:proof.data.slot,headers:{Cookie:freshCookie}});assert.equal(proofless.status,400,proofless.raw);
  // Check persisted state after each action, and that a missing diagnostic scope
  // cannot turn a verified grant into a general or billable feature permission.
  const makeKey=await call('/api/keys/create',{name:'feature fixture'},freshCookie);assert.equal(makeKey.status,200,makeKey.raw);
  const catalog=await fetch(base+'/v1/media/models',{headers:{Authorization:'Bearer '+makeKey.data.key},signal:AbortSignal.timeout(3000)});assert.equal(catalog.status,403);await catalog.text();
  const settings=await call('/api/settings',{confirmMedia:true,confirmSearchAgent:true,permissions:{media:true,searchAgent:true}},freshCookie);assert.equal(settings.status,200,settings.raw);
  const freshState=await (await fetch(base+'/api/state',{headers:{Cookie:freshCookie},signal:AbortSignal.timeout(3000)})).json();assert.equal(freshState.permissions.media,true);assert.equal(freshState.permissions.searchAgent,true);
  const unknown=await fetch(base+'/api/feature/missing?slot=missing&grant=no-such-grant&head=%2Fwb2api%2Fv1%2Fplugins%2Fdiagnostics',{method:'POST',headers:{'X-WB-Local':'feature','Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(3000)});assert.equal(unknown.status,403);await unknown.text();
  const scope=await call('/api/feature/token/verify',{header:platform.headers.get('x-wb-local-result'),body:result[1]},freshCookie);assert.equal(scope.status,200,scope.raw);
  assert.equal((await feature('/v1/plugins/diagnostics',{action:'platform',arguments:{}},{token:scope.data.capability,slot:scope.data.slot,headers:{Cookie:freshCookie}})).status,400);
  assert.equal((await call('/api/feature/token/verify',{header:proof.data.capability,body:result[1]},freshCookie)).status,400);
  assert.equal((await call('/api/feature/token/verify',{header:platform.headers.get('x-wb-local-result'),body:result[1]})).status,401);
  // Distinct slots also verify that a consumed capability cannot be replayed under another slot.
  for(const slot of [grant.slot,'unrelated-slot']) {
    const response=await fetch(base+'/api/feature/'+slot+'?'+new URLSearchParams({slot,grant:grant.capability,head:'/wb2api/v1/images/generations'}),{method:'POST',signal:AbortSignal.timeout(3000)});
    assert.equal(response.status,403);await response.text();
  }
  console.log('PASS: authenticated feature grants, authenticated diagnostics, single-use session rejection');
}finally{
  
  if(child&&child.exitCode===null){const stopped=new Promise(r=>child.once('exit',r));child.kill('SIGTERM');await stopped;}
  if(upstream)await new Promise(r=>upstream.close(r));
  await fs.rm(tmp,{recursive:true,force:true,maxRetries:10,retryDelay:150});
}
