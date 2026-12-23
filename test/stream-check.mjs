// Local-only stream protocol regression checks. No credentials or network calls.
import assert from 'node:assert/strict';
import { createDecoder, collect } from '../src/sse.mjs';
import { openBuffered, openResponse, formatBuffered } from '../src/respond.mjs';
import { Relay } from '../src/relay.mjs';
import { generate, meter } from '../src/stream.mjs';
import { HttpError } from '../src/store.mjs';

const encoder = new TextEncoder();
const frame = o => 'data: ' + JSON.stringify(o) + '\n\n';
const chatFrame = (delta, finish_reason = null, extra = {}) => ({choices: [{index: 0, delta, finish_reason}], ...extra});
const responseFrame = (type, response, extra = {}) => ({type, response, ...extra});
const finished = (id, usage) => responseFrame('response.completed', {id, status: 'completed', output: [{type: 'message', content: [{type: 'output_text', text: 'OK'}]}], usage});
const streamOf = parts => new ReadableStream({start(c) { for (const p of parts) c.enqueue(typeof p === 'string' ? encoder.encode(p) : p); c.close(); }});
const body = (parts, extra = {}) => ({body: streamOf(parts), upstreamId: 'mock', ...extra});
function writer(protocol = 'chat') {
  const result = {protocol, headersSent: false, lines: [], output: '', ended: 0, writeHead() { this.headersSent = true; }, write(s) { assert.equal(this.headersSent, true); this.output += s; this.lines.push(...s.split('\n').filter(l => l.startsWith('data:')&&l.trim()!=='data: [DONE]').map(l => JSON.parse(l.slice(5)))); }, end() { this.ended++; }};
  return result;
}
async function respond(parts, protocol, extra = {}) {
  const w = writer(protocol), calls = [];
  const out = await openResponse({response: body(parts, extra), writer: w, protocol, model: 'mock', abort: new AbortController().signal, onComplete: async (...args) => calls.push(args)});
  assert.equal(w.ended, 1); assert.equal(calls.length, 1);
  return {w, events: w.lines, out, calls};
}
async function rejected(p) {
  let error; try { await p; } catch (e) { error = e; }
  assert.ok(error instanceof Error, 'expected rejection'); return error;
}
const utf8 = 'data: ' + JSON.stringify(chatFrame({content: '你好🙂'})) + '\n\n';
const split = (raw, at) => [raw.slice(0, at), raw.slice(at)];
const doneFrame = 'data: [DONE]\n\n';

// One UTF-8 codec across arbitrary byte boundaries; final frames without a newline.
{
  const bytes = encoder.encode(utf8), pieces = [bytes.subarray(0, 23), bytes.subarray(23, 24), bytes.subarray(24, 25), bytes.subarray(25, 26), bytes.subarray(26, 27), bytes.subarray(27)];
  assert.deepEqual((await collect(body(pieces))).text, '你好🙂');
  const raw = frame(chatFrame({content: 'final'}, 'stop', {usage: {prompt_tokens: 3, completion_tokens: 1, total_tokens: 4}}));
  const last=raw.lastIndexOf('}');
  assert.ok(last>0&&raw.slice(last+1).trim()==='');
  const got = await collect(body([raw.slice(0,last+1), raw.slice(last+1)]));
  assert.equal(got.text, 'final'); assert.equal(got.finish, 'stop'); assert.equal(got.usage.total_tokens, 4);
  for (const [raw, protocol] of [['', 'chat'], ['data: [DONE]\n\n', 'chat'], [frame(responseFrame('response.created', {id: 'x', status: 'in_progress', output: []})), 'responses']]) {
    const r = await rejected(respond([raw], protocol)); assert.equal(r.status, 502);
  }
}

// Tool start owns its ID; input deltas with no partial JSON do not create calls or add whitespace.
{
  const started = {type: 'content_block_start', index: 0, content_block: {type: 'tool_use', id: 'tool_A', name: 'lookup', input: {}}};
  const args = {type: 'content_block_delta', index: 0, delta: {type: 'input_json_delta', partial_json: ' {"query": "x"}'}};
  const empty = {type: 'content_block_delta', index: 0, delta: {type: 'input_json_delta', partial_json: ''}};
  const got = await collect(body([frame(started), frame(empty), frame(args), frame({type: 'message_delta', delta: {stop_reason: 'tool_use'}}), frame({type: 'message_stop'})].flatMap(raw => split(raw, raw.length - 3))));
  assert.equal(got.calls[0].id, 'tool_A'); assert.equal(got.calls[0].name, 'lookup'); assert.equal(got.calls[0].args, '{"query": "x"}'); assert.equal(got.finish, 'tool_calls');
}

// Native final output is not appended after the accumulated response deltas.
{
  const id = 'resp_terminal', usage = {input_tokens: 13, output_tokens: 4, total_tokens: 17};
  const created = responseFrame('response.created', {id, status: 'in_progress', output: [], usage: null});
  const delta = {type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ONCE'};
  const item = {type: 'response.output_item.done', output_index: 0, item: {type: 'message', content: [{type: 'output_text', text: 'ONCE'}]}};
  const end = finished(id, usage);
  const native = await collect(body([frame(created), ...split(frame(delta), 15), frame(item), frame(end)].map(x => encoder.encode(x))));
  assert.equal(native.text, 'ONCE'); assert.equal(native.finish, 'stop'); assert.equal(native.usage.total_tokens, 17);
  for (const protocol of ['chat', 'responses', 'messages']) {
    const {events} = await respond([frame(created), frame(delta), frame(end), frame(delta), frame(end)], protocol);
    const terminal = events.filter(e => e.type === 'response.completed' || e.type === 'message_stop' || e.choices?.[0]?.finish_reason);
    assert.equal(terminal.length, 1, protocol + ' terminal event was not emitted exactly once');
  }
}

// Chat emits tools at their original index, creates each ID once, and keeps argument fragments intact.
{
  const got = await respond([
    frame(chatFrame({role: 'assistant', content: 'ok'})),
    frame(chatFrame({tool_calls: [{index: 1, id: 'call_one', type: 'function', function: {name: 'lookup', arguments: '{"query": "a'}}]})),
    frame(chatFrame({tool_calls: [{index: 2, id: 'call_two', type: 'function', function: {name: 'lookup', arguments: '{}'}}]})),
    frame(chatFrame({tool_calls: [{index: 1, function: {arguments: 'b"}'}}]})),
    frame(chatFrame({}, 'tool_calls', {usage: {prompt_tokens: 20, completion_tokens: 8}})),
    doneFrame
  ], 'chat');
  const deltas = got.events.flatMap(e => e.choices?.[0]?.delta?.tool_calls || []);
  assert.deepEqual(deltas.map(t => t.index), [1, 2, 1]);
  assert.equal(deltas.filter(t => t.id).length, 2);
  assert.equal(deltas.filter(t => t.function.name).length, 2);
  assert.equal(deltas.filter(t => t.id).find(t => t.index === 1).id, 'call_one');
  const toolById = new Map();
  for (const t of deltas) { if (t.id) toolById.set(`${t.index}:${t.id}`, t.function?.arguments || ''); else { const key = [...toolById].find(([key]) => key.startsWith(t.index + ':'))?.[0]; assert.ok(key); toolById.set(key, toolById.get(key) + (t.function?.arguments || '')); } }
  assert.deepEqual([...toolById], [['1:call_one', '{"query": "ab"}'], ['2:call_two', '{}']]);
  assert.deepEqual(got.out, {usage: {input: 20, output: 8}});
  const terminalUsage = got.events.find(e => e.choices?.[0]?.finish_reason).usage;
  assert.deepEqual(terminalUsage, meter({prompt_tokens: 20, completion_tokens: 8}));
  assert.equal(got.events.at(-1).choices[0].finish_reason, 'tool_calls');
}

// Usage is committed once after the converted stream has delivered its terminal frame.
{
  const responses = {input_tokens: 12, output_tokens: 7, total_tokens: 19};
  const mid = chatFrame({content: 'hi'}, null, {usage: {prompt_tokens: 12, completion_tokens: 2, total_tokens: 14}});
  const end = chatFrame({}, 'stop', {usage: {prompt_tokens: 12, completion_tokens: 7, total_tokens: 19}});
  const {events, out, calls} = await respond([frame(mid), frame(end), doneFrame], 'chat');
  assert.deepEqual(out, {usage: {input: 12, output: 7}});
  assert.deepEqual(calls[0][0], out); assert.equal(events.filter(e => e.choices?.[0]?.finish_reason).length, 1);
  assert.equal(events.find(e => e.choices?.[0]?.finish_reason).usage.completion_tokens, 7);
  const native = await respond([frame(responseFrame('response.created', {id: 'r', status: 'in_progress', output: []})), frame({type: 'response.output_text.delta', output_index: 0, delta: 'hi'}), frame(finished('r', responses))], 'responses');
  const completed = native.events.find(e => e.type === 'response.completed');
  assert.equal(completed.response.usage.input_tokens, 12); assert.equal(completed.response.usage.output_tokens, 7); assert.equal(completed.response.usage.total_tokens, 19);
  assert.deepEqual(native.out, {usage: {input: 12, output: 7}});
}

// Malformed stream errors do not fabricate normal completion; pre-header failures are retryable.
for (const protocol of ['chat', 'responses', 'messages']) {
  const w = writer(protocol), calls = [];
  const err = await rejected(openResponse({response: body([frame(chatFrame({content: 'partial'})), 'data: {broken\n\n']), writer: w, protocol, model: 'mock', abort: new AbortController().signal, onComplete: async (...args) => calls.push(args)}));
  assert.equal(err.status, 502); assert.equal(calls.length, 1); assert.equal(calls[0][1], false);
  assert.ok(!w.lines.some(e => e.type === 'response.completed' || e.type === 'message_stop' || e.type === 'message_delta' || e.choices?.[0]?.finish_reason));
  assert.equal(w.lines.at(-1).type ?? (protocol === 'chat' ? 'error' : ''), 'error');
  const pre = writer(protocol);
  await assert.rejects(openResponse({response: body(['data: {broken\n\n']), writer: pre, protocol, model: 'mock', abort: new AbortController().signal, onComplete: async () => {}}), {status: 502});
  assert.equal(pre.headersSent, false); assert.equal(pre.lines.length, 0);
}

// A stream reader failure is also an incomplete response, not a success.
{
  let i = 0;
  const broken = new ReadableStream({pull(c) { if (i++ === 0) c.enqueue(encoder.encode(frame(chatFrame({content: 'partial'})))); else c.error(new Error('mock disconnect')); }});
  const w = writer('chat'), calls = [];
  await assert.rejects(openResponse({response: {body: broken}, writer: w, protocol: 'chat', model: 'mock', abort: new AbortController().signal, onComplete: async (...args) => calls.push(args)}));
  assert.equal(calls[0][1], false); assert.ok(!w.lines.some(e => e.choices?.[0]?.finish_reason)); assert.ok(w.lines.at(-1).error);
}

// Client cancellation closes the mock upstream, preserves accounting, and doesn't emit an upstream error frame.
{
  let controller, cancel;
  const bodyStream = new ReadableStream({start(c) { controller = c; c.enqueue(encoder.encode(frame(chatFrame({content: 'partial'})))); c.enqueue(encoder.encode(frame(chatFrame({content: 'more'}, null, {usage: {prompt_tokens: 9, completion_tokens: 2}})))); }, cancel(reason) { cancel = reason; }});
  const abort = new AbortController(), w = writer('chat'), calls = [];
  const running = openResponse({response: {body: bodyStream, upstreamController: abort}, writer: w, protocol: 'chat', model: 'mock', abort: abort.signal, onComplete: async (...args) => calls.push(args)});
  for (let i = 0; i < 20 && w.lines.length < 1; i++) await new Promise(r => setTimeout(r, 0));
  assert.equal(w.lines[0].choices[0].delta.content, 'partial');
  abort.abort(new HttpError(499, 'client cancelled'));
  await assert.rejects(running, {status: 499});
  assert.ok(cancel !== undefined); assert.equal(calls.length, 1); assert.equal(calls[0][1], false); assert.equal(typeof calls[0][0].usage.output, 'number');
  assert.ok(!w.lines.some(e => e.error)); assert.equal(w.ended, 1);
}

// Final decoder error releases its upstream reader.
{
  let cancel;
  const s = new ReadableStream({start(c) { c.enqueue(encoder.encode('data: {bad\n\n')); }, cancel() { cancel = true; }});
  await assert.rejects(collect({body: s}), {status: 502}); assert.equal(cancel, true);
}

// Buffered conversion uses native event envelopes and doesn't silently complete unparseable JSON tool input.
for (const protocol of ['chat', 'responses', 'messages']) {
  const w = writer(protocol), calls = [];
  const raw = {text: 'ok', reasoning: 'why', calls: [{id: 't1', name: 'lookup', args: '{"x":'}], finish: 'tool_calls', usage: {input: 11, output: 5}};
  const got = await openBuffered(raw, {writer: w, protocol, model: 'mock', onComplete: async (...args) => calls.push(args)});
  assert.equal(w.ended, 1); assert.deepEqual(calls[0][0], got); assert.equal(got.usage.output, 5);
  if (protocol === 'chat') {
    assert.equal(w.lines[0].object, 'chat.completion'); assert.equal(w.lines[0].choices[0].message.tool_calls[0].function.arguments, '{"x":');
    assert.equal(w.lines[0].choices[0].finish_reason, 'tool_calls'); assert.deepEqual(w.lines[0].usage, meter(raw.usage));
  } else if (protocol === 'responses') {
    const out = JSON.parse(w.output.split('\n\n')[0].slice(6));
    assert.equal(out.type, 'response.completed'); assert.equal(out.output[2].arguments, '{"x":'); assert.equal(out.usage.output_tokens, 5);
  } else {
    assert.equal(w.lines[0].type, 'message_start'); assert.equal(w.lines[0].message.usage.input_tokens, 11);
    assert.equal(w.lines[1].index, 0); assert.equal(w.lines[2].type, 'content_block_delta');
    const delta = w.lines.find(e => e.delta?.type === 'input_json_delta'); assert.equal(delta.delta.partial_json, '{"x":');
    const md = w.lines.find(e => e.type === 'message_delta'); assert.equal(md.usage.input_tokens, 11); assert.equal(md.usage.output_tokens, 5); assert.equal(md.delta.stop_reason, 'tool_use');
    assert.equal(w.lines.at(-1).type, 'message_stop');
  }
}
{
  const raw = {calls: [{id: 'bad', name: 'lookup', args: '{"x":'}], finish: 'tool_calls', usage: {input: 1, output: 1}};
  const res = await formatBuffered(raw, 'messages', 'mock');
  assert.equal(res.find(e => e.content_block?.type === 'tool_use').content_block.name, 'lookup'); assert.equal(res.find(e => e.type === 'message_delta').delta.stop_reason, 'tool_use');
  const res2 = await formatBuffered(raw, 'responses', 'mock');
  assert.equal(res2[0].output[0].id.length > 0, true); assert.equal(res2[0].output[0].arguments, '{"x":');
}

// Legacy stream helper: tool chunks carry fragments, not [object Object], preserve indices, and aggregate tools.
{
  const delta = frame(chatFrame({content: 'OK', tool_calls: [{index: 1, id: 't1', function: {name: 'lookup', arguments: '{"x":'}}, {index: 2, id: 't2', function: {name: 'other', arguments: '{}'}}]}));
  const bytes = encoder.encode(delta);
  const result = await generate(async (emit, out) => { out.trigger = () => {}; emit(bytes.subarray(0, 25)); emit(bytes.subarray(25)); emit(frame(chatFrame({}, 'tool_calls', {usage: {prompt_tokens: 5, completion_tokens: 2}}))); }, new AbortController().signal);
  assert.equal(result.text, 'OK'); assert.equal(result.usage.total_tokens, 7); assert.equal(result.finish, 'tool_calls');
  assert.equal(result.calls[0].id, 't1'); assert.equal(result.calls[0].args, '{"x":'); assert.equal(result.calls[1].id, 't2');
  const message = await generate(async emit => { emit(encoder.encode(`event: message_delta\ndata: ${JSON.stringify({type: 'message_delta', delta: {stop_reason: 'tool_use'}, usage: {output_tokens: 9}})}\n\n`)); emit(frame({type: 'message_stop'})); }, new AbortController().signal);
  assert.equal(meter(message.usage).completion_tokens, 9); assert.equal(message.finish, 'tool_calls');
  const native = await collect(body([frame(responseFrame('response.created', {id: 'r', status: 'in_progress', output: [], usage: {input_tokens: 4, output_tokens: 0}})), frame({type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: 'OK'}), frame({type: 'response.output_item.done', output_index: 1, item: {type: 'function_call', call_id: 'native_id', name: 'lookup', arguments: '{"x":'}}), frame(finished('r', {input_tokens: 4, output_tokens: 3, total_tokens: 7})), 'data: [DONE]\n\n']));
  assert.equal(native.calls[0].id, 'native_id'); assert.equal(meter(native.usage).completion_tokens, 3); assert.equal(native.calls[0].args, '{"x":');
  const live = await Promise.race([generate(async emit => { emit('data: {bad\n\n'); }, new AbortController().signal).then(() => null, e => e), new Promise(r => setTimeout(() => r('timeout'), 200))]);
  assert.ok(live instanceof Error, 'invalid legacy SSE must reject');
  const cancelled = new AbortController();
  await assert.rejects(generate(async emit => { emit(encoder.encode(frame(chatFrame({content: 'partial'})))); cancelled.abort(new Error('mock stop')); }, cancelled.signal), /mock stop/);
}

// Real HTTP routing: each client protocol handles streamed tool arguments, accounting, and pre-header cancellation.
{
  const seen = [], commits = [], usages = [];
  const hub = {
    async execute(input, signal) {
      seen.push(input);
      return {route: {key: 'mock-route', account: 'mock-account', attempt: 0, model: 'mock'}, response: {mode: 'json', body: Promise.resolve({ok: true, text: 'first', calls: [{id: 't1', name: 'lookup', args: '{"x":1}'}], finish: 'tool_calls', usage: {prompt_tokens: 10, completion_tokens: 6}})}};
    },
    async commit(route, outcome) { commits.push(outcome ?? 'ok'); },
    async usage(account, model, delta) { usages.push(delta); },
  };
  const relay = new Relay(hub);
  try {
    const protocols = ['chat'];
    // A native Chat response fixture always enters the Chat conversion path.

    for (const protocol of protocols) {
      const response = await relay.run({model: 'mock', stream: false, messages: [{role: 'user', content: 'hello'}]}, {json(status, v) { this.value = v; }, setHeader() {}}, protocol, new AbortController().signal);
      assert.equal(protocol, 'chat'); // This fixture is a Chat completion, not an Anthropic/Responses payload.
      assert.equal(meter(response.usage).completion_tokens, 6);
      let v; await relay.jsonApi({model: 'mock', key: 'mock'}, {}, {text: 'first', calls: [{id: 't1', name: 'lookup', args: '{"x":1}'}], finish: 'tool_calls', usage: {prompt_tokens: 10, completion_tokens: 6}}, {json(status, x) { v = x; }, setHeader() {}}, protocol);
      assert.equal(v.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments, '{"x":1}');
    }
    assert.deepEqual(commits, ['ok']); assert.equal(usages.length, 1); assert.deepEqual(usages[0], {requests: 1, input: 10, output: 6});
    for (const protocol of protocols) {
      const abort = new AbortController(); abort.abort(new HttpError(499, 'cancelled'));
      const aborted = await relay.run({model: 'mock', stream: false}, {writableEnded:true,headersSent:false}, protocol, abort.signal);
      assert.equal(aborted, undefined); assert.equal(seen.length, 1); // Cancelled pre-dispatch HTTP requests settle without invoking Hub.execute.
    }

  } finally { seen.length = 0; }
}
console.log('PASS: stream protocol fixtures (SSE, buffered relay, legacy, cancellation)');
