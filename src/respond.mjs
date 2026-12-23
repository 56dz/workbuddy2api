import { meter } from './stream.mjs';
import { createDecoder } from './sse.mjs';
import { HttpError } from './store.mjs';
export const result=u=>{const m=meter(u||{});return {usage:{input:m.prompt_tokens,output:m.completion_tokens}};};
export const finishReason=r=>({stop:'end_turn',end_turn:'end_turn',length:'max_tokens',tool_calls:'tool_use',function_call:'tool_use',content_filter:'refusal'})[r]||'end_turn';
const invalidTool=(id,name,rawInput)=>({type:'invalid_tool_call',id,name,rawInput});
const toolUses=calls=>calls.map(c=>{const id=c.id||c.function?.id,name=c.name||c.function?.name||'',rawInput=typeof c.args==='string'?c.args:typeof c.arguments==='string'?c.arguments:c.args??c.arguments??c.function?.arguments??'{}';let input;try{input=JSON.parse(rawInput);}catch{return invalidTool(id,name,rawInput);}return input!==null&&typeof input==='object'&&!Array.isArray(input)?{type:'tool_use',id,name,input}:invalidTool(id,name,rawInput);});
const stopReason=(stop,calls)=>calls.length?'tool_use':stop==='tool_calls'||stop==='tool_use'||stop==='function_call'?'end_turn':finishReason(stop);
const sendJsonResult=(writer,value)=>{writer.writeHead();writer.write(`data: ${JSON.stringify(value)}\n\n`);writer.write('data: [DONE]\n\n');};
// Each upstream delta is immediately encoded into one of the three client protocols.
// Native Responses items are mapped by block identity; Chat/Messages calls by tool slot.
export async function openBuffered(raw,{writer,protocol,model,abort=new AbortController().signal,onComplete}){
  const usage=raw.usage||{},m=meter(usage),u=result(usage),calls=raw.calls||[],created=Math.floor(Date.now()/1000);
  if(abort.aborted)throw abort.reason||new HttpError(499,'请求已取消');
  const send=o=>{if(!writer.headersSent)writer.writeHead();writer.write(`${protocol==='messages'?`event: ${o.type}\n`:''}data: ${JSON.stringify(o)}\n\n`);};
  const event=(n,o)=>send({type:n,...o});
  const content=[...(raw.reasoning?[{type:'thinking',thinking:raw.reasoning}]:[]),...(raw.text?[{type:'text',text:raw.text}]:[]),...toolUses(calls)];
  const invalid=content.some(x=>x.type==='invalid_tool_call');let ok=true;
  try{
    if(protocol==='messages'){
      const id='msg_'+crypto.randomUUID().replaceAll('-','');writer.writeHead();writer.flush?.();
      event('message_start',{message:{id,type:'message',role:'assistant',content:[],model,stop_reason:null,stop_sequence:null,usage:{input_tokens:m.prompt_tokens,output_tokens:0}}});
      for(const [n,p] of content.entries()){
        const blockType=p.type==='invalid_tool_call'?'tool_use':p.type;
        event('content_block_start',{index:n,content_block:blockType==='thinking'?{type:'thinking',thinking:''}:blockType==='text'?{type:'text',text:''}:{type:'tool_use',id:p.id,name:p.name,input:{}}});
        if(p.type==='thinking'&&p.thinking)event('content_block_delta',{index:n,delta:{type:'thinking_delta',thinking:p.thinking}});
        if(p.type==='text'&&p.text)event('content_block_delta',{index:n,delta:{type:'text_delta',text:p.text}});
        if(blockType==='tool_use')event('content_block_delta',{index:n,delta:{type:'input_json_delta',partial_json:p.rawInput}});
        event('content_block_stop',{index:n});
      }
      event('message_delta',{delta:{stop_reason:stopReason(raw.finish,calls),stop_sequence:null},usage:{input_tokens:m.prompt_tokens,output_tokens:m.completion_tokens}});
      event('message_stop',{});
    }else if(protocol==='responses'){
      const id='resp_'+crypto.randomUUID().replaceAll('-','');
      const output=content.map((p,i)=>({id:(p.type==='message'?'msg_':p.type==='reasoning'?'rs_':'fc_')+crypto.randomUUID().replaceAll('-',''),type:p.type==='text'?'message':p.type==='reasoning'?'reasoning':'function_call',status:'completed',...(p.type==='text'?{role:'assistant',content:[{type:'output_text',text:p.text,annotations:[]}]}:p.type==='reasoning'?{summary:[{type:'summary_text',text:p.thinking}]}:{call_id:p.id,name:p.name,arguments:p.rawInput??JSON.stringify(p.input)})}));
      sendJsonResult(writer,{id,type:'response.completed',object:'response',created_at:created,status:'completed',model,output,usage:{...m,input_tokens:m.prompt_tokens,output_tokens:m.completion_tokens,total_tokens:m.total_tokens},error:null,incomplete_details:null,parallel_tool_calls:true});
    }else{
      const id='chatcmpl-'+crypto.randomUUID().replaceAll('-','');
      const toolCalls=calls.map((c,i)=>{const args=c.args??c.arguments??c.function?.arguments??'{}';return {id:c.id||c.function?.id||'call_'+i,type:'function',function:{name:c.name||c.function?.name||'',arguments:typeof args==='string'?args:JSON.stringify(args)}};});
      sendJsonResult(writer,{id,object:'chat.completion',created,model,choices:[{index:0,message:{role:'assistant',content:raw.text||null,...(raw.reasoning?{reasoning_content:raw.reasoning}:{}),...(toolCalls.length?{tool_calls:toolCalls}:{})},finish_reason:raw.finish||'stop',logprobs:null}],usage:{...m}});
    }
    await onComplete(u);
  }catch(e){ok=false;throw e;}finally{writer.end?.();if(!ok)await onComplete(u,false);}
  return u;
}
export async function formatBuffered(raw,protocol,model){
  const lines=[];await openBuffered(raw,{writer:{protocol,headersSent:false,writeHead(){this.headersSent=true;},write(s){lines.push(...s.split('\n').filter(l=>l.startsWith('data:')&&l.trim()!=='data: [DONE]').map(l=>JSON.parse(l.slice(5))));},end(){}},protocol,model,onComplete:async()=>{}});return lines;
}
export async function openResponse({response,writer,protocol,model,abort,onComplete}){
  const id=(protocol==='chat'?'chatcmpl-':protocol==='responses'?'resp_':'msg_')+crypto.randomUUID().replaceAll('-',''),created=Math.floor(Date.now()/1000);
  let started=false,finished=false,events=0,opened=-1,seq=0,clientEnd=false;
  const items=[],calls=new Map(),usage={};let stop='stop';
  const event=function(n,o){send({type:n,...o});};
  function send(o){if(!writer.headersSent)writer.writeHead();writer.write(`${protocol==='messages'?`event: ${o.type}\n`:''}data: ${JSON.stringify(o)}\n\n`);}
  const begin=()=>{if(started)return;started=true;writer.writeHead();if(protocol==='messages')send({type:'message_start',message:{id,type:'message',role:'assistant',content:[],model,stop_reason:null,stop_sequence:null,usage:{input_tokens:0,output_tokens:0}}});return writer.flush?.();};
  const put=async(kind,value,index,ev={})=>{
    // Anthropic cannot reopen a closed content block. Parallel OpenAI calls can
    // still stream patches to their original slot without inventing new blocks.
    // Chat choices reuse index 0 for reasoning, text and the first tool. Keep
    // those channels separate; only tool-call fragments share a slot.
    const key=kind==='tool'?index:`${kind}:${index}`;
    if(abort.aborted)throw abort.reason;
    if(typeof value!=='string'||!Number.isInteger(index)||index<0||index>255)throw new HttpError(502,'上游流包含无效事件');
    let b=calls.get(key);
    const firstToolPayload=kind==='tool'&&value&&(!b?.args||b?.announced);
    if(b&&b.kind!==kind&&!(kind==='tool'))throw new HttpError(502,'输出通道发生冲突');
    if(b&&b.finished)throw new HttpError(502,'上游通道在结束后重新打开，请设为 stream=false 后重试');
    if(kind==='tool'&&b&&ev.id&&!ev.idIsHint&&b.upstreamId&&b.upstreamId!==ev.id)throw new HttpError(502,'工具调用标识发生冲突');
    if(b&&kind==='tool'&&ev.name&&b.name&&b.name!==ev.name)throw new HttpError(502,'工具名称发生冲突');
    const startsAsTool=!b&&kind==='tool';
    let handedOff;
    if(kind==='tool'&&b?.kind==='text'&&(protocol==='responses'||protocol==='messages')){handedOff=protocol==='responses'&&!!b.text;if(handedOff)event('response.output_text.done',{output_index:b.n,content_index:0,item_id:b.id,text:b.text});if(protocol==='responses'){const startTool=!!b.handoff;const toolItem={kind:'tool',index,n:seq++,id:b.id,name:ev.name||'',text:'',args:'',messagesOpened:true,handoff:firstToolPayload};b=toolItem;calls.set(index,b);items.push(b);if(startTool)event('response.output_item.added',{output_index:b.n,item:{type:'function_call',status:'in_progress',call_id:b.id,name:b.name,arguments:''}});}else{b.kind='tool';b.n=seq++;b.messagesOpened=true;b.handoff=firstToolPayload;}}
    // Yield after parsing a complete frame. This delivers backpressure for
    // chunky upstream reads and lets a client abort stop over-eager linking.
    await begin();if(kind==='tool')await new Promise(resolve=>setImmediate(resolve));events++;
    if(!b){
      if(opened>=0&&protocol==='messages')await blockClose(items.find(x=>x.n===opened));
      const newId=kind==='tool'?ev.idIsHint?/^call_\d+$/.test(ev.id||'')||!ev.id?null:`${kind}_${crypto.randomUUID().replaceAll('-','')}`:ev.id||'call_'+index:id;b={kind,index,n:seq++,id:newId||(kind==='tool'?'call_'+index:id),name:ev.name||'',text:'',args:''};calls.set(key,b);items.push(b);
      if(protocol==='messages'&&!b.messagesOpened){opened=b.n;event('content_block_start',{index:b.n,content_block:kind==='text'?{type:'text',text:''}:kind==='reasoning'?{type:'thinking',thinking:''}:{type:'tool_use',id:b.id,name:b.name,input:{}}});}
      if(protocol==='responses'){event('response.output_item.added',{output_index:b.n,item:{id:startsAsTool?undefined:b.id,type:kind==='text'?'message':kind==='reasoning'?'reasoning':'function_call',status:'in_progress',...(kind==='text'?{role:'assistant',content:[]}:kind==='reasoning'?{summary:[]}:{call_id:b.id,name:b.name,arguments:''})}});if(kind==='text')event('response.content_part.added',{output_index:b.n,content_index:0,item_id:b.id,part:{type:'output_text',text:'',annotations:[]}});else if(kind==='reasoning')event('response.reasoning_summary_part.added',{output_index:b.n,summary_index:0,item_id:b.id,part:{type:'summary_text',text:''}});}
    }
    if(kind==='tool'&&ev.name&&!b.name){b.name=String(ev.name);if(protocol==='messages')await blockClose(b),await blockOpenTool(b);else if(protocol==='responses'&&!b.handoff)event('response.output_item.added',{output_index:b.n,item:{type:'function_call',status:'in_progress',call_id:b.id,name:b.name,arguments:''}});}
    if(kind==='tool'&&ev.id&&!ev.idIsHint&&!b.upstreamId)b.upstreamId=ev.id;
    if(kind==='tool'&&value&&!b.args&&/^\s/.test(value))value=value.trimStart();
    if(kind==='tool'&&!value){if(protocol==='messages'&&b.kind!=='tool')await blockClose(b);return;}
    if(protocol!=='chat'&&b.kind!=='tool')b.text+=value;
    if(protocol==='chat'){
      send({id,object:'chat.completion.chunk',created,model,choices:[{index:0,delta:{...(events===1?{role:'assistant'}:{}),...(kind==='text'?{content:value}:kind==='reasoning'?{reasoning_content:value}:{tool_calls:[{index,id:b.announced?undefined:b.id,type:'function',function:{name:b.announced?'':b.name,arguments:firstToolPayload?value:''}}]})},finish_reason:null}]});
    }
    if(protocol==='messages')event('content_block_delta',{index:b.n,delta:kind==='text'?{type:'text_delta',text:value}:kind==='reasoning'?{type:'thinking_delta',thinking:value}:{type:'input_json_delta',partial_json:value}});
    else if(protocol==='responses'){
      if(kind==='text')event('response.output_text.delta',{output_index:b.n,content_index:0,item_id:b.id,delta:value});
      else if(kind==='reasoning')event('response.reasoning_summary_text.delta',{output_index:b.n,summary_index:0,item_id:b.id,delta:value});
      else if(kind==='tool')event('response.function_call_arguments.delta',{output_index:b.n,item_id:b.id,call_id:b.id,delta:value});
    }
    if(kind==='tool'){b.args+=value;b.announced=true;}
    if(b.n!==opened&&protocol==='messages')await blockClose(b);
  };
  const blockOpenTool=async b=>event('content_block_start',{index:b.n,content_block:{type:'tool_use',id:b.id,name:b.name,input:{}}});
  const blockClose=async(b)=>{if(!b||b.closed)return;b.closed=true;if(protocol==='messages')event('content_block_stop',{index:b.n});if(protocol==='responses'){
    if(b.kind==='text')event('response.output_text.done',{output_index:b.n,content_index:0,item_id:b.id,text:b.text});
    if(b.kind==='reasoning')event('response.reasoning_summary_text.done',{output_index:b.n,summary_index:0,item_id:b.id,text:b.text});
  }};
  let reader,aborted=false;
  const decoder=createDecoder(async e=>{
    if(abort.aborted)throw abort.reason;
    if(e.kind==='done'){stop=e.finish||'stop';Object.assign(usage,e.usage||{});return;}
    if(e.kind==='text'||e.kind==='reasoning')await put(e.kind,e.delta,e.index??0,e);
    else if(e.kind==='tool')await put('tool',e.delta??'',e.index??0,e);
  },abort);
  const stopAbort=()=>{aborted=true;decoder.close();response.upstreamController?.abort?.(abort.reason||new Error('请求已取消'));reader?.cancel(abort.reason).catch(()=>{});};
  abort.addEventListener('abort',stopAbort,{once:true});
  const keep=setInterval(()=>{if(started&&!finished&&writer.headersSent)writer.write(': keepalive\n\n');},10000);
  try{
    reader=response.body.getReader();
    try{
      for(;;){
        if(decoder.isEnded())break;
        const {value,done}=await reader.read();if(done)break;if(decoder.isEnded()||abort.aborted)break;
        await decoder.handle(value);
      }
    }finally{await reader.cancel('response conversion closed').catch(()=>{});}
    if(aborted)throw abort.reason||new HttpError(499,'请求已取消');
    if(!decoder.isEnded())await decoder.finish();
    if(events===0)throw new HttpError(502,'上游流中没有可发送的输出');
    // Settle the last block, final channel metadata and clean protocol terminator.
    if(protocol==='messages'){
      if(opened>=0&&!items.find(x=>x.n===opened)?.closed)await blockClose(items.find(x=>x.n===opened));
      const m=meter(usage);
      for(const b of items)if(b.kind==='tool'&&!b.closed)await blockClose(b);
      event('message_delta',{delta:{stop_reason:items.some(x=>x.kind==='tool')?'tool_use':finishReason(stop),stop_sequence:null},usage:{...m,output_tokens:m.completion_tokens}});event('message_stop',{});
    }else if(protocol==='responses'){
      const ordered=items.slice().sort((a,b)=>a.n-b.n);
      const output=ordered.map(b=>({id:b.id,type:b.kind==='text'?'message':b.kind==='reasoning'?'reasoning':'function_call',status:'completed',...(b.kind==='text'?{role:'assistant',content:[{type:'output_text',text:b.text,annotations:[]}]}:b.kind==='reasoning'?{summary:[{type:'summary_text',text:b.text}]}:{call_id:b.id,name:b.name,arguments:b.args})}));
      for(const [i,item] of output.entries()){
        const b=ordered[i];
        if(item.type==='function_call'){event('response.function_call_arguments.done',{item_id:b.id,output_index:b.n,call_id:b.id,arguments:b.args});event('response.output_item.done',{output_index:b.n,item});}
        else if(item.type==='message'){event('response.content_part.done',{item_id:b.id,output_index:b.n,content_index:0,part:item.content[0]});event('response.output_item.done',{output_index:b.n,item});}
        else{event('response.reasoning_summary_part.done',{item_id:b.id,output_index:b.n,summary_index:0,part:item.summary[0]});event('response.output_item.done',{output_index:b.n,item});}
      }
      const m=meter(usage),usageOut={...m,input_tokens:m.prompt_tokens,output_tokens:m.completion_tokens};event('response.completed',{response:{id,object:'response',created_at:created,status:stop==='length'?'incomplete':'completed',model,output,usage:usageOut,error:null,incomplete_details:stop==='length'?{reason:'max_output_tokens'}:null,parallel_tool_calls:true}});
    }else{send({id,object:'chat.completion.chunk',created,model,choices:[{index:0,delta:{},finish_reason:stop}],usage:meter(usage)});writer.write('data: [DONE]\n\n');}
    finished=true;const u=result(usage);await onComplete(u);return u;
  }catch(e){
    if(!finished&&!writer.headersSent&&!clientEnd)throw e;
    if(!finished&&writer.headersSent){const message=e.message||'上游响应中断';if(!abort.aborted&&!clientEnd&&!writer.destroyed){try{if(protocol==='messages')event('error',{error:{type:'api_error',message}});else if(protocol==='responses')event('error',{code:'upstream_error',message});else send({error:{message,type:'upstream_error'}});}catch{}}await onComplete(result(usage),false);}
    throw e;
  }finally{finished=true;clearInterval(keep);abort.removeEventListener('abort',stopAbort);decoder.close();writer.end?.();}
}
