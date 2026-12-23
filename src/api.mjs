import http from 'node:http';import { bearer, unauthorized } from './auth.mjs';
import { HttpError } from './store.mjs';import { cleanError } from './upstream.mjs';
import { anthropicRequest, responsesRequest, readBody, errorResponse, Relay } from './relay.mjs';
export const createApi=async({hub,cors=()=>false,log})=>{
  const relay=new Relay(hub,undefined,log);
  return http.createServer(async(req,res)=>{
    
    res.json=(status,value)=>{if(res.writableEnded)return;const content=JSON.stringify(value);const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};res.writeHead(status,{...headers,'Content-Length':String(Buffer.byteLength(content))});res.end(req.wbLocal?Buffer.from(content):content);};
    let kind='error';
    try{
      const url=new URL(req.url,'http://localhost');
      const path=url.pathname.replace(/\/+$/,'')||'/';/* keep-alive supported; client close is the stream abort signal */
      if(cors(req)){const origin=req.headers.origin;if(origin)res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type, X-API-Key, Anthropic-Version, Anthropic-Beta, X-Stainless-OS, X-Stainless-Arch, X-Stainless-Runtime, X-Stainless-Runtime-Version, X-Stainless-Package-Version, X-Stainless-Lang, X-Stainless-Retry-Count, X-Stainless-Timeout');res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}}
      kind=url.pathname.startsWith('/v1/chat/completions')?'chat':url.pathname.startsWith('/v1/messages')?'messages':url.pathname.startsWith('/v1/responses')?'responses':'error';
      if(path==='/v1'){if(!hub.store||!bearer(req,hub.store)){unauthorized(res);return;}return res.json(200,{object:'api_discovery',protocols:['openai-chat','openai-responses','anthropic-messages'],endpoints:['/v1/chat/completions','/v1/responses','/v1/messages'],optional:['/v1/web/search','/v1/media/models','/v1/images/generations','/v1/images/edits','/v1/videos/generations','/plugins/diagnostics']});}
      if(path==='/'){if(!hub.store||!bearer(req,hub.store)){unauthorized(res);return;}return res.json(200,{status:'ok',body:{ok:true,service:'wb2api',protocols:['openai-chat','openai-responses','anthropic-messages']}});}
      if(['/models','/v1/models'].includes(path)){
        if(!['GET','HEAD'].includes(req.method)){res.setHeader('Allow','GET, HEAD, OPTIONS');throw new HttpError(405,'请使用 GET');}
        if(!hub.store||!bearer(req,hub.store)){unauthorized(res);return;}
        const groups=new Map();
        for(const a of hub.store.snapshot.accounts.filter(a=>a.enabled!==false&&!a.poolDisabled)){
          const active=a.uid===hub.store.snapshot.selected;
          for(const id of hub.store.snapshot.models[a.uid]?.selected||[])groups.set(id,(groups.get(id)||0)+(active?'selected':'available'));
        }
        const data=[...groups].sort(([a,as],[b,bs])=>bs-as||(bs===2?-1:as===2?1:0)||a.localeCompare(b)).map(([id])=>({id,object:'model',created:0,owned_by:'wb2api'}));
        if(req.method==='HEAD'){res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Content-Length':String(Buffer.byteLength(JSON.stringify({object:'list',data}))),'Cache-Control':'no-store'});res.end();}
        else res.json(200,{object:'list',data});
        return;
      }
      if(req.method!=='POST'){res.setHeader?.('Allow','POST, OPTIONS');throw new HttpError(405,'请使用 POST');}
      if(!['/chat/completions','/v1/chat/completions','/v1/messages','/messages','/v1/responses','/responses'].includes(url.pathname))throw new HttpError(404,'接口不存在');
      if(!hub.store||!bearer(req,hub.store)){unauthorized(res,kind);return;}
      const input=await readBody(req);if(typeof input.model!=='string'||!input.model.trim())throw new HttpError(400,'必须有 model');if(kind==='chat'&&!Array.isArray(input.messages))throw new HttpError(400,'messages 必须是数组');let converted;
      if(kind==='messages')converted=await anthropicRequest(input);else if(kind==='responses')converted=responsesRequest(input);else{converted=input;}
      const abort=new AbortController();
      const stop=()=>{if(!res.writableEnded&&!res.destroyed)abort.abort(new HttpError(499,'客户端断开连接'));};res.once('close',stop);req.once('aborted',stop);
      try{await relay.run(converted,res,kind,abort.signal);}finally{res.off('close',stop);req.off('aborted',stop);}
    }catch(e){
      if(!res.headersSent){res.statusCode=e?.status||500;res.json(res.statusCode,{error:{type:kind==='error'?'invalid_request_error':kind,message:e?.status?cleanError(e.message).message:'请求处理失败'}});}
      if(!e?.status)log?.warn?.('api',e?.message||String(e));errorResponse(res,e,kind);}
  });
};
