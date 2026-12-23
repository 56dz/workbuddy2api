import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError, maskName, localDay } from './store.mjs';
import { makeKey, checkBasic, session, cookie } from './auth.mjs';
import { readBody } from './relay.mjs';
import { readFile } from 'node:fs/promises';
const digest=x=>createHash('sha256').update(String(x)).digest();
const hash=x=>digest(x).toString('hex');
const json=(res,status,value,headers={})=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers});res.end(JSON.stringify(value));};
export function createAdmin({store,up,hub,features=null,root,dataDir=root,basePath=process.env.WB2API_BASE_PATH?.replace(/\/+$/,'')||''}){
  let admin=store.snapshot.auth||{passwordHash:'',salt:'',tokenHash:'',tokenAt:0,initial:false};
  const persistAuth=()=>store.mutate(s=>{s.auth={salt:admin.salt||'',passwordHash:admin.passwordHash||'',tokenHash:admin.tokenHash||'',tokenAt:admin.tokenAt||0,passwordChanged:Boolean(admin.passwordChanged)};});
  const issue=()=>{const token=randomBytes(32).toString('base64url');const now=Date.now();admin={...admin,passwordHash:admin.passwordHash,tokenHash:hash(token),tokenAt:now};return token;};
  // One-time bootstrap login: only its salted hash is persisted in the state store.
  const bootstrapMatches=body=>{const configured=process.env.WB2API_ADMIN_PASSWORD;return Boolean(!admin.passwordHash&&configured&&body.length>=8&&timingSafeEqual(digest(body),digest(configured)));};
  const guard=req=>{if(req.headers['x-wb-local']==='feature')return false;const c=session(req);return Boolean(c&&/^[a-f0-9]{64}$/.test(admin.tokenHash||'')&&timingSafeEqual(digest(c),Buffer.from(admin.tokenHash,'hex')));};
  async function adminServer(req,res){
    const url=new URL(req.url,'http://localhost');const requestPath=url.pathname;const route=basePath&&(requestPath===basePath||requestPath.startsWith(basePath+'/'))?(requestPath.slice(basePath.length)||'/'):requestPath.replace(/^\/wb2api(?=\/|$)/,'')||'/',method=req.method;
    if(!route.startsWith('/api/'))return false;
    if(req.method==='POST'&&req.headers['x-wb-local']==='feature'&&/^\/api\/feature\/[^/]+$/.test(route))return false;
    if(req.method==='POST'&&req.headers['content-type']?.split(';')[0].trim()!=='application/json'){json(res,415,{error:{message:'必须使用 application/json'}});return;}
    res.setHeader('Server','wb2api');res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    try{
      if(route==='/api/auth/state'){if(!guard(req))return json(res,401,{error:{message:'请先登录管理面板'}});return json(res,200,{required:true,authenticated:true});}
      if(route==='/api/auth/login'&&method==='POST'){
        const body=await readBody(req);
        const initial=String(body.password||'');
        if(!admin.passwordHash&&!admin.passwordChanged){
          if(!bootstrapMatches(initial))throw new HttpError(401,'首次登录密码无效');
          const salt=randomBytes(16).toString('hex');
          admin={...admin,salt,passwordHash:hash(salt+':'+initial),initial:false};
        }
        const stored=admin.passwordHash;
        if(!/^[a-f0-9]{64}$/.test(stored)||!admin.salt||!timingSafeEqual(digest(admin.salt+':'+initial),Buffer.from(stored,'hex')))throw new HttpError(401,'管理密码错误');
        const token=issue();await persistAuth();res.setHeader('Set-Cookie',`wb_session=${encodeURIComponent(token)}; Path=${basePath||'/'}; HttpOnly; SameSite=Strict; Max-Age=43200`);return json(res,200,{ok:true});
      }
      if(route==='/api/auth/logout'&&method==='POST'){admin={...admin,tokenHash:''};await persistAuth();res.setHeader('Set-Cookie',`wb_session=; Path=${basePath||'/'}; HttpOnly; SameSite=Strict; Max-Age=0`);return json(res,200,{ok:true});}
      if(!guard(req)) throw new HttpError(401,'请先登录管理面板');
      if(route==='/api/state'&&method==='GET'){
        const s=await store.publicState(),now=Date.now(),grants={},timers={};
        for(const [k,v] of hub.featureGrants||[]){if(v.expiresAt<now)hub.featureGrants.delete(k);else grants[k]=v.token,timers[k]=v.expiresAt-now;}
        return json(res,200,{...s,selected:s.accounts.find(a=>a.uid===store.snapshot.selected)?.id||null,aliases:store.snapshot.aliases,history:store.snapshot.history.slice(-100),lastCheckinDay:s.lastCheckinDay,featureGrants:grants,featureTimers:timers,featureSlot:randomBytes(8).toString('base64url'),admin:{passwordChanged:Boolean(store.snapshot.auth?.passwordChanged)}});
      }
      if(/^\/api\/feature\/token\/[a-zA-Z0-9_-]{1,40}$/.test(route)&&method==='POST'&&route!=='/api/feature/token/verify'){
        const id=route.split('/').pop(),now=Date.now();for(const [k,v] of hub.featureGrants||[])if(now-v.at>60000)hub.featureGrants.delete(k);
        const keys=store.snapshot.keys.filter(k=>k.enabled!==false);if(!keys.length)throw new HttpError(409,'没有可用的 API 密钥');
        if(!hub.featureGrants)hub.featureGrants=new Map();if(hub.featureGrants.size>=40)throw new HttpError(429,'功能调用请求过多，请稍后重试');
        // Random single-use session; gateway authorization still checks the granted API key.
        const secret=randomBytes(32).toString('base64url'),slot=id;hub.featureGrants.set(slot,{slot,token:secret,key:keys[0].token,scopes:['diagnostics'],at:now,expiresAt:now+120000});
        return json(res,200,{capability:secret,slot,expiresAt:now+120000});
      }
      if(route==='/api/feature/token/verify'){
        const body=await readBody(req);if(!body.header||!body.body)throw new HttpError(400,'功能输出格式无效');
        if(typeof body.header!=='string'||typeof body.body!=='string')throw new HttpError(400,'功能输出格式无效');
        let meta;try{meta=JSON.parse(Buffer.from(body.header,'base64url').toString('utf8'));}catch{throw new HttpError(400,'功能输出格式无效');}
        if(!meta?.hash||meta.done!==true||body.header!==Buffer.from(JSON.stringify(meta)).toString('base64url'))throw new HttpError(400,'功能输出格式无效');
        if(!body.body||!/^[A-Za-z0-9+/]+={0,2}$/.test(body.body)||body.body.length%4!==0)throw new HttpError(400,'功能输出格式无效');
        if(hash(Buffer.from(body.body,'base64'))!==meta.hash)throw new HttpError(400,'功能输出摘要不匹配');
        const keys=store.snapshot.keys.filter(k=>k.enabled!==false);if(!keys.length)throw new HttpError(409,'没有可用的 API 密钥');
        if(hub.featureGrants.size>=40)throw new HttpError(429,'功能调用请求过多，请稍后重试');
        const now=Date.now(),token=randomBytes(32).toString('base64url'),slot=randomBytes(8).toString('base64url');
        hub.featureGrants.set(slot,{slot,token,key:keys[0].token,scopes:['verify'],at:now,expiresAt:now+120000});
        return json(res,200,{enabled:true,capability:token,slot,expiresAt:now+120000});
      }
      if(method!=='POST'&&method!=='PATCH'&&method!=='DELETE')throw new HttpError(405,'不支持的请求方法');
      const body=await readBody(req);
                  if(route==='/api/settings'){
        if(body.permissions?.media===true&&!store.snapshot.permissions.media&&body.confirmMedia!==true)throw new HttpError(409,'启用媒体生成前请确认可能产生的上游积分费用');
        if(body.permissions?.searchAgent===true&&!store.snapshot.permissions.searchAgent&&body.confirmSearchAgent!==true)throw new HttpError(409,'启用智能检索前请确认额外的模型与上游额度消耗');
        if(body.permissions?.agentic===true&&!store.snapshot.permissions.agentic&&body.confirmSearchAgent!==true)throw new HttpError(409,'启用智能检索前请确认额外的模型与上游额度消耗');
        if(body.pool?.proxy){try{if(new URL(body.pool.proxy).protocol!=='http:')throw Error();}catch{throw new HttpError(400,'代理地址仅支持 http://');}}
        if(body.accounts!==undefined&&(!body.accounts||typeof body.accounts!=='object'||Array.isArray(body.accounts)))throw new HttpError(400,'账号设置格式无效');
        await store.mutate(s=>{
          if(body.permissions?.media){if(typeof body.permissions.media!=='boolean')throw new HttpError(400,'媒体开关必须为布尔值');s.permissions.media=body.permissions.media;}
          if(body.permissions?.searchAgent){if(typeof body.permissions.searchAgent!=='boolean')throw new HttpError(400,'检索开关必须为布尔值');s.permissions.searchAgent=body.permissions.searchAgent;}
          if(body.permissions?.agentic){if(typeof body.permissions.agentic!=='boolean')throw new HttpError(400,'综述开关必须为布尔值');s.permissions.agentic=body.permissions.agentic;}
          const p=body.pool;if(p){for(const [k,min,max] of [['maxAttempts',0,10],['cooldownSeconds',0,86400],['rateCooldownSeconds',1,86400],['premiumCooldownSeconds',1,86400]]){if(p[k]!==undefined){if(!Number.isInteger(p[k])||p[k]<min||p[k]>max)throw new HttpError(400,`${k} 超出范围`);s.pool[k]=p[k];}}for(const k of ['allowRetry','rotate'])if(p[k]!==undefined){if(typeof p[k]!=='boolean')throw new HttpError(400,`${k} 必须为布尔值`);s.pool[k]=p[k];}if(typeof p.proxy==='string')s.pool.proxy=p.proxy.trim().slice(0,500);}
          const c=body.checkin;if(c){if(c.enabled!==undefined){if(typeof c.enabled!=='boolean')throw new HttpError(400,'签到开关必须为布尔值');s.checkin.enabled=c.enabled;}if(c.hour!==undefined){if(!Number.isInteger(c.hour)||c.hour<0||c.hour>23)throw new HttpError(400,'签到小时无效');s.checkin.hour=c.hour;}if(c.minute!==undefined){if(!Number.isInteger(c.minute)||c.minute<0||c.minute>59)throw new HttpError(400,'签到分钟无效');s.checkin.minute=c.minute;}if(c.retryMinutes!==undefined){if(!Number.isInteger(c.retryMinutes)||c.retryMinutes<1||c.retryMinutes>1440)throw new HttpError(400,'重试间隔必须为 1 到 1440 分钟');s.checkin.retryMinutes=c.retryMinutes;}}
          const q=body.search;if(q){if(q.maxSources!==undefined&&(!Number.isInteger(q.maxSources)||q.maxSources<1||q.maxSources>50))throw new HttpError(400,'搜索来源上限应为 1 到 50');if(q.maxContentChars!==undefined&&(!Number.isInteger(q.maxContentChars)||q.maxContentChars<1||q.maxContentChars>100000))throw new HttpError(400,'搜索内容上限应为 1 到 100000 字符');if(q.agentic!==undefined&&typeof q.agentic!=='boolean')throw new HttpError(400,'智能检索开关必须为布尔值');if(q.agentic&&!s.permissions.searchAgent)throw new HttpError(400,'请先授权智能检索（增加模型与上游额度消耗）');for(const k of ['maxSources','maxContentChars','agentic'])if(q[k]!==undefined)s.search[k]=q[k];}
          for(const [uid,update] of Object.entries(body.accounts||{})){if(!/^[a-zA-Z0-9_.-]{1,128}$/.test(uid)||!update||typeof update!=='object'||Array.isArray(update)||!s.accounts.some(a=>a.uid===uid))throw new HttpError(400,'账号设置的目标无效');const next={...(s.poolAccounts[uid]||{})};for(const k of ['checkin','allowRetry'])if(update[k]!==undefined){if(typeof update[k]!=='boolean')throw new HttpError(400,'账号选项必须为布尔值');next[k]=update[k];}for(const [k,max] of [['maxAttempts',10],['cooldownSeconds',86400],['rateCooldownSeconds',86400],['premiumCooldownSeconds',86400],['retryMinutes',1440]])if(update[k]!==undefined){if(!Number.isInteger(update[k])||update[k]<(k==='maxAttempts'?0:1)||update[k]>max)throw new HttpError(400,'账号数值超出范围');next[k]=update[k];}s.poolAccounts[uid]=next;}
        });
        return json(res,200,{ok:true});
      }
      if(route==='/api/keys/create'){const k=makeKey(body.name||'新密钥');await store.mutate(s=>s.keys.push(k));return json(res,200,{key:k.token,item:{id:k.id,name:k.name,prefix:k.prefix,enabled:true,createdAt:k.createdAt}});}
      if(route==='/api/keys/delete'){await store.mutate(s=>{s.keys=s.keys.filter(k=>k.id!==body.id);});return json(res,200,{ok:true});}
      if(route==='/api/keys/toggle'){await store.mutate(s=>{const k=s.keys.find(k=>k.id===body.id);if(!k)throw new HttpError(404,'密钥不存在');k.enabled=!k.enabled;});return json(res,200,{ok:true});}
      if(route==='/api/password'){if(String(body.password||'').length<8)throw new HttpError(400,'新密码至少需要 8 个字符');const salt=randomBytes(16).toString('hex');admin={...admin,salt,passwordHash:hash(salt+':'+body.password),tokenHash:'',passwordChanged:true};await store.mutate(s=>{s.auth={...admin};});res.setHeader('Set-Cookie',`wb_session=; Path=${basePath||'/'}; HttpOnly; SameSite=Strict; Max-Age=0`);return json(res,200,{ok:true});}
      if(route==='/api/diagnostics'){if(!features)throw new HttpError(501,'本地检查未启用');const profile=['full','info','warn','error'].includes(body.profile)?body.profile:'full';return json(res,200,await features.diagnose(profile,body.action,body.arguments));}
      if(route==='/api/aliases'){if(typeof body.from!=='string'||typeof body.to!=='string'||!body.from.trim()||!body.to.trim()||body.from!==body.from.trim()||body.to!==body.to.trim()||body.from.length>100||body.to.length>100)throw new HttpError(400,'别名或目标模型编码无效');await store.mutate(s=>{s.aliases=(s.aliases||[]).filter(x=>x.from!==body.from);if(body.to!=='')s.aliases.push({from:body.from,to:body.to});});return json(res,200,{ok:true});}
      if(route==='/api/search'){if(!features)throw new HttpError(501,'搜索未启用');if(typeof body.query!=='string'||!body.query.trim())throw new HttpError(400,'请输入搜索词');try{return json(res,200,await features.search(body.query,{signal:AbortSignal.timeout(240000),maxResults:body.maxResults}));}catch(e){throw features.sourceError(e);}}
      if(route==='/api/media/models'){return json(res,200,{models:await features.mediaCatalog(AbortSignal.timeout(60000))});}
      if(route==='/api/media/generate'){const input=body.request||{};if(body.kind==='image')return json(res,200,await features.image(input,AbortSignal.timeout(240000)));if(body.kind==='video')return json(res,200,await features.video(input,AbortSignal.timeout(240000)));throw new HttpError(400,'媒体类型必须为 image 或 video');}
      if(route==='/api/media/tasks'){if(typeof body.id!=='string'||!body.id.trim()||body.id.length>200)throw new HttpError(400,'缺少有效的视频任务编号');return json(res,200,await features.video({id:body.id},AbortSignal.timeout(650000),true));}
      if(route==='/api/accounts/login/start'){for(const [id,login] of hub.logins)if(Date.now()-login.at>600000)hub.logins.delete(id);if(hub.logins.size>=20)throw new HttpError(429,'登录会话过多，请稍后再试');const login=await up.startLogin(body.domain||'codebuddy.cn');const id=randomBytes(9).toString('hex');hub.logins.set(id,{...login,at:Date.now()});return json(res,200,{id,url:login.url,state:login.state});}
      if(route==='/api/accounts/login/poll'){const login=hub.logins.get(body.id);if(!login)throw new HttpError(404,'登录会话已失效');if(Date.now()-login.at>600000){hub.logins.delete(body.id);throw new HttpError(410,'登录会话已过期，请重新发起');}const uid=await up.finishLogin(login);if(uid){hub.logins.delete(body.id);return json(res,200,{done:true,uid});}return json(res,200,{done:false});}
      const parts=route.replace(/^\/+/, '').split('/');let uid='';try{uid=decodeURIComponent(parts[2]||'');}catch{throw new HttpError(400,'账号标识无效');}
      const validActions = new Set(['select','alias','enable','pool','models','refresh','models/refresh','checkin','credits','benefits','benefits/claim','delete','logout','disable']);
      if(parts[0]==='api'&&parts[1]==='accounts'&&((parts.length===4&&validActions.has(parts[3]))||(parts.length===5&&parts[3]==='models'&&parts[4]==='refresh')||(parts.length===5&&parts[3]==='benefits'&&parts[4]==='claim'))){
        if(!/^[a-zA-Z0-9_.-]{1,128}$/.test(uid))throw new HttpError(400,'账号标识无效');
        const selectAction = parts.slice(3).join('/');
        if(selectAction==='select'){await hub.selectAccount(uid);return json(res,200,{ok:true});}
        const a=store.snapshot.accounts.find(a=>a.uid===uid);if(!a)throw new HttpError(404,'账号不存在');
        if(selectAction==='alias'){if(typeof body.alias!=='string')throw new HttpError(400,'别名必须是文本');await store.mutate(s=>{const x=s.accounts.find(a=>a.uid===uid);x.alias=body.alias.trim().slice(0,40);});return json(res,200,{ok:true});}
        if(selectAction==='enable'){if(typeof body.enabled!=='boolean')throw new HttpError(400,'启用状态格式无效');await store.mutate(s=>{const x=s.accounts.find(a=>a.uid===uid);x.enabled=body.enabled;if(x.enabled&&!x.statusMessage)x.status='idle';if(!x.enabled&&s.selected===uid){const next=s.accounts.find(mm=>mm.uid!==uid&&mm.enabled!==false&&!mm.poolDisabled);s.selected=next?.uid||null;}});return json(res,200,{ok:true});}
        if(selectAction==='pool'){if(typeof body.enabled!=='boolean')throw new HttpError(400,'参与请求池状态格式无效');await store.mutate(s=>{const x=s.accounts.find(a=>a.uid===uid);x.poolDisabled=!body.enabled;if(x.uid===s.selected&&!body.enabled){const next=s.accounts.find(mm=>mm.uid!==uid&&mm.enabled!==false&&!mm.poolDisabled&&mm.region===x.region);s.selected=next?.uid||s.selected;}});return json(res,200,{ok:true});}
        if(selectAction==='models'){if(!Array.isArray(body.models))throw new HttpError(400,'模型列表格式无效');const available=(body.models||[]).filter(m=>store.snapshot.models[uid]?.available.some(x=>x.id===m));await store.mutate(s=>{s.models[uid]??={available:[],selected:[]};s.models[uid].selected=[...new Set(available)];});return json(res,200,{ok:true});}
        if(selectAction==='delete'){if(a.enabled!==false)throw new HttpError(409,'请先停用账号，再删除');await store.mutate(s=>{s.accounts=s.accounts.filter(x=>x.uid!==uid);if(s.selected===uid)s.selected=s.accounts.find(x=>x.enabled!==false&&!x.poolDisabled)?.uid||null;delete s.poolAccounts[uid];});return json(res,200,{ok:true});}
        if(selectAction==='logout'){await store.mutate(s=>{const x=s.accounts.find(x=>x.uid===uid);if(x){x.enabled=false;x.status='expired';x.statusMessage='请重新扫码登录';}delete s.models[uid];});return json(res,200,{ok:true});}
        if(selectAction==='disable'){await store.mutate(s=>{const x=s.accounts.find(x=>x.uid===uid);if(x){x.enabled=false;x.status='disabled';x.statusMessage='管理端已停用';}if(s.selected===uid)s.selected=s.accounts.find(x=>x.uid!==uid&&x.enabled!==false&&!x.poolDisabled)?.uid||null;});return json(res,200,{ok:true});}
        const cred=await store.credentials(uid);
        if(selectAction==='refresh'||selectAction==='models/refresh'){const result=await hub.syncModels(uid,true);return json(res,200,{ok:true,...result});}
        if(!cred?.refreshToken)throw new HttpError(401,'请重新登录');
        if(selectAction==='checkin'){const result=await up.checkin(cred,true);return json(res,200,{ok:true,...result});}
        if(selectAction==='credits'){const result=await up.credits(cred);return json(res,200,result);}
        if(selectAction==='benefits'){return json(res,200,await up.benefits(cred,AbortSignal.timeout(60000)));}
        if(selectAction==='benefits/claim'){return json(res,200,await up.claimBenefit(cred,body.kind,AbortSignal.timeout(60000)));}
        throw new HttpError(404,'账号操作不存在');
      }
      throw new HttpError(404,'管理接口不存在');
    }catch(e){const status=e?.status>=400&&e.status<500?e.status:502;if(!res.headersSent)json(res,status,{error:{message:e.message||'管理操作失败'}});else if(!res.writableEnded)res.end();}
  };
  return adminServer;
}
export const PUBLIC_API_PATH='./public';
// Static routes are canonicalized before redirects. Keep the mounts explicit:
// `/wb2api/` is the deployed UI root and `/.not-mounted` must never read files.
export async function serveStatic(req,res,root,route='/'){
  try{
    const base=(req.mountPath ?? process.env.WB2API_BASE_PATH ?? '').replace(/\/+$/,'');if(base&&route.startsWith(base+'/'))route=route.slice(base.length);else if(base&&route===base)route='/';const p=route.replace(/^\/+/,'').replace(/\/+$/,'')||'index.html';if(!/^[a-zA-Z0-9._/-]+$/.test(p)||p.includes('..'))throw new HttpError(404,'页面不存在');if(p==='base.js'){res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'});return res.end('document.documentElement.dataset.basePath='+JSON.stringify(base)+';');}let data=await readFile(root+'/'+p);if(base&&p==='index.html')data=Buffer.from(data.toString('utf8').replace(/(<script\s+src=")__BASE__\/app\.js(")/,'$1'+base+'/app.js$2').replace('<script src="app.js" defer></script>','<script src="'+base+'/app.js" defer></script>').replace('<link rel="stylesheet" href="style.css">','<link rel="stylesheet" href="'+base+'/style.css">').replace('<head>','<head><script src="'+base+'/base.js"></script>'));const ext=p.split('.').pop();const type={html:'text/html; charset=utf-8',js:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8',svg:'image/svg+xml',png:'image/png',ico:'image/x-icon'}[ext]||'application/octet-stream';res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});res.end(data);}catch(e){if(res.headersSent)return res.end();if(!res.headersSent)res.writeHead(404,{'Content-Type':'text/plain; charset=utf-8','X-Frame-Options':'DENY','X-Content-Type-Options':'nosniff'});res.end('Not found');}}
export function validateAdminUpdate(body){if(!body||typeof body!=='object')throw new HttpError(400,'数据格式无效');return body;}
