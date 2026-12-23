// A DeepSeek chat stream shares choice index 0 across reasoning, text and tools.
// Each public protocol must still receive distinct, well-formed output blocks.
import assert from 'node:assert/strict';
import { openResponse } from '../src/respond.mjs';

const enc=new TextEncoder();
const parts=[];
const add=obj=>parts.push('data: '+JSON.stringify(obj)+'\n\n');
const frame=(delta,finish=null,extra={})=>({choices:[{index:0,delta,finish_reason:finish}],...extra});
add(frame({role:'assistant',reasoning_content:'先想'}));
add(frame({reasoning_content:'清楚'}));
add(frame({content:'答案'}));
add(frame({tool_calls:[{index:0,id:'call_1',type:'function',function:{name:'Read',arguments:'{"file"'}}]}));
add(frame({tool_calls:[{index:0,function:{arguments:':"x"}'}}]}));
add(frame({},'tool_calls',{usage:{prompt_tokens:12,completion_tokens:7,total_tokens:19}}));
parts.push('data: [DONE]\n\n');
const source=lines=>()=>new ReadableStream({start(c){for(const p of lines)c.enqueue(enc.encode(p));c.close();}});
async function convert(protocol,lines=parts,expected={usage:{input:12,output:7}}){
  const events=[],done=[];
  const writer={protocol,headersSent:false,writeHead(){this.headersSent=true;},write(s){this.output=(this.output||'')+s;for(const line of s.split('\n'))if(line.startsWith('data:')&&line.trim()!=='data: [DONE]')events.push(JSON.parse(line.slice(5)));},end(){}};
  const out=await openResponse({response:{body:source(lines)(),upstreamId:'fixture'},writer,protocol,model:'deepseek-fixture',abort:new AbortController().signal,onComplete:async(...args)=>done.push(args)});
  assert.equal(done.length,1);assert.equal(done[0][1],undefined);assert.deepEqual(out,expected);
  return events;
}

const messages=await convert('messages');
assert.deepEqual(messages.filter(e=>e.type==='content_block_start').map(e=>[e.index,e.content_block.type]),[[0,'thinking'],[1,'text'],[2,'tool_use']]);
assert.deepEqual(messages.filter(e=>e.type==='content_block_stop').map(e=>e.index),[0,1,2]);
let active=-1;const seenStopped=new Set();
for(const e of messages){
  if(e.type==='content_block_start'){assert.equal(active,-1,'must close prior thinking/text block before opening another');active=e.index;}
  else if(e.type==='content_block_delta'){assert.equal(e.index,active);assert.ok(!seenStopped.has(e.index));}
  else if(e.type==='content_block_stop'){assert.equal(e.index,active);seenStopped.add(e.index);active=-1;}
}
assert.equal(active,-1);
assert.equal(messages.filter(e=>e.delta?.type==='thinking_delta').map(e=>e.delta.thinking).join(''),'先想清楚');
assert.equal(messages.filter(e=>e.delta?.type==='text_delta').map(e=>e.delta.text).join(''),'答案');
const toolStart=messages.find(e=>e.content_block?.type==='tool_use');
assert.equal(toolStart.content_block.id,'call_1');assert.equal(toolStart.content_block.name,'Read');
const rawTool=messages.filter(e=>e.delta?.type==='input_json_delta').map(e=>e.delta.partial_json).join('');
assert.deepEqual(JSON.parse(rawTool),{file:'x'});
assert.equal(messages.find(e=>e.type==='message_delta').delta.stop_reason,'tool_use');
assert.equal(messages.at(-1).type,'message_stop');

const responses=await convert('responses');
assert.deepEqual(responses.filter(e=>e.type==='response.output_item.added').map(e=>[e.output_index,e.item.type]),[[0,'reasoning'],[1,'message'],[2,'function_call']]);
assert.equal(responses.filter(e=>e.type==='response.reasoning_summary_text.delta').map(e=>e.delta).join(''),'先想清楚');
assert.equal(responses.filter(e=>e.type==='response.output_text.delta').map(e=>e.delta).join(''),'答案');
assert.equal(responses.filter(e=>e.type==='response.function_call_arguments.delta').map(e=>e.delta).join(''),rawTool);
const completed=responses.filter(e=>e.type==='response.completed');assert.equal(completed.length,1);
assert.deepEqual(completed[0].response.output.map(e=>e.type),['reasoning','message','function_call']);
assert.equal(completed[0].response.output[0].summary[0].text,'先想清楚');
assert.equal(completed[0].response.output[1].content[0].text,'答案');
assert.equal(completed[0].response.output[2].name,'Read');
assert.equal(completed[0].response.output[2].arguments,rawTool);

const chat=await convert('chat');
const chunks=chat.filter(e=>e.choices).map(e=>e.choices[0].delta);
assert.equal(chunks.filter(e=>e.reasoning_content).map(e=>e.reasoning_content).join(''),'先想清楚');
assert.equal(chunks.filter(e=>e.content).map(e=>e.content).join(''),'答案');
const calls=chunks.flatMap(e=>e.tool_calls||[]);
assert.deepEqual(calls.map(e=>e.index),[0,0]);
assert.equal(calls.filter(e=>e.id).length,1);assert.equal(calls.filter(e=>e.id)[0].id,'call_1');
assert.equal(calls.filter(e=>e.function?.name).length,1);assert.equal(calls.filter(e=>e.function?.name)[0].function.name,'Read');
assert.equal(calls.map(e=>e.function?.arguments||'').join(''),rawTool);
assert.equal(chat.find(e=>e.choices?.[0]?.finish_reason).choices[0].finish_reason,'tool_calls');

// DeepSeek's real stream can end a text answer with an empty legacy
// function_call field alongside tool_calls:[]. That sentinel is not a call.
const sentinel=[];
const addSentinel=obj=>sentinel.push('data: '+JSON.stringify(obj)+'\n\n');
addSentinel(frame({role:'assistant',reasoning_content:'思考'}));
addSentinel(frame({content:'正文'}));
addSentinel(frame({content:'',reasoning_content:'',tool_calls:[],function_call:{name:'',arguments:''}},'stop',{usage:{prompt_tokens:4,completion_tokens:2,total_tokens:6}}));
sentinel.push('data: [DONE]\n\n');
const cleanUsage={usage:{input:4,output:2}};
const cleanMessages=await convert('messages',sentinel,cleanUsage);
assert.deepEqual(cleanMessages.filter(e=>e.type==='content_block_start').map(e=>e.content_block.type),['thinking','text']);
assert.equal(cleanMessages.some(e=>e.content_block?.type==='tool_use'||e.delta?.type==='input_json_delta'),false);
assert.equal(cleanMessages.find(e=>e.type==='message_delta').delta.stop_reason,'end_turn');
const cleanResponses=await convert('responses',sentinel,cleanUsage);
assert.deepEqual(cleanResponses.filter(e=>e.type==='response.output_item.added').map(e=>e.item.type),['reasoning','message']);
assert.deepEqual(cleanResponses.find(e=>e.type==='response.completed').response.output.map(e=>e.type),['reasoning','message']);
const cleanChat=await convert('chat',sentinel,cleanUsage);
assert.equal(cleanChat.filter(e=>e.choices).flatMap(e=>e.choices[0].delta.tool_calls||[]).length,0);
assert.equal(cleanChat.find(e=>e.choices?.[0]?.finish_reason).choices[0].finish_reason,'stop');

// A non-empty legacy function_call must still be translated.
const legacy=[];
legacy.push('data: '+JSON.stringify(frame({role:'assistant',function_call:{name:'lookup',arguments:'{"x":1}'}}))+'\n\n');
legacy.push('data: '+JSON.stringify(frame({},'function_call',{usage:{prompt_tokens:4,completion_tokens:1}}))+'\n\n');
legacy.push('data: [DONE]\n\n');
const legacyMessages=await convert('messages',legacy,{usage:{input:4,output:1}});
const legacyTool=legacyMessages.find(e=>e.content_block?.type==='tool_use');
assert.equal(legacyTool.content_block.name,'lookup');
assert.deepEqual(JSON.parse(legacyMessages.filter(e=>e.delta?.type==='input_json_delta').map(e=>e.delta.partial_json).join('')),{x:1});
console.log('PASS: reasoning, text and tool blocks stay distinct across all streaming protocols');
