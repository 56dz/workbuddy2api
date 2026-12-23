import { HttpError } from './store.mjs';
import { meter } from './stream.mjs';
export const terminalType=t=>['response.completed','response.failed','response.incomplete'].includes(t);
export const stopReason=r=>({stop:'end_turn',end_turn:'end_turn',length:'max_tokens',tool_calls:'tool_use',function_call:'tool_use',content_filter:'refusal'})[r]||'end_turn';
// One incremental UTF-8/SSE decoder for buffered and streamed answers. Only parsed frames are
// interpreted; a malformed line is not silently dropped. Output is awaited to apply backpressure.
export function createDecoder(onEvent,signal){
  let first=null,finish=null,ended=false,done=false,tail='',decoder=new TextDecoder('utf-8',{fatal:true}),usage={},terminalSeen=false;const finishedText=new Set(),finishedArgs=new Set();
  const onAbort=()=>{ended=true;};signal?.addEventListener('abort',onAbort,{once:true});
  const process=async line=>{
    if(ended)return;
    const raw=line.startsWith('data:')?line.slice(5).trim():line.trim();
    if(!raw||line.startsWith(':'))return;
    if(raw==='[DONE]')return;
    let frame;try{frame=JSON.parse(raw);}catch{throw new HttpError(502,'上游返回了无效的 JSON 事件');}
    if(!frame||typeof frame!=='object'||Array.isArray(frame))throw new HttpError(502,'上游事件格式无效');
    if(!first)first=frame;
    if(frame.choices?.some(c=>Array.isArray(c.tool_calls)))throw new HttpError(502,'请把工具调用放入 delta.tool_calls 或 message.tool_calls');
    if(frame.error)throw new HttpError(502,String(frame.error.message||frame.error));
    if(frame.type==='error')throw new HttpError(502,String(frame.message||'上游返回错误'));
    if(frame.code!==undefined&&![0,200,undefined].includes(frame.code))throw new HttpError(502,String(frame.msg||frame.displayMsg||frame.message||'上游返回错误'));
    if(frame.usage)usage=frame.usage;
    if(frame.type==='response.output_item.done'&&!terminalSeen){
      const item=frame.item||{},idx=frame.output_index??0;
      if(item.type==='function_call'){
        await onEvent({kind:'tool',index:frame.output_index,id:item.call_id||item.id,name:item.name,delta:typeof item.arguments==='string'?item.arguments:item.arguments==null?'':JSON.stringify(item.arguments)});
        if(!item.arguments?.length)finishedArgs.add(frame.output_index);
      }else if(item.type==='message')for(const p of item.content||[])if((p.type==='output_text'&&p.text)||(p.type==='refusal'&&p.refusal))finishedText.add(idx);
    }
    if(typeof frame.type==='string'&&frame.type.startsWith('response.')&&frame.response){
      const r=frame.response;
      if(r.usage)usage=r.usage;
      if(terminalType(frame.type)){
        if(r.status==='incomplete')finish=r.incomplete_details?.reason==='max_output_tokens'?'length':r.incomplete_details?.reason==='content_filter'?'content_filter':'stop';
        if(frame.type==='response.failed')throw new HttpError(502,r.error?.message||'上游响应失败');
        if(!terminalSeen&&!finishedText.size&&!finishedArgs.size&&Array.isArray(r.output))for(const [i,item] of r.output.entries()){
          if(item.type==='function_call'){await onEvent({kind:'tool',index:i,id:item.call_id||item.id,name:item.name,delta:typeof item.arguments==='string'?item.arguments:item.arguments==null?'':JSON.stringify(item.arguments)});finishedArgs.add(i);}
          else if(item.type==='message')for(const p of item.content||[])if((p.type==='output_text'&&p.text)||(p.type==='refusal'&&p.refusal)){await onEvent({kind:'text',index:i,delta:p.text||p.refusal});}
        }
        await onEvent({kind:'done',finish:(r.status==='completed'?(r.output?.some(item=>item.type==='function_call')?'tool_calls':'stop'):null)||finish||'stop',usage});terminalSeen=true;done=true;return;
      }
    }
    if(Array.isArray(frame.content))for(const p of frame.content){if(p?.type==='text')await onEvent({kind:'text',index:0,delta:p.text||''});else if(p?.type==='thinking')await onEvent({kind:'reasoning',index:0,delta:p.thinking||''});}
    for(const c of frame.choices||frame.data?.choices||frame.output_choices||[]){
      const d=c?.delta??c?.message??{}, index=c?.index??0;
      if(d.role&&d.role!=='assistant')throw new HttpError(502,'上游返回了意外的角色');
      for(const k of ['reasoning_content','reasoning','thinking'])if(typeof d[k]==='string'&&d[k])await onEvent({kind:'reasoning',index,delta:d[k]});
      if(typeof d.content==='string'&&d.content)await onEvent({kind:'text',index,delta:d.content});
      if(typeof d.refusal==='string'&&d.refusal)await onEvent({kind:'text',index,delta:d.refusal});
      if(Array.isArray(d.content))for(const p of d.content){if(p?.type==='text'||p?.type==='output_text')await onEvent({kind:'text',index,delta:p.text||''});else if(p?.type==='thinking')await onEvent({kind:'reasoning',index,delta:p.thinking||''});else if(p?.type==='tool_use')await onEvent({kind:'tool',index,idIsHint:true,id:p.id,name:p.name,delta:JSON.stringify(p.input??{})});}
      // Some gateways end a normal answer with an empty legacy function_call
      // sentinel: {name:'',arguments:''}. It is not a tool invocation.
      const legacy=d.function_call&&(d.function_call.name||d.function_call.arguments)?d.function_call:null;
      for(const t of [...(Array.isArray(c?.tool_calls)?c.tool_calls:[]),...(Array.isArray(d.tool_calls)?d.tool_calls:[]),...(legacy?[{id:legacy.id,index:legacy.index??0,name:legacy.name,function:legacy}]:[])])if(t?.function)await onEvent({...t,kind:'tool',idIsHint:!t.id,index:t.index??0,name:t.function.name??t.name,delta:t.function.arguments??t.arguments??''});
      if(c.finish_reason)finish=({stop:'stop',length:'length',max_tokens:'max_tokens',tool_calls:'tool_calls',tool_use:'tool_calls',function_call:'tool_calls',content_filter:'content_filter'})[c.finish_reason]||c.finish_reason;
    }
    if(frame.type==='message_delta'&&frame.delta?.stop_reason)finish=({end_turn:'stop',max_tokens:'length',tool_use:'tool_calls',refusal:'content_filter'})[frame.delta.stop_reason]||frame.delta.stop_reason;
    if(frame.type==='message_stop'&&!done){await onEvent({kind:'done',finish:finish||'stop',usage});done=true;}
    if(frame.type==='content_block_delta'){const d=frame.delta||{};if(d.type==='text_delta'&&d.text)await onEvent({kind:'text',index:frame.index,delta:d.text});else if(d.type==='thinking_delta'&&d.thinking)await onEvent({kind:'reasoning',index:frame.index,delta:d.thinking});else if(d.type==='input_json_delta'&&typeof d.partial_json==='string'&&d.partial_json)await onEvent({kind:'tool',index:frame.index,idIsHint:true,delta:d.partial_json});}
    else if(frame.type==='content_block_start'&&frame.content_block?.type==='tool_use'){const r=frame.content_block;await onEvent({kind:'tool',index:frame.index,idIsHint:true,id:r.id,name:r.name,delta:''});}
    else if(frame.type==='response.output_item.added'&&frame.item?.type==='function_call'){const r=frame.item;await onEvent({kind:'tool',index:frame.output_index,id:r.call_id,name:r.name,delta:r.arguments||''});}
    else if(frame.type==='response.output_text.delta'){if(!terminalSeen&&!finishedText.has(frame.output_index))await onEvent({kind:'text',index:frame.output_index,delta:frame.delta});}
    else if(frame.type==='response.reasoning_summary_text.delta'||frame.type==='response.reasoning_text.delta')await onEvent({kind:'reasoning',index:frame.output_index,delta:frame.delta});
    else if(frame.type==='response.function_call_arguments.delta')await onEvent({kind:'tool',index:frame.output_index,delta:frame.delta});
    else if(terminalType(frame.type)&&!terminalSeen){
      const r=frame.response||{};
      if(frame.type==='response.completed'&&r.status==='completed')finish='stop';
      else if(r.incomplete_details?.reason==='max_output_tokens')finish='length';
      else if(r.incomplete_details?.reason==='content_filter')finish='content_filter';
      else if(frame.type==='response.failed')throw new HttpError(502,r.error?.message||'上游响应失败');
      await onEvent({kind:'done',finish,usage:{...usage,...(r.usage||{})}});
      terminalSeen=true;done=true;
    }
  };
  let i;
  const handle=async chunk=>{
    if(ended||done)return;
    const bytes=typeof chunk==='string'?chunk:chunk instanceof ArrayBuffer?new Uint8Array(chunk):chunk;
    tail+=bytes==null?'':decoder.decode(bytes,{stream:true});
    while((i=tail.indexOf('\n'))>=0){const line=tail.slice(0,i).replace(/\r$/,'');tail=tail.slice(i+1);await process(line);if(done||ended)return;}
    if(tail.length>4*1024*1024)throw new HttpError(502,'上游单个事件超过限制');
  };
  const finishDecode=async()=>{
    if(ended||done)return;
    tail+=decoder.decode();
    await process(''); // A native SSE frame may be separated only by blank lines.
    while((i=tail.indexOf('\n'))>=0){const line=tail.slice(0,i).replace(/\r$/,'');tail=tail.slice(i+1);await process(line);if(done||ended)return;}
    if(tail.trim())await process(tail);
    if(ended||done)return;
    if(!first)throw new HttpError(502,'上游流为空');
    if(finish)await onEvent({kind:'done',finish,usage});done=true;
  };
  const close=()=>{ended=true;signal?.removeEventListener('abort',onAbort);};
  return {handle,finish:async()=>{try{await finishDecode();}finally{close();}},close,isEnded:()=>ended};
}
export async function collect(response,signal){
  let text='',reasoning='',finish='stop',usage={};const calls=new Map(),finishedText=new Set(),finishedArgs=new Set();
  const d=createDecoder(async e=>{
    if(e.kind==='text')text+=e.delta;
    else if(e.kind==='reasoning')reasoning+=e.delta;
    else if(e.kind==='tool'){
      const t=calls.get(e.index)||{id:'call_'+e.index,name:'',args:'',announced:false};
      if(e.id)t.id=String(e.id);if(e.name)t.name=String(e.name);
      if(!t.announced&&e.delta&&/^\s/.test(e.delta))e={...e,delta:e.delta.trimStart()};
      t.args+=e.delta||'';if(e.delta)t.announced=true;calls.set(e.index,t);
    }else if(e.kind==='done'){finish=e.finish||finish;usage=e.usage||usage;}
  },signal);
  try{
    const reader=response.body.getReader();
    try{
      for(;;){const {value,done}=await reader.read();if(done)break;await d.handle(value);if(signal?.aborted)throw signal.reason||new HttpError(499,'请求已取消');}
      await d.finish();
    }finally{await reader.cancel().catch(()=>{});}
  }finally{d.close();}
  if(signal?.aborted)throw signal.reason||new HttpError(499,'请求已取消');
  return {text,reasoning,calls:[...calls.entries()].sort(([a],[b])=>a-b).map(([,v])=>v),usage,finish};
}
