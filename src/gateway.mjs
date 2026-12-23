import { HttpError, clamp, localDay } from './store.mjs';
import { cleanError } from './upstream.mjs';
const now=()=>Date.now();
// A gateway-edge 401 is not proof that the user's session expired. Keep legacy
// accounts that were flagged this way eligible; a successful chat restores them.
const gatewayExpiry=a=>a.status==='expired'&&!a.lastErrorCode&&/openresty|apisix|authorization required/i.test(a.lastError||'');
const usableAccount=(a,t=now())=>a.enabled!==false&&!a.poolDisabled&&!(a.cooldownUntil>t)&&(a.status!=='expired'||gatewayExpiry(a));
export function parseInput(req,s,model) {
  const raw=req.messages||model?.messages;
  if(!Array.isArray(raw)||!raw.length)throw new HttpError(400,'messages 必须是非空数组');
  const messages=[]; const ids=new Map(); let last=0;const next=()=>`call_${++last}`;
  const convert=(val,role)=>{ if(typeof val==='string')return val;if(!Array.isArray(val))throw new HttpError(400,'消息 content 格式无效');let textOnly=true;const out=[];
    for(const p of val){ if(!p||typeof p!=='object')throw new HttpError(400,'消息片段格式无效'); if(['text','input_text'].includes(p.type))out.push({type:'text',text:String(p.text??'')});else if(p.type==='image_url'){const src=typeof p.image_url==='string'?p.image_url:p.image_url?.url;if(typeof src!=='string'||!/^(https?:\/\/|data:image\/)/.test(src))throw new HttpError(400,'图片 URL 无效');textOnly=false;out.push({type:'image_url',image_url:{url:src}});}else if(p.type==='input_image'){const src=typeof p.image_url==='string'?p.image_url:p.image_url?.url;if(typeof src!=='string'||!/^(https?:\/\/|data:image\/)/.test(src))throw new HttpError(400,'图片 URL 无效');textOnly=false;out.push({type:'image_url',image_url:{url:src}});}else if(['thinking','reasoning'].includes(p.type)&&role==='assistant')continue;else throw new HttpError(400,`不支持的消息片段类型：${p.type}`); }
    return textOnly?out.map(x=>x.text).join('\n'):out; };
  const normCalls=arr=>arr.map((t,j)=>{if(t?.type && t.type!=='function')throw new HttpError(400,'仅支持 function 工具');const f=t?.function||{};if(typeof f.name!=='string'||!f.name)throw new HttpError(400,'工具调用缺少名称');let a=typeof f.arguments==='string'?f.arguments:JSON.stringify(f.arguments??{});try{a=JSON.stringify(JSON.parse(a||'{}'));}catch{throw new HttpError(400,'助手工具参数不是合法 JSON');}const id=next();ids.set(id,t.id||id);return {id,type:'function',function:{name:f.name,arguments:a}};});
  const normalizeId=id=>{id=typeof id==='string'?id:'';for(const [local,up] of ids)if(id===up||id===local)return local;return id||next();};
  for(const m of raw){if(!m||!['system','developer','user','assistant','tool'].includes(m.role))throw new HttpError(400,'不支持的消息角色');const role=m.role==='developer'?'system':m.role;
    if(role==='assistant'){const content=convert(m.content??'',role);let calls=[];if(m.tool_calls||m.function_call||m.content_blocks){const list=m.tool_calls||m.function_call?[...(m.tool_calls||[]),...(m.function_call?[{id:m.function_call.id,function:m.function_call}]:[])]:m.content_blocks.map(x=>({id:x.id,type:'function',function:{name:x.name,arguments:JSON.stringify(x.input||{})}}));calls=normCalls(list);}messages.push({role:'assistant',content, ...(calls.length?{tool_calls:calls}:{})});}
    else if(role==='tool'){if(typeof m.tool_call_id!=='string'||!m.tool_call_id)throw new HttpError(400,'tool 消息缺少 tool_call_id');const content=convert(m.content??'',role);if(Array.isArray(content))throw new HttpError(400,'工具结果仅支持文本');messages.push({role:'tool',tool_call_id:normalizeId(m.tool_call_id),content});}
    else{messages.push({role,content:convert(m.content??'',role)});}
  }
  if(!messages.some(m=>m.role==='system'))messages.unshift({role:'system',content:'You are a helpful assistant.'});
  if(!messages.some(m=>m.role==='user'))throw new HttpError(400,'缺少用户消息');
  const output={...req,model:model.id,messages,stream:req.stream===true,message_history:req.message_history||raw,tools:(req.tools||[]).map(t=>{if((t.type==='function'&&t.function?.name)||(t.type==='custom'&&t.name))return t;if(t.name&&t.input_schema)return {type:'function',function:{name:t.name,description:t.description||'',parameters:t.input_schema}};throw new HttpError(400,'工具格式无效');})};
  if(req.function_call?.name)throw new HttpError(400,'旧版 function_call 输入暂不支持');delete output.function_call;
  if(output.tool_choice){const tc=output.tool_choice;if(tc==='none'||tc==='auto'||tc==='required')output.tool_choice=tc;else if(tc?.type==='function'||tc?.type==='tool')output.tool_choice={type:'function',function:{name:tc.function?.name||tc.name}};else if(tc?.type==='any')output.tool_choice='auto';else throw new HttpError(400,'tool_choice 格式无效');}
  if(output.max_tokens!==undefined)output.max_tokens=clamp(output.max_tokens,1,1000000,8192);if(output.temperature!==undefined)output.temperature=clamp(output.temperature,0,2,1);if(output.top_p!==undefined)output.top_p=clamp(output.top_p,0,1,1);
  return output;
}
export const generate=(fn,signal)=>new Promise((resolve,reject)=>{let loaded=false;const abort=()=>reject(signal.reason||new HttpError(499,'请求已取消'));if(signal.aborted)return abort();signal.addEventListener('abort',abort,{once:true});try{fn((e,v)=>{if(loaded)return;loaded=true;signal.removeEventListener('abort',abort);e?reject(e):resolve(v);});}catch(e){signal.removeEventListener('abort',abort);reject(e);}});
export class Hub {
  constructor(store,up) { this.store=store;this.up=up;this.logins=new Map();this.active=new Map();this.catalogCache=new Map();this.checkinRuns=new Map(); }
  selectable(s){return s.accounts.filter(a=>a.enabled!==false);}
  activeAccount(s){const a=this.selectable(s).find(a=>a.uid===s.selected);if(!a)throw new HttpError(503,'没有可用账号，请先在 Web 管理端扫码登录','no_account');return a;}
  async knownModels(account,signal,force=false){const s=this.store.snapshot,prev=s.models[account.uid]?.available||[],cache=this.catalogCache.get(account.uid);if(!force&&cache&&cache.at>now()-300000)return cache.value;try{const value=await this.up.catalog(account,signal,prev);this.catalogCache.set(account.uid,{at:now(),value});return value;}catch(e){if(prev.length)return {models:prev,complete:false,note:'目录刷新失败，正在使用缓存'};throw e;}}
  async syncModels(uid,force=false){const s=this.store.snapshot;const a=s.accounts.find(a=>a.uid===uid);if(!a)throw new HttpError(404,'账号不存在');const rec=await this.store.credentials(uid);if(!rec.refreshToken)throw new HttpError(401,'请重新登录');const result=await this.knownModels(rec,undefined,force);await this.store.mutate(s=>{const old=s.models[uid]||{available:[],selected:[]};const ids=new Set(result.models.map(m=>m.id));s.models[uid]={...old,available:result.models,selected:old.selected.filter(id=>ids.has(id)),complete:result.complete,note:result.note||'',updatedAt:now()};});return result;}
  async selectAccount(uid){await this.store.mutate(s=>{if(!s.accounts.some(a=>a.uid===uid&&a.enabled!==false))throw new HttpError(404,'账号不可用');s.selected=uid;s.accounts.forEach(a=>a.selected=a.uid===uid);});}
  async resolve(requested,s=this.store.snapshot,preferred=null){
    const name=String(requested||'').replace(/^wb\//,''),mapped=(s.aliases||[]).find(x=>x.from===name)?.to,request=mapped||name,auto=/^(auto|default)$/i.test(name);
    const eligible=s.accounts.filter(a=>usableAccount(a));if(!eligible.length)throw new HttpError(503,'没有可用账号，请检查启用状态、冷却时间或登录状态','no_account');
    const initial=(preferred?eligible.find(a=>a.uid===preferred):null)||eligible.find(a=>a.uid===s.selected)||eligible[0],record=await this.store.credentials(initial.uid);if(!record?.refreshToken)throw new HttpError(401,'账号需要重新登录');
    let mine=s.models[initial.uid]||{available:[],selected:[]},models=mine.available;if(!models.length){models=(await this.knownModels(record)).models;mine=this.store.snapshot.models[initial.uid]||mine;}
    const pickModel=(available,selected,id)=>{const target=mapped?mapped:auto?(selected.length?selected[0]:available[0]?.id):id;const m=available.find(x=>x.id===target);if(!m){if(mapped&&!available.some(x=>x.id===name))throw new HttpError(400,`当前账号未列出模型 ${name}`,'model_not_found');throw new HttpError(400,`当前账号未列出模型 ${name}`,'model_not_found');}if(!selected.includes(m.id))throw new HttpError(403,`模型 ${name} 未启用，请在管理端启用后重新拉取模型`,'model_disabled');return m;};
    try{return {account:record,model:pickModel(models,mine.selected,name)};}catch(e){if(e.code!=='model_disabled'||auto||models.some(x=>x.id===request))throw e;}
    // Prefer an explicitly selected account/model. Do not change the selected model silently.
    for(const a of eligible.filter(a=>a.uid!==initial.uid)){const rec=await this.store.credentials(a.uid);if(!rec?.refreshToken)continue;const info=s.models[a.uid];if(info?.available?.length&&!info.selected?.includes(request))continue;return {account:rec,model:pickModel(info?.available||[],info?.selected||[],request)};}
    throw new HttpError(403,`模型 ${name} 未启用，请在管理端启用后重新拉取模型`,'model_disabled');
  }
  async patch(uid,fields){await this.store.mutate(s=>{const a=s.accounts.find(a=>a.uid===uid);if(a)Object.assign(a,fields);});}
  async refreshModelsIfNeeded(a){const known=this.store.snapshot.models[a.uid];if(!known?.available?.length)await this.syncModels(a.uid,true);}
  async ensure(a){if(!a?.refreshToken)throw new HttpError(401,'请先完成登录');if(a.status==='expired'||a.expiresAt<=now()+60000){const c=await this.up.fresh(this.up.creds(a));await this.store.replaceAccount({...c,status:'idle',lastError:''});await this.refreshModelsIfNeeded(a);}return {account:a.uid};}
  async usage(uid,model,change={}){await this.store.mutate(s=>{for(const k of ['requests','input','output','errors'])s.usage[k]=(s.usage[k]||0)+(change[k]||0);const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai'}).format(new Date());const row=s.usage.byDay[day]||{requests:0,input:0,output:0,errors:0};for(const k of ['requests','input','output','errors'])row[k]+=change[k]||0;s.usage.byDay[day]=row;Object.keys(s.usage.byDay).sort().slice(0,-30).forEach(k=>delete s.usage.byDay[k]);const a=s.accounts.find(a=>a.uid===uid);if(a){a.requests=(a.requests||0)+(change.requests||0);if(model){a.modelUsage??={};const row=a.modelUsage[model]||{requests:0,input:0,output:0,errors:0};for(const k of ['requests','input','output','errors'])row[k]+=change[k]||0;a.modelUsage[model]=row;}}this.captureUsage?.(s);});}
  async execute(req,signal,attempt=0,tried=new Set(),selected=null){
    if(signal?.aborted)throw new HttpError(499,'请求已取消');
    const s=this.store.snapshot;const {account,model}=await this.resolve(req.model,s,selected);const eligible=s.accounts.filter(a=>usableAccount(a));if(!eligible.length)throw new HttpError(503,'没有可用账号，请检查启用状态、冷却时间或登录状态','no_account');const body=parseInput(req,s,model);const key=account.uid+':'+attempt+':'+crypto.randomUUID();const route={attempt,account:account.uid,model:model.id,startedAt:now(),key};
    this.active.set(key,route);
    try{
      // One upstream call per account at a time; a streamed response holds its reservation until commit.
      const response=await this.up.chat({...account,uid:account.uid},body,signal,route);return {response,route,account,model};
    }catch(e){this.active.delete(key);const status=e.status||500;if(status===499)throw e;const latest=this.store.snapshot,meta=latest.poolAccounts?.[route.account]||{},cfg={...latest.pool,...meta},info=e.code||e.detail?.code;const hardCredit=e.credit||[402,11127,11129,14018].includes(status)||[11127,11129,14018].includes(info),session=status===401&&e.detail!=='gateway'||[12153].includes(info),soft=status===429||[14003,14004].includes(info),refused=e.channelReject===true||info==='channel_reject',cooldown=refused?0:hardCredit?86400000:soft?Math.max(cfg.rateCooldownSeconds??15,(Number(e.retryAfter)||0)*1000):status===403?0:(e.premium?cfg.premiumCooldownSeconds??300:cfg.cooldownSeconds??60)*1000;
        await this.usage(route.account,undefined,{errors:1});await this.patch(route.account,{lastError:e.message,lastErrorCode:info,lastUsedAt:now(),...(refused?{status:'idle'}:{}),...(session?{status:'expired',statusMessage:'需要重新登录'}:{statusMessage:e.message}),...(cooldown?{cooldownUntil:now()+cooldown}:{})});if(session){this.store.emit?.('account-expired',route.account);throw e;}const others=eligible.filter(a=>a.uid===route.account||!this.activeFor(a.uid)).length;if(e.transient&&e.allowRetry!==false&&cfg.allowRetry&&attempt+1<Math.min(Math.max(1,cfg.maxAttempts||1),others)){const other=eligible.find(a=>!tried.has(a.uid)&&a.uid!==route.account&&!this.activeFor(a.uid)&&(!latest.models[a.uid]?.selected?.length||latest.models[a.uid].selected.includes(model.id)));if(other){tried.add(route.account);return this.execute({...req,model:req.model},signal,attempt+1,tried,other.uid);}}
      throw e;}
  }
  activeFor(uid){return [...this.active.values()].some(r=>r.account===uid);}
  async commit(route,outcome='ok'){
    if(!this.active.delete(route.key))return;
    const s=this.store.snapshot,p=s.pool;
    if(outcome==='error'){await this.patch(route.account,{lastError:'上游流中断或响应无效',statusMessage:'上游流中断或响应无效'});return;}
    await this.patch(route.account,{status:'idle',statusMessage:'',lastError:'',cooldownUntil:0,lastUsedAt:now()});
    if(p.rotate && !this.activeFor(route.account) && this.selectable(s).length>1){
      const pool=s.accounts.filter(a=>a.enabled!==false&&!a.poolDisabled&&a.region===s.accounts.find(x=>x.uid===route.account)?.region&&(a.status!=='expired'||gatewayExpiry(a)));const i=pool.findIndex(a=>a.uid===route.account);const next=pool.length>1?pool[(i+1)%pool.length]:null;
      if(next&&next.uid!==route.account)await this.selectAccount(next.uid);
    }
  }
  recordOutcome(s,uid,outcome,nextAt){
    const day=localDay(new Date(Date.now()-86400000)),rows=s.checkinHistory||[],prev=rows.find(x=>x.uid===uid&&x.day===day)||{};
    s.checkinHistory=[...rows.filter(x=>x.uid!==uid||x.day!==day),{uid,day,attempts:(prev.attempts||0)+1,lastAt:Date.now(),lastResult:outcome,nextAt}].slice(-500);
  }
  recordCheckinState(s,uid,claim){
    const u=s.accounts.find(x=>x.uid===uid);if(!u)return;
    u.checkin={...claim,at:Date.now()};
    const outcome=claim.result;
    if(['claimed','already'].includes(outcome)){
      s.auto??={};s.auto.done=[...new Set([...(s.auto.done||[]),uid])];
      this.recordOutcome(s,uid,outcome,0);
    }else if(outcome==='failed'||outcome==='unsupported'){
      const minutes=Math.max(1,s.poolAccounts?.[uid]?.retryMinutes||30);
      this.recordOutcome(s,uid,outcome,Date.now()+minutes*60000);
    }
  }
  async checkin(uid,manual=false){
    const key='checkin-'+uid;this.checkinRuns??=new Map();
    if(this.checkinRuns.has(key)){if(manual)throw new HttpError(409,'签到请求处理中');return null;}
    this.checkinRuns.set(key,true);
    try{
      const a=this.store.snapshot.accounts.find(x=>x.uid===uid),rec=await this.store.credentials(uid),cfg=this.store.snapshot.poolAccounts?.[uid]||{};
      if(!a||!rec?.refreshToken)throw new HttpError(401,'请重新登录');
      if(!manual&&!cfg.checkin)return null;
      try{
        const claim=await this.up.checkin(rec,manual);
        await this.store.mutate(s=>this.recordCheckinState(s,uid,claim));
        return claim;
      }catch(e){
        const failed={checked:false,result:'failed',message:'签到请求失败'};
        await this.store.mutate(s=>this.recordCheckinState(s,uid,failed));
        if(manual)throw e;
        return failed;
      }
    }finally{this.checkinRuns.delete(key);}
  }
  async tick(day){
    const cfg=this.store.snapshot.checkin;if(!cfg.enabled)return;
    const clock=Number(new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Shanghai',hour:'2-digit',hourCycle:'h23',minute:'2-digit'}).format(new Date()).replace(':',''));
    if(Math.floor(clock/100)*60+clock%100<cfg.hour*60+cfg.minute)return;
    if(this.store.snapshot.auto.day!==day)await this.store.mutate(s=>{s.auto={day,done:[],failures:0,lastAttemptAt:0};});
    const historyDay=localDay(new Date(Date.now()-86400000));
    const due=[];
    for(const a of this.store.snapshot.accounts){
      if(a.enabled===false||a.region!=='cn'||a.enterprise||this.store.snapshot.auto.done?.includes(a.uid))continue;
      const per=this.store.snapshot.poolAccounts?.[a.uid]||{},entry=this.store.snapshot.checkinHistory?.find(x=>x.uid===a.uid&&x.day===historyDay);
      if(!per.checkin||this.checkinRuns?.has('checkin-'+a.uid)||(entry?.nextAt||0)>Date.now()||entry?.lastResult==='unsupported')continue;
      const rec=await this.store.credentials(a.uid);if(rec?.refreshToken)due.push(a.uid);
    }
    if(!due.length)return;
    let progress=false;
    for(const uid of due){
      const result=await this.checkin(uid,false);
      if(result&&['claimed','already'].includes(result.result))progress=true;
    }
    await this.store.mutate(s=>{s.auto.lastAttemptAt=Date.now();s.auto.failures=progress?0:(s.auto.failures||0)+1;});
  }
}
