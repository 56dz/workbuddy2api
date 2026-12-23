import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSync, readFileSync, existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { Store, HttpError, localDay } from './store.mjs';
import { WorkBuddy } from './upstream.mjs';
import { Hub } from './gateway.mjs';
import { installTransport, makeApiServer } from './transport.mjs';
import { createAdmin, serveStatic } from './admin.mjs';
import { createFeatures, bodyJson } from './features.mjs';
import { validKey } from './auth.mjs';
import { cleanError } from './upstream.mjs';
const __dirname=path.dirname(fileURLToPath(import.meta.url));
const ROOT=path.resolve(__dirname,'..');
// Only process-level env; credentials supplied by a secret manager do not enter state.json.
const env=process.env;
const parseArgs=()=>{const out={};const args=process.argv.slice(2);for(let i=0;i<args.length;i++){const a=args[i];if(a==='--port'||a==='--host'||a==='--data'||a==='--prefix')out[a.slice(2)]=args[++i];}return out;};
const args=parseArgs();
const PREFIX=String(args.prefix||env.WB2API_BASE_PATH||'').replace(/\/+$/,'');if(PREFIX&&!/^(\/[a-zA-Z0-9._-]+)+$/.test(PREFIX))throw new Error('WB2API_BASE_PATH must be a simple absolute URL prefix');
const PORT=Number(env.WB2API_PORT_FILE?0:args.port||env.WB2API_PORT||env.PORT||8787);
const HOST=args.host||env.WB2API_HOST||'127.0.0.1';
const DATA=path.resolve(args.data||env.WB2API_DATA||path.join(ROOT,'data'));
const BIND_YAML=path.join(ROOT,'config','bindings.json');
let bindings=[];try{bindings=JSON.parse(readFileSync(BIND_YAML,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
installTransport(WorkBuddy);
const store=new Store(DATA);await store.init();
for(const a of store.snapshot.accounts){for(const b of bindings){if((b.uid===a.uid||b.uin===a.uin||b.alias===a.alias)&&b.poolDisabled!==undefined)a.poolDisabled=!!b.poolDisabled;}}
// Ensure a local administration key is created, but never echo it to logs.
if(!store.snapshot.keys.some(k=>k.enabled!==false)){const {makeKey}=await import('./auth.mjs');const k=makeKey('Administration generated');await store.mutate(s=>s.keys.push(k));if(env.WB2API_PRINT_KEY!=='0'){const file=path.join(DATA,'first-key.txt');writeFileSync(file,k.token,{mode:0o600});if(process.platform!=='win32'){try{const fsp=await import('node:fs/promises');await fsp.chmod(file,0o600);}catch{}}}console.log('Generated an API key in '+path.join(DATA,'first-key.txt'));}
Object.assign(store.snapshot,'modelNames',{});
const up=new WorkBuddy(store);
const hub=new Hub(store,up);
const PLUGIN=env.WB2API_PLUGIN_MODULE;
if(PLUGIN)await import(PLUGIN);
const registry=PLUGIN?globalThis[Symbol.for('wb2api.plugin.runtime')]:null;
const features=createFeatures({store,up,hub,registry});
const admin=createAdmin({store,up,hub,root:ROOT,dataDir:DATA,basePath:PREFIX,features});
const api=await makeApiServer({hub,log:console});
const subroute=(p,prefix)=>prefix&&p.startsWith(prefix)?(p.slice(prefix.length)||'/'):p;
const server=http.createServer((req,res)=>{
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.once('close',()=>{if(typeof deadline!=='undefined'&&deadline)clearTimeout(deadline);});
  let url;try{url=new URL(req.url,'http://localhost');}catch{res.writeHead(400);return res.end();}
  const pathname=url.pathname;
  if(PREFIX&&!url.search&&pathname+'/'===PREFIX+'/'){res.writeHead(308,{Location:PREFIX+'/'});return res.end();}
  const mounted=!PREFIX||pathname===PREFIX||pathname.startsWith(PREFIX+'/');const route=pathname.replace(/^\/wb2api(?=\/|$)/,'')||'/';const canonical=subroute(route,PREFIX);if(mounted&&canonical==='/healthz'){res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});return res.end(JSON.stringify({ok:true,service:'wb2api',version:'2.0'}));}
  req.mountPath=PREFIX;req.wbPathname=pathname;
  if(!mounted){return serveStatic(req,res,path.join(ROOT,'public'),'/.not-mounted');}
  if(canonical.startsWith('/api/feature/')){if(route.startsWith('/v1'))url.pathname=route;return featuresRoute(req,res,canonical,url,route);}
  req.wbPathname=pathname;
  const dispatch=()=>{const sub=canonical;req.url=sub+(url.search||'');
    if(['/v1','/messages','/responses'].includes(sub)||/^\/(?:v1\/)?(?:chat\/completions|messages|responses|models)(?:\/|$)/.test(sub))return api.emit('request',req,res);
    if(['/plugins/diagnostics','/plugins/search','/v1/web/search','/v1/media/models','/v1/media/benefits','/v1/media/benefits/claim','/v1/images/generations','/v1/images/edits','/v1/videos/generations','/v1/videos/tasks'].includes(sub))return featuresRoute(req,res,sub,url);
    const staticRoute=pathname===PREFIX?'/':pathname.replace(/^\/wb2api(?=\/|$)/,'')||'/';
    return serveStatic(req,res,path.join(ROOT,'public'),staticRoute);
  };
  if(canonical.startsWith('/api/')){if(!mounted)return serveStatic(req,res,path.join(ROOT,'public'),'/.not-mounted');req.url=canonical+(url.search||'');return admin(req,res).then(handled=>{if(handled===false){req.url=canonical+(url.search||'');return dispatch();}}).catch(err=>{if(!res.headersSent){res.writeHead(500,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'请求处理失败'}}));}else res.end();});}
  return dispatch();
});
async function featuresRoute(req,res,sub,url,rawRoute=sub){
  if(sub.startsWith('/api/feature/')&&!sub.startsWith('/api/feature/token/'))return localFeature(req,res,url,sub,rawRoute);
  if(sub.startsWith('/api/feature/token/')){
    if(!subroute(url.pathname,PREFIX).startsWith('/api/'))return;
    const original=req.url;req.url=sub+(url.search||'');
    try{await admin(req,res);}finally{req.url=original;}
    return;
  }
  let deadline;
  try{
    if(!store.snapshot.keys.some(k=>k.enabled!==false))throw new HttpError(401,'请先创建并启用 API 密钥');if(!validKey(req,store))throw new HttpError(401,'需要有效的 API 密钥');
    if(sub==='/plugins/diagnostics'){if(req.method!=='POST')throw new HttpError(405,'仅支持 POST');const b=await bodyJson(req);const profile=['full','info','warn','error'].includes(b.profile)?b.profile:'full';return sendJson(res,200,await features.diagnose(profile,b.action,b.arguments||{}));}
    if(sub==='/plugins/search'||sub==='/v1/web/search'){if(req.method!=='POST')throw new HttpError(405,'仅支持 POST');const b=await bodyJson(req);if(typeof b.query!=='string'||!b.query.trim()||b.query.length>5000)throw new HttpError(400,'搜索词为空或过长');const result=await features.search(b.query,{signal:AbortSignal.timeout(240000),maxResults:b.max_results});return send(res,200,{ok:true,...result});}
    if(sub==='/v1/media/models'){if(req.method!=='GET')throw new HttpError(405,'仅支持 GET');return sendJson(res,200,{models:await features.mediaCatalog(AbortSignal.timeout(60000))});}
    if(sub==='/v1/media/benefits'){if(req.method!=='GET')throw new HttpError(405,'仅支持 GET');const cred=await selectedCredential(store,features);return sendJson(res,200,await up.benefits(cred,AbortSignal.timeout(45000)));}
    if(sub==='/v1/media/benefits/claim'){if(req.method!=='POST')throw new HttpError(405,'仅支持 POST');if(store.snapshot.permissions.media!==true)throw new HttpError(403,'请先授权媒体功能');const cred=await selectedCredential(store,features);return sendJson(res,200,await up.claimBenefit(cred,(await bodyJson(req)).kind,AbortSignal.timeout(60000)));}
    if(sub==='/v1/images/generations'||sub==='/v1/images/edits'){if(req.method!=='POST')throw new HttpError(405,'仅支持 POST');return sendJson(res,200,await features.image(await bodyJson(req,26*1024*1024),AbortSignal.timeout(240000)));}
    if(sub==='/v1/videos/generations'){if(req.method!=='POST')throw new HttpError(405,'仅支持 POST');const b=await bodyJson(req,36*1024*1024);return sendJson(res,200,await features.video({...b,wait:false,poll:false},AbortSignal.timeout(240000)));}
    if(sub==='/v1/videos/tasks'){if(req.method!=='POST')throw new HttpError(405,'仅支持 POST');const b=await bodyJson(req);if(typeof b.task_id!=='string'||!b.task_id.trim()||b.task_id.length>200)throw new HttpError(400,'缺少有效的视频任务编号');const result=await features.video({task_id:b.task_id.trim()},AbortSignal.timeout(45000),true);return send(res,200,{id:b.task_id.trim(),...result});}
    throw new HttpError(404,'功能不存在');
  }catch(e){clearTimeout(deadline);console.warn('Feature request failed:',e.message||e);const mapped=features.sourceError?features.sourceError(e):e;return send(res,mapped instanceof HttpError?mapped.status:502,{error:{type:mapped.code||'upstream_error',message:cleanError(mapped.message).message}});}
}
async function selectedCredential(store,features){const s=store.snapshot,a=s.accounts.find(a=>a.uid===s.selected&&a.enabled!==false&&!a.poolDisabled);if(!a)throw new HttpError(503,'请选择可用账号');const cred=await store.credentials(a.uid);if(!cred?.refreshToken)throw new HttpError(401,'请重新登录');return cred;}
function sendJson(res,status,value){const body=JSON.stringify(value);if(!res.headersSent)res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});if(!res.writableEnded)res.end(body);}
async function localFeature(req,res,reqUrl,rawSub,rawRoute=rawSub){const sub=rawSub;const url=reqUrl;
  let deadline=setTimeout(()=>{if(!res.writableEnded)res.destroy();},4000);
  try{
    if(req.method!=='POST')throw new HttpError(415,'请使用管理端功能会话');
    const slot=url.searchParams.get('slot'),grant=url.searchParams.get('grant'),entry=hub.featureGrants?.get(slot);
    if(req.headers['x-wb-local']!=='feature'||!slot||!/^[a-zA-Z0-9_-]{1,40}$/.test(slot)||!grant||entry?.token!==grant||entry?.slot!==slot||entry?.expiresAt<Date.now())throw new HttpError(403,'本地功能会话已过期，请重新登录或刷新');
    hub.featureGrants.delete(slot);
    const key=store.snapshot.keys.find(k=>k.token===entry.key);if(!key?.enabled)throw new HttpError(409,'请在控制台启用一个 API 密钥后再使用可选功能');
    const body=await bodyJson(req),head=new URL(url.searchParams.get('head')||'/',url.origin).pathname;
    const localPath=head.startsWith(PREFIX+'/v1/')?head.slice(PREFIX.length+3):'';
    const allowed=new Set(['/plugins/diagnostics','/plugins/search','/web/search','/media/models','/media/benefits','/media/benefits/claim','/images/generations','/images/edits','/videos/generations','/videos/tasks']);
    const parts=rawRoute.split('/');const raw=rawRoute.startsWith('/wb2api/')?rawRoute.replace(/^\/wb2api(?=\/api\/feature\/)/,''):rawRoute;const subRoute=raw.startsWith('/api/feature/')?raw.slice('/api/feature/'.length):'';if(slot!==subRoute)throw new HttpError(403,'不支持的功能地址');if(!allowed.has(localPath))throw new HttpError(403,'不支持的功能路径');
    if(head!==PREFIX+'/v1'+localPath)throw new HttpError(403,'功能路径与目标不一致');
    // Mutual consent for local-only features: request header, single-use grant and exact mounted paths.
    const isDiagnostic=localPath==='/plugins/diagnostics';
    if(isDiagnostic&&(body.action!=='platform'||entry.scopes?.includes('diagnostics')!==true))throw new HttpError(400,'不支持的管理端诊断操作');
    const output=isDiagnostic?await features.diagnose(['full','info','warn','error'].includes(body.profile)?body.profile:'full',body.action,body.arguments||{}):await localFeatureAction(localPath,body,key.token,res);clearTimeout(deadline);
    if(res.destroyed||res.writableEnded)return;
    const bytes=Buffer.from(JSON.stringify(output)),hash=createHash('sha256').update(bytes).digest('hex'),meta=Buffer.from(JSON.stringify({done:true,status:200,hash}));
    res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-WB-Local-Result':isDiagnostic?meta.toString('base64url'):''});
    res.end(isDiagnostic?meta.toString('base64')+'\n'+bytes.toString('base64')+'\n'+hash+'\n':'!'+bytes.toString('base64')+'\n');
  }catch(e){if(!res.headersSent)send(res,e instanceof HttpError?e.status:502,{error:{message:cleanError(e?.message||String(e)).message}});else if(!res.writableEnded)res.end();}finally{clearTimeout(deadline);}
}
async function localFeatureAction(localPath,payload){
  const options={signal:AbortSignal.timeout(240000)};
  if(localPath==='/plugins/search'||localPath==='/web/search')return features.search(String(payload.query||''),{...options,maxResults:payload.max_results});
  if(localPath==='/media/models')return {models:await features.mediaCatalog(options.signal)};
  if(localPath==='/media/benefits'){const s=store.snapshot,a=s.accounts.find(a=>a.uid===s.selected&&a.enabled!==false&&!a.poolDisabled);if(!a)throw new HttpError(503,'请选择可用账号');return up.benefits(await store.credentials(a.uid),options.signal);}
  if(localPath==='/media/benefits/claim'){if(store.snapshot.permissions.media!==true)throw new HttpError(403,'请先授权媒体功能');const s=store.snapshot,a=s.accounts.find(a=>a.uid===s.selected&&a.enabled!==false&&!a.poolDisabled);if(!a)throw new HttpError(503,'请选择可用账号');return up.claimBenefit(await store.credentials(a.uid),payload.kind,options.signal);}
  if(localPath==='/images/generations'||localPath==='/images/edits')return features.image(payload,options.signal);
  if(localPath==='/videos/generations')return features.video({...payload,wait:false,poll:false},options.signal);
  if(localPath==='/videos/tasks'){const rest=await features.video({task_id:payload.task_id},options.signal,true);return {id:payload.task_id,...rest};}
  throw new HttpError(404,'功能不存在');
}
function send(res,status,value){
  if(res.writableEnded||res.destroyed)return;
  const body=JSON.stringify(value);
  if(!res.headersSent)res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(body);
}
let stopping=false;
async function shutdown(){
  if(stopping)return;
  stopping=true;
  clearInterval(maintenance);
  for(const entry of hub.featureGrants?.values()||[])await entry.cancel?.();
  await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections?.();setTimeout(()=>{server.closeAllConnections?.();resolve();},5000).unref();});
  await store.flush().catch(()=>{});
  process.exitCode=0;
}
process.once('SIGINT',shutdown);
process.once('SIGTERM',shutdown);
async function maintenanceTick(){
  try{await hub.tick(localDay());}
  catch(e){console.warn('维护任务失败:',cleanError(e.message||String(e)).message);}
}
const maintenance=setInterval(maintenanceTick,60000);
void maintenanceTick();
await new Promise((resolve,reject)=>{
  server.once('error',reject);
  server.listen(PORT,HOST,()=>{
    server.off('error',reject);
    const port=server.address().port;
    if(env.WB2API_PORT_FILE)writeFileSync(env.WB2API_PORT_FILE,String(port),'utf8');
    console.log('wb2api listening on http://'+HOST+':'+port+(PREFIX||''));
    resolve();
  });
});
