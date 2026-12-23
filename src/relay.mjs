import { Readable } from 'node:stream';
import { HttpError } from './store.mjs';
import { meter, stopReason } from './stream.mjs';
import { formatBuffered } from './respond.mjs';
export async function readBody(req,limit=30*1024*1024){if(req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')throw new HttpError(415,'请求须使用 application/json');if(Number(req.headers['content-length'])>limit)throw new HttpError(413,'请求内容过大');const chunks=[];let count=0;for await(const chunk of req){count+=chunk.length;if(count>limit)throw new HttpError(413,'请求内容过大');chunks.push(chunk);}try{const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!data||typeof data!=='object'||Array.isArray(data))throw new Error();return data;}catch{throw new HttpError(400,'JSON 请求正文无效');}}
const validImage=url=>/^(data:image\/[a-z0-9.+-]+;base64,|https?:\/\/)/i.test(url||'');
const resultText=async(r,onImage)=>{if(typeof r.content==='string')return r.content;if(!Array.isArray(r.content))return JSON.stringify(r.content??'');let text='';for(const p of r.content){if(p.type==='text')text+=p.text||'';else if(p.type==='image'){const im=imageSource(p.source);if(!im)throw new HttpError(400,'工具结果图片无效');onImage(im);}else throw new HttpError(400,'不支持的工具结果类型');}return text||'（仅图片）';};
const imageSource=source=>{const url=source?.type==='base64'?`data:${source.media_type};base64,${source.data}`:source?.url;return validImage(url)?url:null;};
export async function anthropicRequest(input){
  if(!input||typeof input!=='object'||input.model==null||input.model==='')throw new HttpError(400,'必须有 model');
  if(!Array.isArray(input.messages)||!input.messages.length)throw new HttpError(400,'messages 必须是非空数组');
  const system=[];
  if(typeof input.system==='string'){if(input.system)system.push(input.system);}
  else if(Array.isArray(input.system)){
    const text=input.system.filter(x=>x?.type==='text').map(x=>x.text||'').join('\n');
    if(text)system.push(text);
  }
  const messages=[];
  for(const m of input.messages){
    if(!m||typeof m!=='object'||typeof m.role!=='string')throw new HttpError(400,'messages 中每条消息必须包含 role');
    if(m.role==='system'||m.role==='developer'){
      if(typeof m.content==='string'){if(m.content)system.push(m.content);}
      else if(Array.isArray(m.content)){
        const parts=m.content.filter(x=>x?.type==='text').map(x=>x.text||'');
        if(parts.length)system.push(parts.join('\n'));
      }else throw new HttpError(400,'messages 中的系统消息 content 格式无效');
      continue;
    }
    if(m.role==='ctx'||m.role==='msg'){messages.push({...m,role:'user'});continue;}
    if(m.role!=='user'&&m.role!=='assistant')throw new HttpError(400,`messages 角色无效：${m.role}`);
    messages.push(m);
  }
  if(!messages.length)throw new HttpError(400,'messages 至少需要一条用户消息');
  const out=[];
  if(system.length)out.push({role:'system',content:system.join('\n\n')});
  for(const m of messages){
    if(typeof m.content==='string'){out.push({role:m.role,content:m.content});continue;}
    if(!Array.isArray(m.content))throw new HttpError(400,'消息 content 格式无效');
    const images=[],calls=[],results=[];let text='';
    for(const p of m.content){
      if(p?.type==='text')text+=p.text??'';
      else if(p?.type==='image'){
        const url=p.source?.type==='base64'?`data:${p.source.media_type};base64,${p.source.data}`:p.source?.url;
        if(!validImage(url))throw new HttpError(400,'图片必须为 base64 或图片 URL');
        images.push({type:'image_url',image_url:{url}});
      }
      else if(m.role==='assistant'&&p?.type==='tool_use'){
        if(typeof p.name!=='string'||!p.name)throw new HttpError(400,'工具调用缺少名称');
        calls.push({id:String(p.id),type:'function',function:{name:p.name,arguments:JSON.stringify(p.input??{})}});
      }
      else if(m.role==='user'&&p?.type==='tool_result'){
        if(!p.tool_use_id)throw new HttpError(400,'工具结果缺少 tool_use_id');
        const carry=[],content=await resultText(p,url=>carry.push({type:'image_url',image_url:{url}}));
        if(text)throw new HttpError(400,'工具结果须是独立消息的内容');
        results.push({role:'tool',tool_call_id:String(p.tool_use_id),content:content||'（仅图片）',images:carry});
      }
      else if(m.role==='assistant'&&p?.type==='thinking'){/* previous thinking blocks are not replayed as visible answer text */}
      else throw new HttpError(400,`不支持的内容类型：${p?.type??'未知'}`);
      // cache_control only affects the provider's prompt cache. This upstream has
      // no documented cache contract, so accept the hint without forwarding it.
    }
    if(calls.length){
      if(images.length||results.length)throw new HttpError(400,'工具调用和工具结果须分开');
      out.push({role:'assistant',content:text,tool_calls:calls});
    }else if(results.length){
      if(text||images.length)throw new HttpError(400,'工具结果须是独立消息的内容');
      for(const r of results){out.push({role:'tool',tool_call_id:r.tool_call_id,content:r.content});if(r.images.length)out.push({role:'user',content:[{type:'text',text:'工具返回的图片。'},...r.images]});}
    }else out.push({role:m.role,content:images.length?[{type:'text',text},...images]:text});
  }
  const tools=[];
  for(const t of input.tools||[]){
    if(t?.type==='custom')throw new HttpError(400,'暂不支持自定义工具');
    const fn=t?.type==='function'?t.function:t;
    if(!fn?.name)throw new HttpError(400,'工具须包含 name 与 input_schema');
    tools.push({type:'function',function:{name:fn.name,description:fn.description||'',parameters:fn.input_schema??{type:'object',properties:{}}}});
  }
  const req={model:input.model,messages:out,stream:input.stream===true,message_history:input.messages};
  if(tools.length)req.tools=tools;
  if(input.tool_choice){
    const tc=input.tool_choice;
    if(input.stream===true&&tc?.type!=='auto')throw new HttpError(400,'流式请求仅支持 tool_choice:auto；请关闭 stream 使用其他模式');
    if(!['auto','none'].includes(tc?.type))throw new HttpError(400,'此上游不支持强制工具选择；请使用 auto/none，并关闭 stream 重试');
    req.tool_choice=tc.type;
  }
  for(const k of ['max_tokens','temperature','top_p'])if(input[k]!==undefined){if(input[k]===null||!Number.isFinite(Number(input[k])))throw new HttpError(400,`${k} 须为数字`);req[k]=input[k];}
  if(input.thinking?.type==='enabled')req.thinking=input.thinking;
  if(input.thinking?.type==='disabled')req.thinkingConfig={type:'disabled'};
  if(input.output_config?.effort)req.reasoning_effort=input.output_config.effort;
  return req;
}
export function responsesRequest(input){if(!input||typeof input!=='object'||input.model==null||input.model==='')throw new HttpError(400,'必须有 model');const lines=[];if(input.instructions)lines.push({role:'system',content:String(input.instructions)});const arr=Array.isArray(input.input)?input.input:[{role:'user',content:input.input??input.prompt??''}];if(!arr.length)throw new HttpError(400,'input 不能为空');const pending=[];
  for(const it of arr){if(typeof it==='string'){lines.push({role:'user',content:it});continue;}if(!it||typeof it!=='object')throw new HttpError(400,'input 格式无效');if(it.type==='function_call_output'){if(!it.call_id)throw new HttpError(400,'function_call_output 缺失 call_id');lines.push({role:'tool',tool_call_id:it.call_id,content:typeof it.output==='string'?it.output:JSON.stringify(it.output)});continue;}if(it.type==='function_call'){if(pending.length)continue;pending.push({id:it.call_id||it.id,type:'function',function:{name:it.name,arguments:it.arguments||'{}'}});lines.push({role:'assistant',content:'',tool_calls:pending});continue;}if(it.type&&it.type!=='message')throw new HttpError(400,`暂不支持的输入类型 ${it.type}`);if(buildResponsesContent(it,'text')===undefined)throw new HttpError(400,'input 内容格式无效');pending.length=0;if(!['user','assistant','system','developer'].includes(it.role))throw new HttpError(400,'input 角色无效');const c=typeof it.content==='string'?it.content:it.content===undefined?'':it.content.map(x=>x.type==='input_image'?{type:'image_url',image_url:{url:typeof x.image_url==='string'?x.image_url:x.image_url?.url}}:{type:'text',text:x.text??''});lines.push({role:it.role==='developer'?'system':it.role,content:c});}
  if(!lines.some(x=>x.role==='user'))throw new HttpError(400,'缺少用户消息');const req={model:input.model,messages:lines,stream:input.stream===true,message_history:input};
  if(input.max_output_tokens!==undefined)req.max_tokens=input.max_output_tokens;if(input.max_output_tokens){if(!Number.isInteger(input.max_output_tokens)||input.max_output_tokens<1)throw new HttpError(400,'max_output_tokens 无效');}if(input.max_tokens!==undefined)throw new HttpError(400,'请使用 max_output_tokens');for(const k of ['temperature','top_p'])if(input[k]!==undefined)req[k]=input[k];if(input.reasoning?.effort)req.reasoning_effort=input.reasoning.effort;
  if(input.tools?.length){req.tools=[];for(const t of input.tools){if(t?.type==='custom')throw new HttpError(400,'暂不支持 custom 工具');const fn=t.type==='function'?(t.function??t):{name:t.name,description:t.description||'',parameters:t.parameters??{type:'object',properties:{}}};if(!fn.name)throw new HttpError(400,'工具缺少名称');const parameters=fn.parameters??{type:'object',properties:{}};req.tools.push({type:'function',function:{name:fn.name,description:fn.description||'',parameters}});}}
  if(input.tool_choice){const tc=input.tool_choice;if(typeof tc==='string'&&['auto','none'].includes(tc))req.tool_choice=tc;else if(tc?.type==='function')req.tool_choice={type:'function',function:{name:tc.name??tc.function?.name}};else throw new HttpError(400,'tool_choice 不受支持');}
  const f=input.text?.format;if(f?.type==='json_schema')req.response_format={type:'json_schema',json_schema:{name:f.name||'response',schema:f.schema,strict:f.strict??null}};else if(f?.type==='json_object')req.response_format={type:'json_object'};return req;
}
const buildResponsesContent=(it,kind)=>{if(it.type!=='message')return null;if(typeof it.content==='string')return it.content;if(!Array.isArray(it.content))return null;const out=[];for(const p of it.content){if(kind==='text'&&(it.role==='system'||it.role==='developer'||it.role==='assistant')){if(p.type==='input_text'||p.type==='output_text'||p.type==='text')out.push({type:'text',text:p.text??''});else return null;}else if(p?.type==='input_image')out.push({type:'image_url',image_url:{url:typeof p.image_url==='string'?p.image_url:p.image_url?.url}});else if(['input_text','output_text','text'].includes(p?.type))out.push({type:'text',text:p.text??''});else return null;}return out;};
export function errorResponse(res,e,kind){if(res.headersSent||res.writableEnded)return;const text=String(e?.message||'请求处理失败').slice(0,500);if(res.json){const status=Number(e?.status)||502;const code=kind==='messages'?{[400]:'invalid_request_error',[401]:'authentication_error',[403]:'permission_error',[404]:'not_found_error',[413]:'request_too_large',[415]:'invalid_request_error',[429]:'rate_limit_error'}[status]||(status===400?'invalid_request_error':'api_error'):e?.code||{[400]:'invalid_request_error',[401]:'invalid_api_key',[403]:'permission_denied',[404]:'not_found',[429]:'rate_limit_exceeded'}[status]||(status===400?'invalid_request_error':'api_error');try{res.json(status>=400&&status<600?status:502,kind==='messages'?{type:'error',error:{type:code,message:text}}:{error:{message:text,type:code,code}});}catch{res.writeHead(status>=400&&status<600?status:502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:text}}));}return;}if(!res.headersSent&&res.writeHead){res.writeHead(Number(e?.status)||502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:text}}));}}
export class Relay {
  constructor(hub,up,log){this.hub=hub;this.up=up;this.log=log;}
  finish(route,usage,ok=true){if(route.settled)return Promise.resolve();route.settled=true;const m=usage?meter(usage):{};return this.hub.commit(route,ok?undefined:'error').catch(e=>this.log?.warn?.('commit',e)).then(()=>this.hub.usage(route.account,route.model,ok?{requests:1,input:m.prompt_tokens||0,output:m.completion_tokens||0}:{errors:1})).catch(e=>this.log?.warn?.('usage',e));}
  async run(input,res,kind,signal){let relay,streamOwner=false;try{if(signal?.aborted)throw new HttpError(499,'请求已取消');if(res.wbLocal){const rawEnd=res.end.bind(res),rawDestroy=res.destroy.bind(res),rawOff=res.off.bind(res);res.off=(...args)=>rawOff(...args);res.destroy=()=>rawDestroy();res.end=(...args)=>{streamOwner=false;return rawEnd(...args);};}relay=await this.hub.execute(input,signal);const {response,route}=relay;if(!res.headersSent){res.setHeader('request-id',kind==='messages'?route.key+'-'+(response.upstreamId||'pending'):'chatcmpl-'+route.key.replace(/\W/g,'').slice(-24));res.setHeader('x-wb-account',route.account);res.setHeader('x-wb-attempts',String(route.attempt+1));}
      if(response.mode==='json'&&input.stream!==true){const raw=await response.body;if(!raw.ok){await this.finish(route,raw.usage,false);throw new HttpError(raw.status>=500?raw.status:400,String(raw.error||'上游拒绝了请求'));}const m=meter(raw.usage||{});await this.finish(route,raw.usage,true);const calls=(raw.calls||[]).map((c,i)=>({id:c.id||c.function?.id||'call_'+i,name:c.name||c.function?.name||'',args:typeof c.args==='string'?c.args:c.function?.arguments??c.args??'{}'}));await this.jsonApi(route,input,{text:raw.text||'',reasoning:raw.reasoning||'',calls,finish:raw.finish,usage:m},res,kind);return {usage:{input:m.prompt_tokens,output:m.completion_tokens}};}
      if(response.mode==='json'){const raw=await response.body;if(!raw.ok){await this.finish(route,raw.usage,false);throw new HttpError(raw.status>=500?raw.status:400,String(raw.error||'上游拒绝了请求'));}const protocol=kind==='messages'?'messages':kind==='responses'?'responses':'chat',writer=this.writer(res,protocol,route.model,response.upstreamId);const controller=new AbortController();response.upstreamController=controller;const transfer=()=>{if(!controller.signal.aborted)controller.abort(signal?.reason||new HttpError(499,'请求已取消'));};signal?.addEventListener('abort',transfer,{once:true});res.once?.('close',close);if(signal?.aborted)transfer();const close=()=>{if(!res.writableEnded)controller.abort(new HttpError(499,'客户端已断开连接'));};if(!res.wbLocal)res.once?.('close',close);let settled=false;try{return await formatBuffered(raw,{writer,protocol,model:route.model,abort:controller.signal,onComplete:async(u,ok)=>{settled=true;await this.finish(route,{prompt_tokens:u.usage.input,completion_tokens:u.usage.output},ok!==false);}});}catch(e){if(!settled)await this.finish(route,null,false);if(e?.status===499)return;throw e;}finally{signal?.removeEventListener('abort',transfer);res.off?.('close',close);}}
      if(input.stream!==true){try{const {collect}=await import('./sse.mjs');const u=await collect(response,signal);await this.finish(route,u.usage,true);if(!res.headersSent){await this.jsonApi(route,input,u,res,kind);}if(res.writableEnded)return;}catch(e){await this.finish(route,null,false);throw e;}}
      const protocol=kind==='messages'?'messages':kind==='responses'?'responses':'chat';const writer=this.writer(res,protocol,route.model,response.upstreamId);const controller=new AbortController();response.upstreamController=controller;const transfer=()=>{if(!controller.signal.aborted)controller.abort(signal?.reason||new HttpError(499,'请求已取消'));};signal?.addEventListener('abort',transfer,{once:true});
      const close=()=>{if(!res.writableEnded){controller.abort(new HttpError(499,'客户端已断开连接'));signal?.abort?.();}};if(!res.wbLocal)res.once?.('close',close);
      const responder=await import('./respond.mjs');try{return await responder.openResponse({response,writer,protocol,model:route.model,abort:controller.signal,onComplete:async(u,ok)=>{await this.finish(route,{prompt_tokens:u.usage.input,completion_tokens:u.usage.output},ok!==false);}});}finally{signal?.removeEventListener('abort',transfer);res.off?.('close',close);}
    }catch(e){if(!signal?.aborted&&e?.status!==499){if(e?.status!==499)this.log?.warn?.('request failed',e?.stack||e);if(relay&&e?.status!==499){if(e?.retryAfter)await this.hub.patch(relay.route.account,{lastError:e.message,cooldownUntil:Date.now()+e.retryAfter*1000}).catch(()=>{});await this.finish(relay.route,null,false);}if(!res.headersSent)throw e;if(!res.writableEnded)res.end();return;}if(relay&&!relay.route.settled)await this.finish(relay.route,null,false);if(!res.headersSent&&!res.writableEnded&&res.writeHead){res.writeHead(499,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'请求已取消'}}));}else if(!res.writableEnded)res.end();}}
  writer(res,protocol,model,upstreamId){const w={protocol,requestModel:model,headersSent:false,started:false,writeHead(){if(res.headersSent)return;res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache,no-transform','Connection':'keep-alive','X-Accel-Buffering':'no'});},write(data){if(!res.writableEnded&&!res.destroyed)res.write(data);},flushHeaders(){if(!res.headersSent)this.writeHead();},end(){if(!res.writableEnded)res.end();}};Object.defineProperty(w,'destroyed',{get:()=>Boolean(res.destroyed)});return w;}
  messageJson(route,input,body,res){
    const m=meter(body.usage||{}),calls=(body.calls||[]).map(c=>({...c,type:'function',function:{name:c.name||'',arguments:c.args??''}}));
    const content=[...(body.reasoning?[{type:'thinking',thinking:body.reasoning}]:[]),...(body.text?[{type:'text',text:body.text}]:[]),...calls.map(c=>{let a;try{a=JSON.parse(c.function.arguments||'{}');}catch{return {type:'invalid_tool_call',id:c.id,name:c.function.name,rawInput:c.function.arguments};}if(!a||typeof a!=='object'||Array.isArray(a))return {type:'invalid_tool_call',id:c.id,name:c.function.name,rawInput:c.function.arguments};return {type:'tool_use',id:c.id,name:c.function.name,input:a};})];
    res.json({id:'msg_'+crypto.randomUUID().replaceAll('-',''),type:'message',role:'assistant',model:route.model,content,stop_reason:calls.length?'tool_use':['tool_calls','tool_use','function_call'].includes(body.finish)?'end_turn':stopReason(body.finish),stop_sequence:null,usage:{input_tokens:m.prompt_tokens,output_tokens:m.completion_tokens}});
  }
  jsonApi(route,input,body,res,kind){const now=Math.floor(Date.now()/1000),m=meter(body.usage||{});const sendJson=(value)=>res.json(200,value);const calls=(body.calls||[]).map(c=>({id:c.id||c.function?.id,type:'function',function:{name:c.function?.name||c.name||'',arguments:typeof c.args==='string'?c.args:typeof c.arguments==='string'?c.arguments:c.args??c.arguments??c.function?.arguments??'{}'}}));
    if(kind==='messages'){const content=[...(body.reasoning?[{type:'thinking',thinking:body.reasoning}]:[]),...(body.text?[{type:'text',text:body.text}]:[]),...calls.map(c=>{let a;try{a=JSON.parse(c.function.arguments);}catch{return {type:'invalid_tool_call',id:c.id,name:c.function.name,rawInput:c.function.arguments};}if(!a||typeof a!=='object'||Array.isArray(a))return {type:'invalid_tool_call',id:c.id,name:c.function.name,rawInput:c.function.arguments};return {type:'tool_use',id:c.id,name:c.function.name,input:a};})];const invalid=content.some(x=>x.type==='invalid_tool_call');if(invalid)res.setHeader('x-wb-tool-input-invalid','true');const response={id:'msg_'+crypto.randomUUID().replaceAll('-',''),type:'message',role:'assistant',model:route.model,content,stop_reason:calls.length?'tool_use':['tool_calls','tool_use','function_call'].includes(body.finish)?'end_turn':stopReason(body.finish),stop_sequence:null,usage:{input_tokens:m.prompt_tokens,output_tokens:m.completion_tokens}};res.json(200,response);}
    else if(kind==='responses'){const output=[...(body.reasoning?[{id:'rs_'+route.key,type:'reasoning',summary:[{type:'summary_text',text:body.reasoning}]}]:[]),...(body.text?[{id:'msg_'+route.key,type:'message',status:'completed',role:'assistant',content:[{type:'output_text',text:body.text,annotations:[]}]}]:[]),...calls.map((c,i)=>({id:'fc_'+route.key+'_'+i,type:'function_call',status:'completed',call_id:c.id,name:c.function.name,arguments:c.function.arguments}))];sendJson({id:'resp_'+crypto.randomUUID().replaceAll('-', ''),object:'response',created_at:now,status:body.finish==='length'?'incomplete':'completed',model:route.model,output,usage:{...m,input_tokens:m.prompt_tokens,output_tokens:m.completion_tokens},error:null,incomplete_details:body.finish==='length'?{reason:'max_output_tokens'}:null});}
    else sendJson({id:'chatcmpl-'+crypto.randomUUID().replaceAll('-',''),object:'chat.completion',created:now,model:route.model,choices:[{index:0,message:{role:'assistant',content:body.text||null,...(body.reasoning?{reasoning_content:body.reasoning}:{}),...(calls.length?{tool_calls:calls}:{})},finish_reason:body.finish||'stop',logprobs:null}],usage:m});
  }
}
