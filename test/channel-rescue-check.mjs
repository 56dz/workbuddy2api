// A loopback upstream pins the CN channel-gate refusal; no real account is used.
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

const tmp=await mkdtemp(path.join(os.tmpdir(),'wb2api-channel-rescue-'));
let mode='normal',server;
try {
  const requests=[];
  server=http.createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    assert.equal(req.method,'POST');assert.equal(req.url,'/v2/chat/completions');
    assert.match(req.headers.authorization||'',/^Bearer fixture-/);
    assert.equal(req.headers.origin,'https://www.codebuddy.cn');
    let body;try{body=JSON.parse(raw);}catch{res.writeHead(400);return res.end('{}');}
    const system=body.messages?.find(m=>m.role==='system');
    const opening=typeof system?.content==='string'?system.content:'';
    const headed=opening.trimStart().startsWith('You are a helpful assistant.');
    requests.push({headed,body,conversation:req.headers['x-conversation-id']});
    const reject=()=>{res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({code:11128,msg:'Illegal API invocation from an unapproved channel',requestId:'fixture-channel'}));};
    if(mode==='reject-all'||(!headed&&mode==='normal'))return reject();
    res.writeHead(200,{'Content-Type':'text/event-stream','x-conversation-id':req.headers['x-conversation-id']||'fixture'});
    res.end('data: '+JSON.stringify({id:'fixture-answer',model:'fixture-chat',choices:[{index:0,delta:{role:'assistant',content:'fixture safe reply'},finish_reason:null}]})+'\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const upstream=`http://127.0.0.1:${server.address().port}`;
  const store=new Store(tmp);await store.init();
  const uid='rescue-fixture',accessToken='fixture-access';
  await store.saveAccount({uid,domain:'codebuddy.cn',region:'cn',enabled:true,status:'idle',accessToken,refreshToken:'fixture-refresh',expiresAt:Date.now()+600000,extra:{base:upstream}});
  await store.mutate(s=>{s.accounts=[{uid,domain:'codebuddy.cn',region:'cn',enabled:true,status:'idle',expiresAt:Date.now()+600000}];s.selected=uid;s.models[uid]={available:[{id:'fixture-chat'}],selected:['fixture-chat']};s.pool.allowRetry=false;s.pool.rotate=false;});
  installTransport(WorkBuddy);
  const hub=new Hub(store,new WorkBuddy(store));
  const request={model:'fixture-chat',messages:[{role:'system',content:'x-anthropic-billing-header: cc_entrypoint=sdk-cli;\nYou are a coding agent.'},{role:'user',content:'Reply with one word.'}]};
  const signal=new AbortController().signal;
  const run=async()=>{const out=await hub.execute(request,signal);assert.equal(out.response.mode,'sse');const reply=await new Response(out.response.body).text();assert.match(reply,/fixture safe reply/);await hub.commit(out.route);return out;};

  await run();
  assert.equal(requests.length,3);
  assert.equal(requests[0].headed,false);
  assert.equal(requests[1].headed,false,'the vendor-name rewrite is tried before the neutral head');
  assert.equal(requests[2].headed,true);
  assert.notEqual(requests[1].conversation,requests[0].conversation);
  assert.notEqual(requests[2].conversation,requests[0].conversation);
  assert.equal(requests.at(-1).body.model,'fixture-chat');
  assert.equal(store.snapshot.accounts[0].status,'idle');

  await run();
  assert.equal(requests.length,4,'learned system-head preference should avoid a refused first attempt');
  assert.equal(requests.at(-1).headed,true);
  assert.equal(store.snapshot.accounts[0].status,'idle');

  mode='reject-all';
  await assert.rejects(()=>hub.execute(request,signal),e=>e.status===400&&e.channelReject===true&&e.code==='channel_reject');
  const after=store.snapshot.accounts[0];
  assert.equal(after.status,'idle');
  assert.ok(!(after.cooldownUntil>Date.now()),'a refused request body must not freeze the account');
  assert.equal(requests.filter(r=>r.headed).length>=3,true);
  assert.ok(requests.length>=5,'ladder should try further transforms after the refused preferred head');

  mode='normal';
  const before=requests.length;await run();
  assert.equal(requests.length,before+3,'after clearing the learned head, plain refusal should be rescued again');
  assert.equal(requests.at(-1).headed,true);
  await store.flush();
  console.log('PASS: channel refusal rescue, learned system head, no account cooldown, and recovery');
} finally {
  if(server){server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));}
  await rm(tmp,{recursive:true,force:true});
}
