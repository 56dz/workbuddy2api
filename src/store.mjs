import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { createVault } from './crypto.mjs';
export class HttpError extends Error { constructor(status, message, code = undefined) { super(message); this.status = status; this.code = code; this.expose = status>=400&&status<500; } }
export const clamp = (v, lo, hi, fallback) => v !== null && v !== '' && Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : fallback;
export const localDay = (date = new Date(), timeZone = 'Asia/Shanghai') => new Intl.DateTimeFormat('en-CA', { timeZone, year:'numeric', month:'2-digit', day:'2-digit' }).format(date);
export const maskName = name => { const s=String(name || 'WorkBuddy'); return /@/.test(s) ? s.replace(/^(.).*?(.?)@/,(_,a,b)=>a+'***'+b+'@') : [...s].length>2 ? [...s].slice(0,1).join('')+'***'+[...s].slice(-1).join('') : s; };
const defaults = () => ({ schema:1, pool:{ allowRetry:true, maxAttempts:3, cooldownSeconds:60, rateCooldownSeconds:15, premiumCooldownSeconds:300, rotate:false, proxy:'' }, checkin:{ enabled:false, hour:8, minute:0, retryMinutes:30 }, keys:[], auth:null, accounts:[], aliases:[], selected:null, models:{}, history:[], usage:{ requests:0,input:0,output:0,errors:0,byDay:{} }, lastCheckinDay:'', auto:{day:'',done:[],failures:0,lastAttemptAt:0}, deviceSalt:randomBytes(24).toString('hex'), devicePrivateData:true, permissions:{ media:false, searchAgent:false }, search:{agentic:false,maxSources:10,maxContentChars:30000}, diagnostics:[] });
export class Store {
  constructor(dir) { this.dir=dir; this.file=path.join(dir,'state.json'); this.keyfile=path.join(dir,'.master'); this.queue=Promise.resolve(); this.snapshot=defaults(); }
  async init() {
    await mkdir(this.dir,{recursive:true,mode:0o700}); if(process.platform!=='win32')await chmod(this.dir,0o700);
    let key; try { key=await readFile(this.keyfile,'utf8'); if(!/^[a-f0-9]{64}$/.test(key.trim()))throw new Error('Invalid service master key'); } catch(e) { if(e.code!=='ENOENT')throw e; key=await this.create(this.keyfile,randomBytes(32).toString('hex')+'\n'); }
    this.vault=createVault(Buffer.from(key.trim(),'hex'));
    const stored=await this.read('state.json',{});const state={...structuredClone(defaults()),...stored};state.pool={...defaults().pool,...stored.pool};state.checkin={...defaults().checkin,...stored.checkin};state.usage={...defaults().usage,...stored.usage};state.auto={...defaults().auto,...stored.auto};state.permissions={...defaults().permissions,...stored.permissions};state.search={...defaults().search,...stored.search};state.accounts=Array.isArray(stored.accounts)?stored.accounts:[];state.keys=Array.isArray(stored.keys)?stored.keys:[];state.aliases=Array.isArray(stored.aliases)?stored.aliases:[];state.history=Array.isArray(stored.history)?stored.history:[];state.poolAccounts=stored.poolAccounts&&typeof stored.poolAccounts==='object'?stored.poolAccounts:{};state.checkinHistory=Array.isArray(stored.checkinHistory)?stored.checkinHistory:[];await this.save(state);
    for(const a of state.accounts){ if(!a.uid || !/^[a-zA-Z0-9_.-]{1,128}$/.test(a.uid))throw new Error('Invalid stored account identifier');const c=await this.credentials(a.uid);if(!c)await this.saveAccount({...a,accessToken:'',refreshToken:''}); }
  }
  async create(file,data,mode=0o600) { const f=await open(file,'wx',mode);try{await f.writeFile(data,{mode});if(process.platform!=='win32')await f.chmod(mode);}finally{await f.close();}return data; }
  async read(name,fallback) { try{return JSON.parse(await readFile(path.join(this.dir,name),'utf8'));}catch(e){if(e.code==='ENOENT')return fallback;throw e;} }
  async atomic(name,data,mode=0o600) { function randomBytesHex(n){return randomBytes(n).toString('hex');}
    const dest=path.join(this.dir,name),temp=path.join(this.dir,name+'.'+randomBytesHex(8)+'.tmp');const f=await open(temp,'wx',mode);try{await f.writeFile(JSON.stringify(data,null,2),{mode});if(process.platform!=='win32')await f.chmod(mode);await f.sync();}finally{await f.close();}
    for(let i=0;i<6;i++){try{await rename(temp,dest);return;}catch(e){if(!['EPERM','EBUSY','EACCES'].includes(e.code)||i===5){await rm(temp,{force:true});throw e;}await new Promise(r=>setTimeout(r,15+i*15));}}
  }
  async save(s,persist=true) { this.snapshot=s;if(persist)await this.atomic('state.json',s); }
  mutate(fn) { this._current ??=Promise.resolve(this.snapshot);const base=this._current;const job=base.then(async()=>{ const next=structuredClone(await base);const out=await fn(next,this);if(out===false)return next;await this.save(next);return out===undefined?next:out; });this._current=job.then(()=>this.snapshot,()=>this.snapshot);this.queue=this._current.catch(()=>{});return job; }
  async flush() { await this.queue; }
  async lockFor(file,fn) { const lock=path.join(this.dir,file+'.lock');await mkdir(path.dirname(lock),{recursive:true});
    for(let i=0;i<3;i++){ let handle;try{handle=await open(lock,'wx',0o600);await handle.writeFile(String(process.pid));await handle.close();handle=null;try{return await fn();}finally{await rm(lock,{force:true});}}catch(e){if(handle){await handle.close().catch(()=>{});}if(e.code!=='EEXIST')throw e;const old=Date.now()-(await stat(lock).catch(()=>null))?.mtimeMs;if(old>600000||i===2)throw new HttpError(409,'操作正在进行，请稍后再试');await rm(lock,{force:true});} } throw new HttpError(409,'操作正在进行，请稍后再试'); }
  async credentials(uid) { const a=await this.read('accounts/'+uid+'.json',null);if(!a)return null;return {...a,...(a.sealed?this.vault.open(a.sealed):{accessToken:'',refreshToken:''})}; }
  async saveAccount(a) { const dir=path.join(this.dir,'accounts');await mkdir(dir,{recursive:true,mode:0o700});const {accessToken,refreshToken,refreshExpiresAt,sealed,...meta}=a;await this.atomic('accounts/'+a.uid+'.json',{...meta,sealed:this.vault.seal({accessToken,refreshToken,refreshExpiresAt,...a.extra?{extra:a.extra}:{}})});return {...meta,accessToken,refreshToken,refreshExpiresAt}; }
  async replaceAccount(credential) { const old=await this.credentials(credential.uid);if(!old)throw new HttpError(401,'账号已移除，请重新登录');const next={...old,...credential};await this.mutate(async(s,st)=>{await st.saveAccount(next);for(const a of s.accounts)if(a.uid===next.uid){a.expiresAt=next.expiresAt;a.status=a.status==='expired'?'idle':a.status;a.lastError='';a.lastErrorCode='';}});return next; }
  publicAccount(a,selected=false,session=Boolean(a.refreshToken)) { const cooling=a.cooldownUntil>Date.now()?'cooling':a.status||'idle';return { id:a.uid,alias:a.alias||'',name:maskName(a.alias||a.nickname||a.uin),...(a.alias?{upstreamName:maskName(a.nickname||a.uin)}:{}),region:a.region,domain:a.domain,enterprise:Boolean(a.enterpriseId),enabled:a.enabled!==false,poolDisabled:Boolean(a.poolDisabled),inPool:a.enabled!==false&&!a.poolDisabled,selected,status:cooling,statusMessage:a.statusMessage||'',expiresAt:a.expiresAt||0,lastCheckedAt:a.lastCheckedAt||0,lastUsedAt:a.lastUsedAt||0,lastError:a.lastError||'',cooldownUntil:a.cooldownUntil||0,requests:a.requests||0,failures:a.failures||0,checkin:a.checkin||null,credit:a.credit||null,session:Boolean(session),version:a.version||1 }; }
  async publicState() {
    const s=this.snapshot;
    // Session tokens live encrypted in accounts/*.json, never in state.json's
    // account metadata. Report availability without exposing any credential.
    const accounts=await Promise.all(s.accounts.map(async a=>{
      let session=Boolean(a.refreshToken);
      if(!session){try{session=Boolean((await this.credentials(a.uid))?.refreshToken);}catch{}}
      return this.publicAccount(a,a.uid===s.selected,session);
    }));
    return { schema:s.schema,pool:s.pool,checkin:s.checkin,lastCheckinDay:s.lastCheckinDay||'',accounts,keys:s.keys.map(k=>({id:k.id,name:k.name,prefix:k.token.slice(0,11)+'…',enabled:k.enabled,createdAt:k.createdAt,lastUsedAt:k.lastUsedAt||0})),models:s.models,mediaModels:s.mediaModels||null,usage:s.usage,permissions:s.permissions,search:s.search,poolAccounts:s.poolAccounts||{},checkinHistory:s.checkinHistory||[],diagnostics:s.diagnostics||[] }; }
}
export function randomBytesHex(n){return randomBytes(n).toString('hex');}
