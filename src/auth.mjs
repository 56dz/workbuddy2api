import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './store.mjs';
const digest=x=>createHash('sha256').update(String(x)).digest();
const same=(a,b)=>timingSafeEqual(digest(a),digest(b));
export function validKey(req,store){const text=req.headers.authorization||'';const token=text.startsWith('Bearer ')?text.slice(7).trim():text.startsWith('Token ')?text.slice(6).trim():req.headers['x-api-key'];if(typeof token!=='string'||!token)return null;const h=digest(token);return store.snapshot.keys.find(k=>k.enabled!==false&&timingSafeEqual(Buffer.from(k.digest,'hex'),h))||null;}
export function bearer(req,store){return !!validKey(req,store);}
export function unauthorized(res,kind=''){res.writeHead(401,{'Content-Type':'application/json; charset=utf-8','WWW-Authenticate':'Bearer realm="wb2api"','Cache-Control':'no-store'});res.end(JSON.stringify(kind==='anthropic'?{type:'error',error:{type:'authentication_error',message:'请提供有效的网关令牌'}}:{error:{type:'authentication_error',message:'请提供有效的网关令牌'}}));}
export function makeKey(name='Windows'){const token='wb-'+randomBytes(24).toString('hex');return {id:randomBytes(6).toString('hex'),name:String(name).trim().slice(0,60)||'API Key',token,digest:digest(token).toString('hex'),enabled:true,createdAt:Date.now()};}
export function cookie(req,name){for(const part of String(req.headers.cookie||'').split(';')){const i=part.indexOf('=');if(i<0)continue;if(part.slice(0,i).trim()===name){try{return decodeURIComponent(part.slice(i+1).trim());}catch{return '';}}}return '';}
export function checkBasic(req,password){const h=req.headers.authorization||'';if(!h.startsWith('Basic '))return false;let decoded;try{decoded=Buffer.from(h.slice(6),'base64').toString('utf8');}catch{return false;}const i=decoded.indexOf(':');return i>=0&&same(decoded.slice(i+1),password);}
const cookies=(res,key,value,opts)=>res.setHeader('Set-Cookie',[...(res.getHeader('set-cookie')||[]),`${key}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; ${opts}`]);
export function createSession(store){const value=randomBytes(32).toString('base64url'),key=digest(value).toString('hex'),expiresAt=Date.now()+12*3600*1000;return {value,key,expiresAt};}
export function session(req){const s=cookie(req,'wb_session');return s;}