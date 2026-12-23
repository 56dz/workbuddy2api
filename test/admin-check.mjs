import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { createAdmin, serveStatic } from '../src/admin.mjs';

// Isolated asset regression using a mount-aware static server; the API fixture only handles /api routes.

const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb2api-admin-'));
const previous = process.env.WB2API_ADMIN_PASSWORD;
let server;
try {
  process.env.WB2API_ADMIN_PASSWORD = 'admin-test-only-credential';
  const data = path.join(tmp, 'data');
  const store = new Store(data);
  await store.init();
  await store.mutate(s => { s.accounts.push({uid:'mock-a',alias:'Alpha',region:'cn',enabled:true,status:'idle'}); s.selected='mock-a'; });
  const refreshes = [], mediaInputs = [];
  const calls = { claimed: 0, checkin: 0, credits: 0, benefits: 0, ensure: 0 };
  const account = {uid:'mock-a',refreshToken:'test-refresh-not-real',domain:'codebuddy.cn',region:'cn',enabled:true,accessToken:'fixture-access'};
  await store.saveAccount(account);
  const up = {
    checkin: async () => ({checked:true,message:'签到成功',result:'claimed'}),
    credits: async () => { calls.credits++; return {total:42,packages:[],updatedAt:Date.now()}; },
    benefits: async () => { calls.benefits++; return {benefits:[{kind:'gift',active:true,claimed:false,credit:8},{kind:'compensation',active:false,claimed:false}]}; },
    claimBenefit: async (a, kind) => { calls.claimed++; return {result:'claimed',kind}; },
  };
  const hub = {
    selectAccount: async uid => { assert.equal(uid,'mock-a'); },
    syncModels: async uid => { refreshes.push(uid); return {models:[{id:'one'},{id:'two'}],complete:true}; },
    ensure: async () => { calls.ensure++; return {account:'mock-a'}; },
  };
  const features = {
    search: async (query, options) => ({content:'test',sources:[],query,options}),
    mediaCatalog: async () => [],
    diagnose: async (profile, action) => ({profile,action,ok:true}),
  };
  const admin = createAdmin({store,up,hub,features,root:path.resolve('public'),dataDir:data});
  server = http.createServer((req,res) => admin(req,res));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = async (route,body,headers={}) => {
    const res = await fetch(origin + route,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
    const text = await res.text();
    assert.match(res.headers.get('content-type') || '', /^application\/json/, `${route} ${text}`);
    return {status:res.status,data:JSON.parse(text),headers:res.headers};
  };
  assert.equal((await request('/api/auth/state',{})).status,401);
  assert.equal((await request('/api/auth/state',{},{'X-WB-Local':'feature'})).status,401);
  const login = await request('/api/auth/login',{password:process.env.WB2API_ADMIN_PASSWORD});
  assert.equal(login.status,200,JSON.stringify(login.data));
  const cookie = login.headers.get('set-cookie').split(';')[0];
  await store.mutate(s => { s.models['mock-a'] = {available:[{id:'one'},{id:'two'}],selected:['one']}; });
  let selectedModels;
  const act = async route => { const r = await request('/api/accounts/mock-a/' + route,{uid:'mock-a',...(route==='models'?{models:['two','unavailable']}:route==='pool'?{enabled:false}:route==='alias'?{alias:'测试账号'}:route==='enable'?{enabled:false}:{}),...(!route.includes('benefits')?{}:{kind:'gift'})},{Cookie:cookie}); assert.equal(r.status,200,`${route}: ${JSON.stringify(r.data)}`); selectedModels=store.snapshot.models['mock-a']?.selected; return r.data; };
  assert.equal((await request('/api/settings',{pool:{proxy:'ftp://bad.example'}},{Cookie:cookie})).status,400);
  assert.equal((await request('/api/settings',{permissions:{media:true}},{Cookie:cookie})).status,409);
  assert.deepEqual((await act('credits')).total,42);
  assert.equal((await act('credits')).packages.length,0);
  assert.equal((await act('benefits')).benefits[0].credit,8);
  assert.equal((await act('benefits/claim')).result,'claimed');
  assert.equal((await act('checkin')).checked,true);
  assert.deepEqual((await act('refresh')).models.map(x=>x.id),['one','two']);
  assert.deepEqual(refreshes,['mock-a']);
  await act('models');
  assert.deepEqual(selectedModels,['two']);
  assert.equal((await act('pool')).ok,true);
  assert.deepEqual((await act('pool')).ok,true);
  const metadata = async action => assert.equal((await act(action)).ok,true,action);
  for (const action of ['select','alias','enable','logout','disable']) await metadata(action);
  await metadata('delete');
  assert.equal(store.snapshot.accounts.length,0);
  // Lifecycle routes: disabled accounts remain manageable/reactivatable.
  await store.mutate(s=>{s.accounts.push({uid:'mock-a',alias:'Alpha',region:'cn',enabled:true,status:'idle'});});
  await metadata('disable');
  await metadata('enable');
  await metadata('delete');
  assert.equal(calls.ensure,0,'known account actions must not accidentally fall through to model discovery');
  assert.equal(calls.claimed,1);
  assert.equal(calls.credits,2);
  assert.equal(calls.benefits,1);
  const saved = await readFile(path.join(data,'state.json'),'utf8');
  assert.ok(!saved.includes('test-refresh-not-real'));
  assert.ok(!saved.includes(process.env.WB2API_ADMIN_PASSWORD));
  const cooked = await fetch(origin + '/api/accounts/mock-a/benefits/claim',{method:'POST',headers:{'Content-Type':'text/plain'},body:'{}'});
  assert.equal(cooked.status,415);
  assert.equal((await request('/api/accounts/missing/credits',{},{Cookie:cookie})).status,404);
  await assert.rejects(stat(path.join(data,'.admin')),{code:'ENOENT'});
  // Exercise the real shell, not only an API fixture: both base and direct serving must resolve the script.
  const assets = http.createServer((req,res) => { req.mountPath=req.url.startsWith('/wb2api/')?'/wb2api':''; serveStatic(req,res,path.resolve('public'),req.url); });
  assets.listen(0,'127.0.0.1');
  await once(assets,'listening');
  try {
    const shellOrigin = 'http://127.0.0.1:' + assets.address().port;
    for (const [mount,prefix] of [['',''],['/wb2api','/wb2api']]) {
      const response = await fetch(shellOrigin + mount + '/');
      assert.equal(response.status,200);
      const html = await response.text();
      const script = html.match(/<script src="([^"]*app\.js)"/);
      assert.ok(script, 'app script tag must exist');
      const js = await fetch(new URL(script[1], response.url));
      assert.equal(js.status,200,`${mount}: ${script[1]}`);
      assert.match(js.headers.get('content-type'),/javascript/);
      await js.arrayBuffer();
      const base = await fetch(shellOrigin + mount + '/base.js');
      assert.equal(await base.text(),`document.documentElement.dataset.basePath=${JSON.stringify(prefix)};`);
      if(mount) assert.ok(html.includes('href="/wb2api/style.css"'));
    }
  } finally {
    await new Promise(resolve => { assets.close(resolve); assets.closeAllConnections?.(); });
  }
  console.log('PASS admin/account actions, settings validation, cookie protection, and no credential leaks');
} finally {
  if (previous === undefined) delete process.env.WB2API_ADMIN_PASSWORD;
  else process.env.WB2API_ADMIN_PASSWORD = previous;
  if (server) await new Promise(resolve => {server.close(resolve); server.closeAllConnections?.();});
  await rm(tmp,{recursive:true,force:true});
}
