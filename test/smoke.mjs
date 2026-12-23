// No real WorkBuddy credentials required: verify the real HTTP routing and state layer against a pinned fake upstream.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { Store } from '../src/store.mjs';
import { WorkBuddy } from '../src/upstream.mjs';
import { Hub } from '../src/gateway.mjs';
import { installTransport } from '../src/transport.mjs';
import { createAdmin, serveStatic } from '../src/admin.mjs';
import { createApi } from '../src/api.mjs';
import { makeKey } from '../src/auth.mjs';
const tmp=await mkdtemp(path.join(os.tmpdir(),'wb2api-smoke-'));
const closed=[];
try {
  const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
  const up=new http.createServer(async(req,res)=>{
    for await(const _ of req) {} // drain the request
    const url=new URL(req.url,'http://127.0.0.1');
    if(url.pathname==='/v3/config'){res.writeHead(200,{'Content-Type':'application/json'});return res.end(JSON.stringify({models:[{id:'smoke-lite'},{id:'smoke-pro'}]}));}
    if(url.pathname==='/v2/chat/completions'){res.writeHead(200,{'Content-Type':'text/event-stream'});return res.end('data: '+JSON.stringify({id:'mock-request',model:'smoke-lite',choices:[{index:0,delta:{role:'assistant',content:'mock reply'},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({id:'mock-request',model:'smoke-lite',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');}
    res.writeHead(404);res.end();
  });
  up.on('request',req=>{if(req.url==='/v2/chat/completions')console.log('mock upstream got chat request');});
  up.listen(0,'127.0.0.1');await once(up,'listening');closed.push(up);
  const upstream=`http://127.0.0.1:${up.address().port}`;
  const data=path.join(tmp,'data');const store=new Store(data);await store.init();
  const secret='initial-test-credential';process.env.WB2API_ADMIN_PASSWORD=secret;process.env.WB2API_BASE_PATH='/gateway';
  const account={uid:'smoke',accessToken:'test-access-not-real',refreshToken:'test-refresh-not-real',refreshExpiresAt:Date.now()+600000,domain:'codebuddy.cn',region:'cn',extra:{base:upstream},enabled:true};
  const credentials=store.credentials.bind(store);store.credentials=async uid=>uid==='smoke'?account:credentials(uid);
  const apiUp={proxy:()=>'',baseUrl:()=>upstream,catalog:async()=>({models:[{id:'smoke-lite'},{id:'smoke-pro'}],complete:true})};
  installTransport(WorkBuddy);
  const transport=new WorkBuddy(store);const hub=new Hub(store,Object.assign(transport,{catalog:apiUp.catalog}));const api=await createApi({hub});closed.push(api);
  const sync=hub.syncModels.bind(hub);hub.syncModels=async(uid,...args)=>uid==='smoke'?{models:['smoke-lite','smoke-pro'],available:(await sync(uid,...args))?.available}:sync(uid,...args);
  const admin=createAdmin({store,up:apiUp,hub,root,dataDir:data,basePath:'/gateway'});
  const httpd=http.createServer(async(req,res)=>{
    const u=new URL(req.url,'http://127.0.0.1');let sub='';
    if(u.pathname==='/gateway'&&!u.search){res.writeHead(308,{Location:'/gateway/'});return res.end();}
    if(u.pathname.startsWith('/gateway/'))sub=u.pathname.slice('/gateway'.length);else return serveStatic(req,res,path.join(root,'public'),'/missing');
    if(sub==='/healthz'){res.writeHead(200);return res.end('ok');}
    req.url=sub+u.search;
    if(await admin(req,res)===false){if(['/v1/models','/v1/chat/completions'].includes(sub))return api.emit('request',req,res);return serveStatic(req,res,path.join(root,'public'),sub);}
  });httpd.listen(0,'127.0.0.1');await once(httpd,'listening');closed.push(httpd);
  const origin=`http://127.0.0.1:${httpd.address().port}`;
  const lookup=(path='/gateway/v1/models')=>fetch(origin+path,{headers:{Authorization:'Bearer '+apiKey}});
  const raw=(route,ok=true)=>fetch(origin+route,{redirect:'manual'}).then(r=>{assert.equal(r.ok,ok,`GET ${route}: ${r.status}`);return r;});
  const r=await fetch(origin+'/gateway',{redirect:'manual'});assert.equal(r.status,308);assert.equal(r.headers.get('location'),'/gateway/');
  const page=await raw('/gateway/');const text=await page.text();
  assert.match(text,/\/gateway\/base\.js/);assert.match(text,/<script src="\/gateway\/app\.js" defer><\/script>/);assert.match(text,/<link rel="stylesheet" href="\/gateway\/style\.css">/);assert.ok(!text.includes('__BASE__'));
  const mount=await (await raw('/gateway/base.js')).text();
  const dom={document:{documentElement:{dataset:{}}}};
  vm.runInNewContext(mount,dom);
  assert.equal(dom.document.documentElement.dataset.basePath,'/gateway');
  const appSource=await (await raw('/gateway/app.js')).text();
  assert.match(appSource,/const basePath = document\.documentElement\.dataset\.basePath \|\| '';/);
  await raw('/gateway/style.css');
  assert.equal((await raw('/gateway/healthz')).status,200);await raw('/healthz',false);
  const login=r=>fetch(origin+'/gateway/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:r})});
  const wrong=await login(secret+'x');assert.equal(wrong.status,401);
  await assert.rejects(stat(path.join(data,'.admin')),{code:'ENOENT'});
  const signed=await login(secret);assert.equal(signed.status,200,await signed.text());const cookie=signed.headers.get('set-cookie').split(';')[0];assert.match(signed.headers.get('set-cookie'),/Path=\/gateway/);
  assert.ok(!('initial' in JSON.parse(await readFile(path.join(data,'state.json'),'utf8')).auth));
  const state=await (await fetch(origin+'/gateway/api/state',{headers:{Cookie:cookie}})).json();
  await store.mutate(s=>{s.accounts.push({uid:'smoke',domain:'codebuddy.cn',region:'cn',enabled:true,status:'idle'});s.selected='smoke';});
  const stateAfter=await (await fetch(origin+'/gateway/api/state',{headers:{Cookie:cookie}})).json();
  assert.equal(stateAfter.accounts[0].id,'smoke');assert.ok(!stateAfter.usage.byDay['2020-01-01']);
  const added=await fetch(origin+'/gateway/api/keys/create',{method:'POST',headers:{'Content-Type':'application/json',Cookie:cookie},body:JSON.stringify({name:'smoke-api'})});assert.equal(added.status,200);const apiKey=(await added.json()).key;
  const getModels=token=>fetch(origin+'/gateway/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({model:'smoke-lite',messages:[{role:'user',content:'Hello'}]})});
  assert.equal((await getModels('wb-invalid')).status,401);
  const beforeGrant=await lookup();assert.equal(beforeGrant.status,200);const emptyModels=await beforeGrant.json();assert.deepEqual(emptyModels.data,[]);
  const action=(name,body)=>fetch(origin+'/gateway/api/accounts/smoke/'+name,{method:'POST',headers:{'Content-Type':'application/json',Cookie:cookie},body:JSON.stringify({uid:'smoke',...body})});
  assert.equal((await action('refresh',{})).status,200);
  assert.equal((await action('models',{models:['smoke-lite','smoke-pro']})).status,200);
  const ordinary=await store.snapshot.keys.find(k=>k.token===apiKey);const before=store.snapshot.keys.indexOf(ordinary);await store.mutate(s=>{s.keys.splice(before,1);s.keys.push(ordinary);});
  const discovery=await lookup('/gateway/v1');assert.equal(discovery.status,404);assert.deepEqual((await (await lookup()).json()).data.map(m=>m.id),['smoke-lite','smoke-pro']);
  const reply=await getModels(apiKey);assert.equal(reply.status,200,await reply.clone().text());const body=await reply.text();assert.ok(body.includes('mock reply'),body.slice(0,120));assert.match(body,/"model":"smoke-lite"/);
  const audit=await readFile(path.join(data,'state.json'),'utf8');assert.ok(!audit.includes('test-access-not-real'));console.log('PASS: account models -> discovery -> authenticated chat against mocked upstream');
  process.env.WB2API_BASE_PATH='';process.env.WB2API_ADMIN_PASSWORD='';
  const env={...process.env,WB2API_PRINT_KEY:'0'};delete env.WB2API_BASE_PATH;delete env.WB2API_ADMIN_PASSWORD;
  const child=spawn(process.execPath,['src/main.mjs','--host','127.0.0.1','--port','0','--prefix','/wb2api','--data',data],{cwd:root,env,stdio:['ignore','pipe','pipe']});closed.push(child);child.stderr.on('data',d=>process.stderr.write('child '+d));
  const line=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Child did not listen')),5000);child.stdout.on('data',d=>{const match=String(d).match(/listening on (http:\/\/\S+)/);if(match&&!match[1].endsWith(':0')){clearTimeout(timer);resolve(match[1]);}});child.once('exit',k=>reject(new Error('Child exited early '+k)));});
  const childUrl=await line;
  const second=await fetch(childUrl+'/wb2api/healthz');assert.equal(second.status,200,await second.text());
  assert.equal((await raw('/wb2api/healthz',false)).status,404);
  for(const route of ['/wb2api/api/auth/state','/wb2api/api/state']) {const authPage=await fetch(childUrl+route);assert.equal(authPage.status,401,route+' '+authPage.status+' '+await authPage.text()+' '+childUrl+' '+child.pid);}
  assert.equal((await fetch(childUrl+'/wb2api/wb2api/api/state')).status,404);for(const file of ['','/','style.css','app.js','base.js']) {
    const page=await fetch(childUrl+'/wb2api/'+file);
    assert.equal(page.status,200,JSON.stringify(file)+' '+childUrl);
    assert.equal(page.headers.get('x-frame-options'),'DENY');
  }
  const shell=await (await fetch(childUrl+'/wb2api/')).text();
  assert.match(shell,/<script src="\/wb2api\/app\.js" defer><\/script>/);
  assert.match(shell,/<link rel="stylesheet" href="\/wb2api\/style\.css">/);
  assert.doesNotMatch(shell,/__BASE__/);
  assert.equal((await fetch(childUrl+'/wb2api/v1/chat/completions',{method:'POST',body:'{}'})).status,401);
  assert.equal((await fetch(childUrl+'/wb2api/data/state.json')).status,404);  console.log('PASS: subpath, admin bootstrap, secret handling, API key, local listener');
} finally {
  for(const server of closed.reverse()){
    if(server.stdout){const exited=once(server,'exit');server.close?.();server.kill?.();if(typeof server.exitCode!=='number')await exited;}
    else await new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.();});
  }
  await rm(tmp,{recursive:true,force:true});
}
