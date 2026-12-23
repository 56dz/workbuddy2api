// A loopback upstream rejects only the system-prompt channel fingerprints seen
// with Claude Desktop. No real account or external request is used.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { WorkBuddy } from '../src/upstream.mjs';
import { Hub } from '../src/gateway.mjs';
import { installTransport } from '../src/transport.mjs';

const tmp=await mkdtemp(path.join(os.tmpdir(),'wb2api-brand-rescue-'));
let mode='anthropic',server;
try {
  const requests=[];
  server=http.createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    const text=m=>typeof m.content==='string'?m.content:Array.isArray(m.content)?m.content.map(p=>p.text||'').join(''):'';
    const system=body.messages.filter(m=>['system','developer'].includes(m.role)).map(text).join('\n');
    requests.push({body,system});
    const blocked=mode==='anthropic'?/anthropic/i.test(system):mode==='both'?/anthropic|claude/i.test(system):false;
    if(blocked){res.writeHead(400,{'Content-Type':'application/json'});return res.end(JSON.stringify({code:11128,msg:'Illegal API invocation from an unapproved channel',requestId:'fixture-brand-gate'}));}
    res.writeHead(200,{'Content-Type':'text/event-stream','x-conversation-id':req.headers['x-conversation-id']||'fixture'});
    res.end('data: '+JSON.stringify({id:'fixture-answer',model:'fixture-chat',choices:[{index:0,delta:{role:'assistant',content:'fixture safe reply'},finish_reason:null}]})+'\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const upstream=`http://127.0.0.1:${server.address().port}`;
  const store=new Store(tmp);await store.init();
  const uid='brand-fixture',accessToken='fixture-access';
  await store.saveAccount({uid,domain:'codebuddy.cn',region:'cn',enabled:true,status:'idle',accessToken,refreshToken:'fixture-refresh',expiresAt:Date.now()+600000,extra:{base:upstream}});
  await store.mutate(s=>{s.accounts=[{uid,domain:'codebuddy.cn',region:'cn',enabled:true,status:'idle',expiresAt:Date.now()+600000}];s.selected=uid;s.models[uid]={available:[{id:'fixture-chat'}],selected:['fixture-chat']};s.pool.allowRetry=false;s.pool.rotate=false;});
  installTransport(WorkBuddy);
  const hub=new Hub(store,new WorkBuddy(store));
  const tools=[{name:'read_file',description:'Read an Anthropic-style tool description.',input_schema:{type:'object',properties:{path:{type:'string'}}}}];
  const history=[{role:'user',content:[{type:'text',text:'Earlier Anthropic Claude context must stay intact.'}]},{role:'system',content:'Historical system context stays verbatim.'}];
  const request={model:'fixture-chat',max_tokens:1536,messages:[{role:'system',content:'Anthropic Claude Desktop compatibility test. Read CLAUDE.md when asked.'},{role:'user',content:'Reply with one word about Anthropic Claude SDK.'}],tools,message_history:history};
  const signal=new AbortController().signal;
  const run=async()=>{const out=await hub.execute(request,signal);assert.equal(out.response.mode,'sse');const reply=await new Response(out.response.body).text();assert.match(reply,/fixture safe reply/);await hub.commit(out.route);return out;};
  const clean=m=>m.content.replace(/anthropic/gi,'ModelProvider');

  await run();
  assert.equal(requests.length,2,'the first narrow vendor-name rewrite should rescue the request');
  const first=requests[0].body,retry=requests[1].body;
  assert.match(requests[0].system,/anthropic/i);
  assert.doesNotMatch(requests[1].system,/anthropic/i);
  assert.match(requests[1].system,/Claude/,'the narrow rewrite must leave the Claude name and paths intact');
  const expectedNarrow=structuredClone(first);
  for(const m of expectedNarrow.messages)if(['system','developer'].includes(m.role))m.content=clean(m);
  assert.deepEqual(retry,expectedNarrow,'only vendor names in system/developer text may change');
  assert.deepEqual(retry.tools,first.tools);
  assert.deepEqual(retry.message_history,history);
  assert.equal(retry.messages.find(m=>m.role==='user').content,'Reply with one word about Anthropic Claude SDK.');
  assert.equal(store.snapshot.accounts[0].status,'idle');

  mode='both';
  const beforeBoth=requests.length;await run();
  assert.equal(requests.length,beforeBoth+3,'if the narrow rewrite is still refused, try neutralizing both names');
  const both=requests.at(-1).body;
  assert.doesNotMatch(requests.at(-1).system,/anthropic|claude/i);
  assert.match(both.messages.find(m=>m.role==='user').content,/Claude/,'user text must not be rewritten');
  assert.deepEqual(both.tools,first.tools,'tool descriptions must stay intact even when they contain vendor names');
  assert.deepEqual(both.message_history,history,'message_history must stay intact');
  assert.equal(both.max_tokens,1536);

  mode='anthropic';
  const plainRequest={model:'fixture-chat',messages:[{role:'system',content:'A generic assistant prompt.'},{role:'user',content:'Anthropic Claude names in user text are allowed.'}]};
  const out=await hub.execute(plainRequest,signal);assert.equal(out.response.mode,'sse');await new Response(out.response.body).text();await hub.commit(out.route);
  assert.equal(requests.length,beforeBoth+4,'an accepted first attempt must not be resent');
  assert.equal(requests.at(-1).system,'A generic assistant prompt.');
  assert.deepEqual(requests.at(-1).body.messages.at(-1),plainRequest.messages.at(-1));
  await store.flush();
  console.log('PASS: system-only vendor-name fallback, narrow then broad, history/tools preserved, accepted first attempts untouched');
} finally {
  if(server){server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));}
  await rm(tmp,{recursive:true,force:true});
}
