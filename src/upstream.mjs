import { createHash } from 'node:crypto';
import { HttpError, clamp } from './store.mjs';
const UA = 'CLI/2.63.2 CodeBuddy/2.63.2';
const APP_UA = 'WorkBuddy/5.8.3';
const PRODUCT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0';
const CN = 'https://copilot.tencent.com', GLOBAL = 'https://www.workbuddy.ai', BILLING_CN = 'https://www.codebuddy.cn';
export const regionOf = domain => /(^|\.)(workbuddy\.ai|codebuddy\.ai)$/i.test(String(domain || '').trim()) ? 'global' : 'cn';
export const chatBase = c => c.extra?.base ? `${c.extra.base}`.replace(/\/+$/, '') : c.base ? `${c.base}`.replace(/\/+$/, '') : regionOf(c.domain) === 'global' ? GLOBAL : CN;
export const billingBase = c => regionOf(c.domain) === 'global' ? chatBase(c) : BILLING_CN;
export const displayDomain = domain => regionOf(domain) === 'global' ? (/(^|\.)codebuddy\.ai$/i.test(domain) ? 'codebuddy.ai' : 'workbuddy.ai') : 'codebuddy.cn';
const authHost = domain => regionOf(domain) === 'global' ? (/(^|\.)codebuddy\.ai$/i.test(domain) ? 'https://www.codebuddy.ai' : GLOBAL) : BILLING_CN;
const txt = v => typeof v === 'string' ? v : '';
const obj = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export function decodeJwt(token) { try { return obj(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))); } catch { return {}; } }
const loginStr = value => typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
function loginExpiry(source, absoluteKeys, ttlKeys) {
  for (const key of absoluteKeys) {
    const value = source[key];
    if ((typeof value !== 'string' && typeof value !== 'number') || (typeof value === 'string' && !value.trim())) continue;
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
  }
  for (const key of ttlKeys) {
    const n = Number(source[key]);
    if (Number.isFinite(n) && n > 0) return Date.now() + n * 1000;
  }
  return undefined;
}
export function cleanError(input, status = 0) {
  const s = String(input || '').replace(/Bearer\s+\S+|eyJ[\w-]{12,}\.[\w-]+\.[\w-]+/g, '[redacted]').replace(/\s+/g, ' ').slice(0, 480);
  let parsed = null; try { parsed = JSON.parse(s); } catch {}
  const code = parsed?.code; const gate = [401,403].includes(status) && /openresty|apisix|authorization required/i.test(s); const isAuth = status === 401 || (!gate&&status === 403) || [401,1001,11113,11114].includes(code);
  const isRate = status === 429; const isCredit = [402,11127,11129].includes(status === 402 ? 402 : code);
  return { message: parsed ? txt(parsed.displayMsg || parsed.displayTips || parsed.msg || parsed.error?.message || parsed.message) || '上游拒绝了请求' : s || `HTTP ${status}`, code, auth: isAuth, gateway: gate, transient: [408,429,502,503,504].includes(status) || !status, rate: isRate, credit: isCredit };
}
export function modelFrom(raw) {
  const r = obj(raw); const id = txt(r.id || r.modelId || r.model); if (!id) return null;
  const vision = r.multimodal === true || r.supportsVision === true || r.vision === true || (Array.isArray(r.inputModalities) && r.inputModalities.includes('image')) || ['hy4-preview','hy4std','gpt-5.5','gpt-5.4','glm-5.2'].some(m => id.includes(m));
  return { id, name: txt(r.name) || id, description: txt(r.description) || '', owner: txt(r.owned_by || r.provider) || 'workbuddy', context: Number(r.maxInputTokens || r.maxContextTokens || r.contextWindow || 128000), maxOutput: Number(r.maxOutputTokens || r.max_tokens || r.maxOutputLength || 16384), vision: Boolean(vision), reasoning: r.reasoning === true || r.supportsReasoning === true || r.thinking === true, disabled: r.disabled === true, status: txt(r.status) || 'available', created: Number(r.created || r.createdAt) > 1e12 ? Number(r.createdAt)/1000 : Number(r.created || r.createdAt || 1735689600) || 1735689600 };
}
export function parseCatalog(data, retain = []) {
  const map = new Map(); for (const raw of Array.isArray(data?.models) ? data.models : []) { const m = modelFrom(raw); if (m) map.set(m.id, m); }
  const cli = (Array.isArray(data?.agents) ? data.agents : []).find(a => a?.name === 'cli' && Array.isArray(a.models));
  const ids = cli?.models?.length ? cli.models : [...map.keys()];
  const routers = new Set(['auto','default-model','fast-model','primary-model','balanced-model','reasoning-model']);
  const found = [...new Set([...ids, ...retain])].filter(id => typeof id === 'string' && !routers.has(id) && map.has(id) && !map.get(id).disabled).map(id => map.get(id));
  return found;
}
export function extractEnvelope(raw, status) {
  if (!status || status >= 400) throw new HttpError(status >= 500 || !status ? 503 : status, cleanError(raw, status).message);
  const doc = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (doc && typeof doc.code !== 'undefined' && ![0,200].includes(doc.code)) throw new HttpError(doc.code === 401 ? 401 : status || 400, cleanError(doc).message);
  return doc?.data ?? doc?.Response?.Data ?? doc?.Response ?? doc ?? {};
}
import http from 'node:http';
import tls from 'node:tls';
async function withProxy(proxy) {
  // An HTTP forward proxy for CONNECT tunnels, without requiring the latest Node/undici.
  if (!proxy) return undefined;
  const url = new URL(proxy); if (url.protocol !== 'http:') throw new HttpError(400, '代理地址仅支持 http://');
  const dispatcher = {
    dispatch(opts, handler) {
      if (typeof handler !== 'object') throw new TypeError('Unsupported HTTP transport');
      const target = new URL(opts.origin); let active; let aborted = false;
      const done = err => { if (aborted) return; aborted = true; opts.signal?.removeEventListener('abort', cancel); handler.onError?.(err || new Error('Aborted')); };
      const cancel = () => { active?.destroy(); done(new Error('Aborted')); }; opts.signal?.addEventListener('abort', cancel, { once:true });
      const tunnel = http.request({ host:url.hostname, port:url.port || 80, method:'CONNECT', path:`${target.hostname}:${target.port || 443}`, headers:url.username ? { 'Proxy-Authorization':'Basic ' + Buffer.from(decodeURIComponent(url.username)+':'+decodeURIComponent(url.password)).toString('base64') } : {} });
      active = tunnel;
      tunnel.on('connect', (res, socket) => { if (res.statusCode !== 200) { socket.destroy(); done(new Error('代理隧道失败')); return; }
        const upstream = tls.connect({ socket, servername:target.hostname, ALPNProtocols:['http/1.1'] });
        active = upstream; const req = http.request({ host:target.hostname, path:opts.path, method:opts.method, headers:opts.headers, createConnection:() => upstream });
        req.on('response', res => { const raw = { statusCode:res.statusCode, statusMessage:res.statusMessage, headers:res.headers, rawHeaders:res.rawHeaders, statusText:res.statusMessage, opaque:null, body:null };
          if (typeof handler === 'function') {
            void handler({ ...raw, statusCode:100, body:null });
            res.on('data', chunk => { if (!aborted) handler({ ...raw, body:chunk, statusCode:null, statusText:'', bodyUsed:false }); });
            const complete = () => { if (!aborted) { aborted=true; handler({ ...raw, statusCode:res.statusCode, body:Buffer.alloc(0), bodyUsed:false }); } }; res.on('end', complete); res.on('error', complete); res.on('aborted', complete);
          } else {
            const resume = err => res.resume(err); if (handler.onConnect) handler.onConnect(resume);
            if (handler.onHeaders && handler.onHeaders(res.statusCode,res.rawHeaders,resume,res.statusMessage) === false) { res.pause(); return; }
            res.on('data', chunk => { if (!aborted) handler.onData?.(chunk); });
            const complete = () => { if (!aborted) { aborted=true; handler.onComplete?.(); handler.onComplete?.(null); } }; res.on('end', complete); res.on('error', complete); res.on('aborted', complete); handler.onResponseStarted?.();
          }
        }); req.on('error', done); opts.body && req.write(opts.body); req.end(); });
      tunnel.on('error', done); tunnel.end(); return aborted;
    }
  }; return { value: dispatcher };
}
const tokenMutex = new Map();
export class WorkBuddy {
  constructor(store, fetchImpl = fetch) { this.store = store; this.fetch = fetchImpl; this.tokens = new Map(); this.searchLocks=new Set(); this.transport={fetch:async (url,init)=>{
    const c=this.find(init?.headers?.Authorization?.slice(7));const path=new URL(url).pathname;if(!c||!/^\/agenttool\/v1\//.test(path))throw new Error('Unexpected search gateway');const base=regionOf(c.domain)==='global'?chatBase(c):CN;if(url!==base+path)throw new Error('Unexpected billing gateway');const h=this.common(c,'billing');delete h['X-Requested-With'];delete h.Origin;delete h.Referer;h['Accept']=init.headers.Accept||'application/json';if(init.headers['Content-Type'])h['Content-Type']=init.headers['Content-Type'];if(init.headers.Accept)h['Accept']=init.headers.Accept;return fetchImpl(url,{...init,headers:h});
  }}; }
  find(token){const s=this.store.snapshot;return s.accounts.find(a=>token&&this.creds(a).accessToken===token&&a.enabled!==false&&!a.poolDisabled)||s.accounts.find(a=>token&&this.creds(a).accessToken===token)||null;}
  creds(a) {
    const extra = a.extra || {};
    return { uid: a.uid, accessToken: a.accessToken, refreshToken: a.refreshToken, enterpriseId: txt(a.enterpriseId || extra.enterpriseId), domain: a.domain || '', base: extra.base || '', tenantId: txt(a.tenantId || extra.tenantId), userAgent: extra.userAgent || '', accountType: a.accountType || extra.accountType || '' };
  }
  common(c, kind) {
    const domain = displayDomain(c.domain);
    const main = kind === 'refresh' ? chatBase(c) : c.base || billingBase(c);
    const h = { Authorization: `Bearer ${c.accessToken}`, Accept: 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest', Origin: main, Referer: main + '/', 'User-Agent': kind === 'billing' ? APP_UA : UA };
    if (c.userAgent) h['User-Agent'] = c.userAgent;
    if (kind !== 'refresh') { h['X-CodeBuddy-Request'] = '1'; h['Accept-Language'] = regionOf(c.domain) === 'global' ? 'en-US,en;q=0.9' : 'zh-CN,zh;q=0.9'; }
    const id = (kind === 'chat' || kind === 'billing') ? (globalThis.crypto.randomUUID()) : undefined;
    if (regionOf(c.domain) === 'global') { h['X-Domain'] = c.domain; } else if (kind === 'chat') h['X-No-Department-Info'] = '1';
    if (c.uid) h['X-User-Id'] = c.uid; else if (kind === 'chat') h['X-No-User-Id'] = '1';
    if (c.enterpriseId) { h['X-Enterprise-Id'] = c.enterpriseId; if (kind !== 'chat') h['X-Tenant-Id'] = c.tenantId || c.enterpriseId; } else if (kind === 'chat') h['X-No-Enterprise-Id'] = '1';
    if (kind === 'chat') {
      const salt = this.store.snapshot.deviceSalt; const derive = purpose => createHash('sha256').update(`wb2api/device/v1\0${salt}\0${purpose}\0${c.uid}`, 'utf8').digest('hex').slice(0,36);
      Object.assign(h, { 'X-IDE-Type': 'WorkBuddy', 'X-IDE-Name': 'WorkBuddy', 'X-IDE-Version': '5.8.3', 'X-Product': 'WorkBuddy', 'X-Agent-Purpose': 'conversation', 'X-Private-Data': this.store.snapshot.devicePrivateData === false ? 'false' : 'true', 'X-Machine-ID': derive('machine'), 'X-Session-ID': derive('session') });
      h['X-Conversation-ID'] = id; h['X-Conversation-Request-ID'] = id; h['X-Conversation-Message-ID'] = id; h['X-Root-Request-ID'] = id;
    }
    return h;
  }
  async raw(c, url, { kind = 'read', method = 'GET', body, signal, timeoutMs = 45000, headers = {} } = {}) {
    let response; const request = { method, headers: { ...this.common(c, kind), ...headers }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) { request.headers['Content-Type'] = 'application/json'; request.body = JSON.stringify(body); }
    const dispatcher = withProxy(this.store.snapshot.pool.proxy); if (dispatcher) { await dispatcher; request.dispatcher = dispatcher.value; }
    try { response = await this.fetch(url, request); } catch (e) { throw new HttpError(signal?.aborted ? 499 : e.name === 'TimeoutError' ? 504 : 503, signal?.aborted ? '请求已取消' : e.name === 'TimeoutError' ? '等待上游超时' : '无法连接 WorkBuddy'); }
    return response;
  }
  async envelope(response) { const raw = await response.text(); let doc; try { doc = JSON.parse(raw); } catch { throw new HttpError(response.ok ? 502 : response.status || 502, cleanError(raw, response.ok ? 502 : response.status).message); } return extractEnvelope(doc, response.status); }
  async refresh(a, signal) {
    if (tokenMutex.has(a.uid)) return tokenMutex.get(a.uid);
    const pending = (async () => { try {
      const fresh = await this.store.credentials(a.uid); if (!fresh || !fresh.refreshToken) throw new HttpError(401, '需要重新扫码登录');
      if (fresh.refreshExpiresAt && fresh.refreshExpiresAt < Date.now()) throw new HttpError(401, '登录已过期，请重新扫码');
      const c = this.creds(fresh);
      const r = await this.raw(c, chatBase(c) + '/v2/plugin/auth/token/refresh', { kind: 'refresh', method: 'POST', timeoutMs: 30000, signal, headers: { 'X-Refresh-Token': c.refreshToken, 'X-Auth-Refresh-Source': 'workbuddy', ...(c.enterpriseId ? { 'X-Enterprise-Id': c.enterpriseId } : {}) } });
      const data = await this.envelope(r); if (!txt(data.accessToken)) throw new HttpError(401, '刷新令牌未返回新的访问令牌');
      const now = Date.now(); const updated = await this.store.mutate(async (s, st) => {
        const current = await st.credentials(a.uid); if (!current) return null;
        const next = { ...current, accessToken: data.accessToken, refreshToken: txt(data.refreshToken) || current.refreshToken, refreshExpiresAt: Number(data.refreshExpiresIn) > 0 ? now + Number(data.refreshExpiresIn)*1000 : current.refreshExpiresAt, expiresAt: Number(data.expiresIn) > 0 ? now + Number(data.expiresIn)*1000 : now + 300000, domain: txt(data.domain) || current.domain, status: 'idle', statusMessage: '', lastError: '', version: (current.version || 1) + 1 };
        await st.saveAccount(next); const entry = s.accounts.find(x => x.uid === a.uid); if (entry) Object.assign(entry, { domain: next.domain, expiresAt: next.expiresAt, status: 'idle', statusMessage: '', lastError: '', version: next.version }); return next;
      });
      if (!updated) throw new HttpError(401, '账号已移除'); this.tokens.set(a.uid, { token: updated.accessToken, at: Date.now() }); return updated;
    } catch (e) { const err = e instanceof HttpError ? e : new HttpError(503, '刷新登录失败'); await this.patch(a.uid, { status: 'expired', lastError: err.message, statusMessage: err.message }); throw new HttpError(401, '登录刷新失败：' + err.message); } })();
    tokenMutex.set(a.uid, pending); try { return await pending; } finally { tokenMutex.delete(a.uid); }
  }
  async fresh(a, signal) {
    if (signal?.aborted) throw new HttpError(499, '请求已取消');
    const rawExpiry = Number(a.expiresAt || decodeJwt(a.accessToken).exp || 0);
    const expiry = rawExpiry > 1e12 ? rawExpiry : rawExpiry * 1000;
    const recent = this.tokens.get(a.uid); const cached = recent?.token && recent.at > Date.now()-45000 ? recent.token : a.accessToken;
    if ((a.expiresAt || expiry || 0) && expiry < Date.now() + 90000) return this.refresh(a,signal);
    if (cached !== a.accessToken) return { ...a, accessToken: cached };
    // A gateway can reject an access token before its advertised expiry; refresh it within the minute budget.
    if (expiry) { try { return { ...a, accessToken: cached }; } catch(e) { throw e; } }
    return { ...a, accessToken: cached };
  }
  async withRetry(a, fn, signal) {
    let c = await this.fresh(a, signal);
    try { return await fn(c); } catch (e) {
      if (signal?.aborted) throw new HttpError(499,'请求已取消');
      if (e instanceof HttpError && e.status === 401 && (e.refreshable || !e.detail)) { c = await this.refresh(a,signal); return fn(c); } throw e;
    }
  }
  async patch(uid, fields) { await this.store.mutate(s => { const a = s.accounts.find(x => x.uid === uid); if (a) Object.assign(a, fields); }); }
  async catalog(a, signal, retain = []) {
    const global = regionOf(a.domain) === 'global';
    const get = async (c, path, headers) => {const r=await this.raw(c,chatBase(c)+path,{signal,headers,timeoutMs:20000});return this.envelope(r);};
    const want = (data, more = []) => { const out = parseCatalog(data, [...retain, ...more]); if (!out.length) throw new HttpError(502, '该账号没有返回可用的模型'); return out; };
    const merged = frames => { const map = new Map(); for (const m of frames.flat()) if (!map.has(m.id)) map.set(m.id,m); return [...map.values()]; };
    return this.withRetry(a, async c => {
      if (global) {
        const read = async ua => { const data = await get(c, '/v3/config', { 'X-Product':'SaaS', 'User-Agent':ua }); return want(data); };
        try { const first = await read(UA); try { return { models: merged([first, await read(APP_UA)]), complete: true }; } catch (e) { if (signal?.aborted) throw e; return { models: first, complete: false, note: '桌面端目录暂不可用，已显示命令行可用模型' }; } }
        catch (e) { if (signal?.aborted) throw e; return { models: await read(APP_UA), complete: false, note: '命令行目录暂不可用，桌面端部分模型可能缺失' }; }
      }
      let primary; try { primary = want(await get(c, '/v3/config', { 'User-Agent': PRODUCT_UA })); } catch (e) {
        if (signal?.aborted) throw e;
        return { models: want(await get(c, '/v2/enterprises/personal/models', { 'User-Agent': UA })), complete: false, note: '旧版模型目录' };
      }
      try { const more = await get(c, '/v3/config', { 'User-Agent': APP_UA }); return { models: merged([primary, want(more)]), complete: true }; } catch (e) {
        if (signal?.aborted) throw e; return { models: primary, complete: false, note: '部分桌面端模型暂不可用，已显示当前目录' };
      }
    }, signal);
  }
  async billing(a, path, signal, method = 'POST') {
    return this.withRetry(a, async c => this.envelope(await this.raw(c, billingBase(c) + path, { kind: 'billing', method, body: method === 'POST' ? {} : undefined, signal, timeoutMs: 25000 })), signal);
  }
  async checkin(a, manual = false) {
    // Maintenance operations are serialized per account, even across automatic/manual triggers.
    return this.store.lockFor(`checkin-${a.uid}`, async () => {
      try {
        const status = await this.billing(a, '/v2/billing/meter/checkin-activity-status');
        if (status.active === false) { const failed = { day: '', checked: false, result: 'unsupported', message: '当前账号未开通签到' }; await this.patch(a.uid, { checkin: { ...failed, at: Date.now() }, lastCheckedAt: Date.now() }); return failed; }
        if (status.today_checked_in === true) { const done = { day: '', checked: true, result: 'already', message: '今日已签到', credit: Number(status.today_credit)||0, streak: Number(status.streak_days)||0 }; await this.patch(a.uid, { checkin: { ...done, at: Date.now() }, statusMessage: '' }); return done; }
        const claim = await this.billing(a, '/v2/billing/meter/daily-checkin');
        const done = { day: '', checked: true, result: 'claimed', message: '签到成功', credit: Number(claim.credit)||0, streak: Number(claim.streak_days)||0 };
        await this.patch(a.uid, { checkin: { ...done, at: Date.now() } }); return done;
      } catch (e) { await this.patch(a.uid, { checkin: { checked: false, result: 'failed', message: '签到请求失败', at: Date.now() } }); if (manual) throw new HttpError(e.status||503,'签到请求失败'); return { checked: false, result: 'failed', message: '签到请求失败' }; }
    });
  }
  async credits(a) {
    // Parse the same resource and enterprise shapes as the plugin; do not sum
    // packages with non-credit units or expired balances into a fake total.
    const c=this.creds(a),now=Date.now(),num=x=>typeof x==='number'&&Number.isFinite(x)?x:0,instant=x=>typeof x==='number'&&x>1e11?x:typeof x==='string'&&!Number.isNaN(Date.parse(x))?Date.parse(x):undefined;
    let packages=[],total=0,expiringSoon=0;
    if(c.enterpriseId){const raw=await this.billing(a,'/billing/meter/get-enterprise-user-usage'),d=obj(raw?.Data&&typeof raw.Data==='object'?raw.Data:raw);if(typeof d.limitNum!=='number'||!Number.isFinite(d.limitNum)||typeof d.credit!=='number'||!Number.isFinite(d.credit))throw new HttpError(502,'企业积分响应格式无效');total=Math.max(0,d.limitNum-d.credit);const reset=instant(d.cycleResetTime);packages=[{name:'企业积分',remain:total,size:d.limitNum,monthly:true,...(reset?{refreshAtMs:reset}:{})}];}
    else {const raw=await this.billing(a,'/v2/billing/meter/get-user-resource'),inner=obj(obj(obj(raw.Response).Data));const accounts=Array.isArray(inner.Accounts)?inner.Accounts:null;if(!accounts)throw new HttpError(502,'积分响应格式无效');
      for(const x of accounts){if(!obj(x))continue;const u=txt(x.CapacityUnit).trim().toLowerCase(),sub=txt(x.SubProductCode).toLowerCase();if(u?!/^credits?$/.test(u):!sub.includes('resource_points'))continue;const precise=k=>{const v=x[k+'Precise'];return typeof v==='number'&&Number.isFinite(v)?v:typeof v==='string'&&v.trim()&&Number.isFinite(Number(v))?Number(v):num(x[k]);};const monthly=x.CapacityType===4,size=precise('CycleCapacitySize')||precise('CapacitySize'),remain=Math.max(0,precise('CycleCapacityRemain')||precise('CapacityRemain')),cycle=instant(x.CycleEndTime),expire=monthly?undefined:instant(x.ExpiredTime)??cycle;if(!monthly&&(remain<=0||expire&&expire<=now))continue;total+=remain;if(expire){if(expire-now<=30*86400000)expiringSoon+=remain;}packages.push({name:txt(x.PackageName)||'未命名套餐',remain,size,monthly,...(monthly&&cycle?{refreshAtMs:cycle+1000}:{}),...(expire?{expiresAtMs:expire}:{})});}}
    const result={total,packages,expiringSoon,updatedAt:now};await this.patch(a.uid,{credit:result});return result;
  }
  async benefits(a,signal) {
    const results=await Promise.all(['compensation','gift'].map(async kind=>{
      try{const raw=await this.withRetry(a,async c=>this.envelope(await this.raw(c,billingBase(c)+(kind==='compensation'?'/billing/meter/compensation-status':'/billing/meter/check-gift-claimed'),{kind:'billing',method:'POST',body:{},timeoutMs:25000,signal})),signal);const x=obj(raw),at=k=>typeof x[k]==='string'&&!Number.isNaN(Date.parse(x[k].replace(' ','T')))?Date.parse(x[k].replace(' ','T')):undefined;return {kind,active:x.active===true,claimed:x.claimed===true,credit:typeof x.credit_num==='number'?x.credit_num:0,...(at('start_time')?{startsAt:at('start_time')}:{}),...(at('end_time')?{endsAt:at('end_time')}:{}),...(at('claimed_at')?{claimedAt:at('claimed_at')}:{})};}catch(e){if(signal?.aborted)throw e;return {kind,error:cleanError(e.message).message};}
    }));return {benefits:results};
  }
  async claimBenefit(a,kind,signal) {
    if(!['compensation','gift'].includes(kind))throw new HttpError(400,'不支持的权益类型');
    return this.store.lockFor('checkin-'+a.uid,async()=>{const current=await this.benefits(a,signal),benefit=current.benefits.find(x=>x.kind===kind);if(!benefit||benefit.error)throw new HttpError(502,'未能确认该权益状态，未领取');if(!benefit.active)throw new HttpError(400,'当前未开放该权益');if(benefit.claimed)return {result:'already',...benefit};await this.withRetry(a,async c=>this.envelope(await this.raw(c,billingBase(c)+(kind==='compensation'?'/billing/meter/claim-compensation':'/billing/meter/claim-gift'),{kind:'billing',method:'POST',body:{},timeoutMs:25000,signal})),signal);const after=await this.benefits(a,signal);return {result:'claimed',kind,...after.benefits.find(x=>x.kind===kind)};});
  }
  async mediaModels(a,signal) {
    const global=regionOf(a.domain)==='global',path='/v3/config',headers={'X-Product':'SaaS','User-Agent':global?'WorkBuddy/5.8.3':PRODUCT_UA};
    const read=async c=>{const d=await this.envelope(await this.raw(c,chatBase(c)+path,{signal,headers,timeoutMs:25000}));if(!Array.isArray(d?.models))throw new HttpError(502,'媒体目录响应格式无效');return d.models;};
    let list;try{list=await this.withRetry(a,read,signal);}catch(e){if(global||signal?.aborted)throw e;list=await this.withRetry(a,async c=>{const d=await this.envelope(await this.raw(c,chatBase(c)+'/v2/enterprises/personal/models',{signal,headers,timeoutMs:25000}));if(!Array.isArray(d?.models))throw new HttpError(502,'媒体目录响应格式无效');return d.models;},signal);}
    const tags=['text-to-image','image-to-image','text-to-video','image-to-video'],seen=new Set(),models=[];
    for(const x of list){if(!obj(x)||typeof x.id!=='string'||!x.id||seen.has(x.id)||!Array.isArray(x.tags)||!x.tags.some(t=>tags.includes(t)))continue;seen.add(x.id);const v=obj(x.videoGeneration);models.push({id:x.id,name:txt(x.name)||x.id,tags:x.tags.filter(t=>tags.includes(t)),...(Object.keys(v).length?{videoGeneration:v}:{})});}
    return models;
  }
  async media(a,request,signal){
    const {path,body,timeoutMs=180000}=request;
    return this.store.lockFor('account-'+a.uid,async()=>{
      const c=await this.fresh(a,signal);
      return this.withRetry(c,async before=>{
        const headers=this.common(before,'billing');headers['User-Agent']=UA;headers['X-Requested-With']='XMLHttpRequest';
        const r=await this.raw(before,chatBase(before)+path,{kind:'chat',method:'POST',body,headers,signal,timeoutMs});
        const raw=await r.text();if(!r.ok){const err=cleanError(raw,r.status);throw Object.assign(new HttpError(r.status===401?401:r.status>=500?502:r.status,err.message),{refreshable:r.status===401});}let d;try{d=JSON.parse(raw);}catch{throw new HttpError(502,'媒体上游返回非 JSON');}if(d?.code!==undefined&&d.code!==0)throw Object.assign(new HttpError(502,cleanError(raw).message),{code:d.code,transient:false});if(!obj(d?.data))throw new HttpError(502,'媒体上游响应格式无效');return d.data;
      },signal);
    });
  }
  async profile(token, login, domain) {
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (domain) headers['X-Domain'] = domain;
    // The current profile endpoint takes precedence over the legacy one. An
    // empty 12151 envelope is not an identity; keep looking instead of saving
    // an account that cannot be told apart from the next login.
    for (const suffix of ['/account', '/login/account']) {
      try {
        const r = await this.fetch(login.base + '/v2/plugin' + suffix, { method: 'GET', headers, signal: AbortSignal.timeout(30000) });
        if (!r.ok) continue;
        let d; try { d = JSON.parse(await r.text()); } catch { continue; }
        const p = obj(d?.data);
        if (loginStr(p.uid ?? p.Uid ?? p.userId ?? p.UserID)) return p;
      } catch {}
    }
    return {};
  }
  async finishLogin(login) {
    // Polling is deliberately quiet: the browser keeps polling while the user
    // scans, and the server owns the 10-minute expiry. Business/transport
    // errors from a poll are not proof that this authorization has ended.
    let d;
    try {
      const r = await this.fetch(login.base + '/v2/plugin/auth/token?state=' + encodeURIComponent(login.state), {
        headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000)
      });
      d = JSON.parse(await r.text());
    } catch { return null; }
    if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
    const code = typeof d.code === 'number' ? d.code : -1;
    if (code !== 0 && code !== 200) return null;
    const td = obj(d.data);
    const accessToken = loginStr(td.accessToken ?? td.access_token ?? td.AccessToken);
    if (!accessToken) return null;
    const refreshToken = loginStr(td.refreshToken ?? td.refresh_token ?? td.RefreshToken);
    if (!refreshToken) throw new HttpError(502, '授权未返回刷新令牌，请重新登录');
    const tokenDomain = loginStr(td.domain ?? td.Domain);
    const jwt = decodeJwt(accessToken);
    const profile = await this.profile(accessToken, login, tokenDomain);
    const uid = loginStr(profile.uid ?? profile.Uid ?? profile.userId ?? profile.UserID) || loginStr(jwt.sub ?? jwt.Sub);
    if (!uid) throw new HttpError(502, '无法识别登录账号，请稍后重新扫码');
    const domain = tokenDomain || loginStr(profile.domain ?? profile.Domain) || login.domain;
    const nickname = loginStr(profile.nickname ?? profile.NickName ?? profile.ScreenName)
      || loginStr(jwt.nickname ?? jwt.NickName) || loginStr(jwt.preferred_username ?? jwt.preferredUsername ?? jwt.PreferredUsername);
    const uin = loginStr(profile.uin ?? profile.Uin) || loginStr(jwt.uin ?? jwt.Uin);
    const enterpriseId = loginStr(profile.enterpriseId ?? profile.EnterpriseId ?? td.enterpriseId);
    const tenantId = loginStr(profile.tenantId ?? td.tenantId);
    const accountType = loginStr(profile.accountType ?? td.accountType);
    const now = Date.now();
    const expiresAt = loginExpiry(td, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in']) ?? now + 300000;
    const refreshExpiresAt = loginExpiry(td, ['refreshExpiresAt', 'refresh_expires_at'], ['refreshExpiresIn', 'refresh_expires_in']) ?? 0;
    const account = { uid, uin, nickname, enterpriseId, tenantId, domain, region: regionOf(domain), ...(accountType ? { accountType } : {}), ...(login.base !== authHost(domain) ? { extra: { base: login.base } } : {}), accessToken, refreshToken, expiresAt, refreshExpiresAt, createdAt: now, status: 'idle', statusMessage: '', enabled: true, version: 1 };
    await this.store.mutate(async (s, st) => { const old = await st.credentials(uid); if (old) { account.createdAt = old.createdAt; account.alias = old.alias || ''; account.enabled = old.enabled !== false; account.version = (old.version || 1)+1; account.selection = old.selection; account.poolDisabled = old.poolDisabled; } await st.saveAccount(account); s.accounts = [...s.accounts.filter(x => x.uid !== uid), { uid, alias: account.alias, nickname: account.nickname, uin: account.uin, domain, region: account.region, enterpriseId: account.enterpriseId, accountType: account.accountType, expiresAt: account.expiresAt, createdAt: account.createdAt, enabled: account.enabled, selected: old?.selected, selection: old?.selection || [], version: account.version, status: 'idle', statusMessage: '', requests: old?.requests || 0, failures: 0, failuresByModel: old?.failuresByModel || {} }]; if (!s.selected || !s.accounts.some(x => x.uid === s.selected && !x.poolDisabled)) s.selected = uid; });
    return uid;
  }
  async startLogin(domain = 'codebuddy.cn') {
    // Match the official plugin's login session flow: the state is issued and
    // redeemed on the same host, with its standard JSON request headers. Do not
    // attach browser-only model/analytics headers or invent query parameters:
    // the URL returned by the state endpoint is the authorization URL to use.
    const base = /^https?:\/\/(?:www\.)?(?:codebuddy\.ai|workbuddy\.ai)\/?$/i.test(domain) ? domain.replace(/\/$/, '') : authHost(domain);
    const hostname = new URL(base).hostname, global = regionOf(hostname) === 'global';
    const response = await this.fetch(base + '/v2/plugin/auth/state?platform=' + (global ? 'workbuddy-ai' : 'workbuddy'), {
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(30000)
    });
    const data = extractEnvelope(await response.text(), response.status);
    const state = loginStr(data.state ?? data.State);
    if (!state) throw new HttpError(502, 'WorkBuddy 未返回登录会话');
    let url;
    try {
      url = new URL(loginStr(data.authUrl ?? data.auth_url ?? data.url ?? data.Url) || `${base}/login?state=${encodeURIComponent(state)}`);
    } catch { throw new HttpError(502, 'WorkBuddy 返回了无效的授权链接'); }
    if (url.protocol !== 'https:') throw new HttpError(502, 'WorkBuddy 返回了不安全的授权链接');
    return { base, state, domain: displayDomain(hostname), url: url.toString() };
  }
}
