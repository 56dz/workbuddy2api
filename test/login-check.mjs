import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../src/store.mjs';
import {WorkBuddy} from '../src/upstream.mjs';

// Offline authorization protocol check: all provider responses are local fixtures.
// The wire flow follows dingminhua/dsh-connect-workbuddy src/oauth.ts.
const tmp=await mkdtemp(path.join(os.tmpdir(),'wb2api-login-')),requests=[];
let store,mode='pending',profileMode='account',tokenDomain='www.codebuddy.cn',absoluteExpiry=false;
const absoluteAccess=Math.floor(Date.now()/1000)+3600,absoluteRefresh=Date.now()+7200000;
const jwt=payload=>'fixture.'+Buffer.from(JSON.stringify(payload)).toString('base64url')+'.signature';
const accessToken=jwt({sub:'jwt-fallback',nickname:'Fixture JWT',uin:'90001'}),refreshToken=jwt({sub:'refresh-fixture'});
const reply=data=>new Response(JSON.stringify(data),{status:200,headers:{'Content-Type':'application/json'}});
const mockFetch=async(target,options={})=>{
  const url=new URL(target);requests.push({url:url.href,origin:url.origin,path:url.pathname,params:url.searchParams,method:options.method||'GET',headers:options.headers||{},body:options.body});
  if(url.origin!=='https://www.codebuddy.cn'&&url.origin!=='https://www.workbuddy.ai'&&url.origin!=='https://www.codebuddy.ai')throw Error('Unexpected provider origin');
  if(url.pathname==='/v2/plugin/auth/state'){
    const platform=url.origin==='https://www.codebuddy.cn'?'workbuddy':'workbuddy-ai';
    return reply({code:0,msg:'OK',data:{state:'fixture-state',authUrl:`${url.origin}/login?platform=${platform}&state=fixture-state`}});
  }
  if(url.pathname==='/v2/plugin/auth/token'){
    if(mode==='pending')return reply({code:11217,msg:'login ing...',data:{}});
    if(mode==='error')return reply({code:12345,msg:'temporary provider refusal',data:{}});
    if(mode==='empty')return reply({code:0,msg:'OK',data:{}});
    return reply({code:0,msg:'OK',data:{accessToken,refreshToken,...(absoluteExpiry?{expiresAt:absoluteAccess,refreshExpiresAt:absoluteRefresh}:{expiresIn:3600,refreshExpiresIn:7200}),domain:tokenDomain}});
  }
  if(url.pathname==='/v2/plugin/account'){
    if(profileMode==='account'){
      if(tokenDomain==='www.workbuddy.ai')return reply({code:0,data:{uid:'global-account',nickname:'Global Fixture',uin:'10002'}});
      return reply({code:0,data:{uid:'fixture-account',nickname:'Fixture Account',uin:'10001'}});
    }
    return reply({code:12151,msg:'not choose login account',data:{}});
  }
  if(url.pathname==='/v2/plugin/login/account'){
    if(profileMode==='legacy')return reply({code:0,data:{uid:'legacy-account',nickname:'Legacy Fixture',uin:'10003'}});
    return reply({code:12151,msg:'not choose login account',data:{}});
  }
  throw Error('Unexpected fixture route: '+url.pathname);
};
const issued=()=>requests.at(-1);
try{
  store=new Store(tmp);await store.init();
  const up=new WorkBuddy(store,mockFetch);
  const login=await up.startLogin('codebuddy.cn');
  assert.equal(login.base,'https://www.codebuddy.cn');assert.equal(login.state,'fixture-state');
  assert.equal(login.domain,'codebuddy.cn');assert.equal(login.url,'https://www.codebuddy.cn/login?platform=workbuddy&state=fixture-state');
  let req=issued();
  assert.equal(req.method,'POST');assert.equal(req.path,'/v2/plugin/auth/state');assert.equal(req.params.get('platform'),'workbuddy');assert.equal(req.body,'{}');
  assert.deepEqual(Object.keys(req.headers).sort(),['Accept','Content-Type']);
  assert.equal(req.headers['X-Domain'],undefined);assert.equal(req.headers['User-Agent'],undefined);

  assert.equal(await up.finishLogin(login),null,'pending authorization');
  req=issued();assert.equal(req.url,'https://www.codebuddy.cn/v2/plugin/auth/token?state=fixture-state');assert.equal(req.method,'GET');assert.deepEqual(req.headers,{Accept:'application/json'});
  mode='error';assert.equal(await up.finishLogin(login),null,'business errors while waiting do not end the browser poll');
  mode='empty';assert.equal(await up.finishLogin(login),null,'a successful envelope without a token is still pending');

  // The token domain is echoed by the provider; profile uses /account first.
  mode='success';const uid=await up.finishLogin(login);assert.equal(uid,'fixture-account');
  req=issued();assert.equal(req.url,'https://www.codebuddy.cn/v2/plugin/account');assert.equal(req.method,'GET');
  assert.deepEqual(req.headers,{Accept:'application/json',Authorization:'Bearer '+accessToken,'X-Domain':'www.codebuddy.cn'});
  assert.equal(requests.slice(-2).some(r=>r.path==='/v2/plugin/login/account'),false,'legacy route is only a fallback');
  const saved=store.snapshot.accounts.find(a=>a.uid==='fixture-account');assert.ok(saved);assert.equal(saved.nickname,'Fixture Account');assert.equal(saved.uin,'10001');assert.equal(saved.domain,'www.codebuddy.cn');assert.equal(saved.region,'cn');assert.equal(saved.enabled,true);assert.equal(saved.extra?.base,undefined);
  assert.ok(saved.expiresAt>Date.now()+3500000&&saved.expiresAt<=Date.now()+3700000);
  const credential=await store.credentials(uid);assert.equal(credential.accessToken,accessToken);assert.equal(credential.refreshToken,refreshToken);
  assert.ok(credential.refreshExpiresAt>Date.now()+7100000&&credential.refreshExpiresAt<=Date.now()+7300000);

  // A 12151 empty profile must fall back to the old endpoint, not become an account.
  const fallback=await up.startLogin('codebuddy.cn');profileMode='legacy';
  assert.equal(await up.finishLogin(fallback),'legacy-account');
  assert.deepEqual(requests.slice(-3).map(r=>r.path),['/v2/plugin/auth/token','/v2/plugin/account','/v2/plugin/login/account']);
  const legacy=store.snapshot.accounts.find(a=>a.uid==='legacy-account');assert.ok(legacy);assert.equal(legacy.nickname,'Legacy Fixture');assert.equal(legacy.uin,'10003');

  // Opaque profiles can still be identified by JWT claims, with no empty-id account.
  const claims=await up.startLogin('codebuddy.cn');profileMode='empty';
  assert.equal(await up.finishLogin(claims),'jwt-fallback');
  const jwtAccount=store.snapshot.accounts.find(a=>a.uid==='jwt-fallback');assert.ok(jwtAccount);assert.equal(jwtAccount.nickname,'Fixture JWT');assert.equal(jwtAccount.uin,'90001');
  assert.equal(store.snapshot.accounts.some(a=>!a.uid),false);

  // International sign-in uses its own host and absolute expiry timestamps.
  const before=requests.length;const globalLogin=await up.startLogin('workbuddy.ai');
  assert.equal(globalLogin.base,'https://www.workbuddy.ai');assert.equal(globalLogin.domain,'workbuddy.ai');assert.equal(globalLogin.url,'https://www.workbuddy.ai/login?platform=workbuddy-ai&state=fixture-state');
  assert.equal(requests.length,before+1);req=issued();assert.equal(req.params.get('platform'),'workbuddy-ai');assert.deepEqual(Object.keys(req.headers).sort(),['Accept','Content-Type']);
  profileMode='account';tokenDomain='www.workbuddy.ai';absoluteExpiry=true;
  assert.equal(await up.finishLogin(globalLogin),'global-account');req=issued();
  assert.equal(req.origin,'https://www.workbuddy.ai');assert.equal(req.headers['X-Domain'],'www.workbuddy.ai');
  const globalAccount=store.snapshot.accounts.find(a=>a.uid==='global-account');assert.ok(globalAccount);assert.equal(globalAccount.region,'global');assert.equal(globalAccount.expiresAt,absoluteAccess*1000);
  assert.equal((await store.credentials('global-account')).refreshExpiresAt,absoluteRefresh);
  const aiLogin=await up.startLogin('codebuddy.ai');assert.equal(aiLogin.base,'https://www.codebuddy.ai');assert.equal(issued().origin,'https://www.codebuddy.ai');
  console.log('PASS mock login: reference state/token flow, pending states, profile fallback, JWT identity, expiry and credential storage');
}finally{await Promise.all([store?.flush?.(),rm(tmp,{recursive:true,force:true})]);}
