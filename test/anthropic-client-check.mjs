// Local-only regressions for Anthropic clients: request hints and native SSE framing.
import assert from 'node:assert/strict';
import { anthropicRequest } from '../src/relay.mjs';
import { openResponse, formatBuffered } from '../src/respond.mjs';

const original = {
  model: 'deepseek-fixture', stream: true, max_tokens: 512, metadata: {user_id: 'fixture'},
  system: [{type: 'text', text: 'top level', cache_control: {type: 'ephemeral'}}],
  thinking: {type: 'enabled', budget_tokens: 128}, output_config: {effort: 'high'},
  tool_choice: {type: 'auto', disable_parallel_tool_use: true},
  tools: [
    {name: 'lookup', description: 'fixture', input_schema: {type: 'object', properties: {query: {type: 'string'}}}},
    {name: 'plain'},
  ],
  messages: [
    {role: 'system', content: 'legacy system'},
    {role: 'developer', content: [{type: 'text', text: 'developer text'}]},
    {role: 'ctx', content: 'legacy context'},
    {role: 'msg', content: 'legacy message'},
    {role: 'user', content: [{type: 'text', text: 'hello', cache_control: {type: 'ephemeral'}}]},
    {role: 'assistant', content: [
      {type: 'thinking', thinking: 'prior reasoning', signature: 'ignored'},
      {type: 'text', text: 'checking', cache_control: {type: 'ephemeral'}},
      {type: 'tool_use', id: 'call_1', name: 'lookup', input: {query: 'x'}, cache_control: {type: 'ephemeral'}},
    ]},
    {role: 'user', content: [{type: 'tool_result', tool_use_id: 'call_1', content: [{type: 'text', text: 'found'}], cache_control: {type: 'ephemeral'}}]},
  ],
};
const snapshot = JSON.stringify(original);
const converted = await anthropicRequest(original);
assert.equal(JSON.stringify(original), snapshot, 'request hints must not mutate the caller payload');
assert.equal(converted.model, original.model);
assert.equal(converted.stream, true);
assert.equal(converted.message_history, original.messages);
assert.deepEqual(converted.messages[0], {role: 'system', content: 'top level\n\nlegacy system\n\ndeveloper text'});
assert.deepEqual(converted.messages.slice(1, 4).map(m => [m.role, m.content]), [['user', 'legacy context'], ['user', 'legacy message'], ['user', 'hello']]);
assert.deepEqual(converted.messages[4], {role: 'assistant', content: 'checking', tool_calls: [{id: 'call_1', type: 'function', function: {name: 'lookup', arguments: '{"query":"x"}'}}]});
assert.deepEqual(converted.messages[5], {role: 'tool', tool_call_id: 'call_1', content: 'found'});
assert.equal(converted.tools[0].function.parameters.type, 'object');
assert.deepEqual(converted.tools[1].function.parameters, {type: 'object', properties: {}});
assert.equal(converted.tool_choice, 'auto');
assert.equal(converted.metadata, undefined);
assert.equal(converted.thinking.type, 'enabled');
assert.equal(converted.reasoning_effort, 'high');
for (const bad of [
  {model: 'm', messages: [{role: 'robot', content: 'no'}]},
  {model: 'm', messages: [{role: 'system', content: 'only system'}]},
  {model: 'm', messages: []},
  {model: 'm', messages: [{role: 'user', content: 'x', cache_control: {type: 'ephemeral'}}], tools: [{type: 'custom', name: 'x'}]},
]) await assert.rejects(() => anthropicRequest(bad), e => e.status === 400);

const frame = o => 'data: ' + JSON.stringify(o) + '\n\n';
const encoder = new TextEncoder();
const parts = [
  frame({choices: [{index: 0, delta: {role: 'assistant', content: 'hello'}, finish_reason: null}]}),
  frame({choices: [{index: 0, delta: {}, finish_reason: 'stop'}]}),
  'data: [DONE]\n\n',
];
const stream = new ReadableStream({start(c) { for (const p of parts) c.enqueue(encoder.encode(p)); c.close(); }});
let rawOutput = '';
const writer = {headersSent: false, writeHead() { this.headersSent = true; }, write(s) { rawOutput += s; }, end() {}};
await openResponse({response: {body: stream, upstreamId: 'fixture'}, writer, protocol: 'messages', model: 'deepseek-fixture', abort: new AbortController().signal, onComplete: async () => {}});
const blocks = rawOutput.split('\n\n').filter(Boolean);
const events = blocks.filter(x => x.startsWith('event: '));
assert.ok(events.length > 0, 'Anthropic streaming must use named SSE events');
for (const block of events) {
  const m = block.match(/^event: ([^\n]+)\ndata: (.+)$/s);
  assert.ok(m, 'each named SSE event must be followed by its data line');
  assert.equal(m[1], JSON.parse(m[2]).type);
}
const parsed = events.map(x => JSON.parse(x.slice(x.indexOf('data: ') + 6)));
assert.deepEqual(parsed.map(x => x.type), ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
assert.equal(parsed[0].message.type, 'message');
assert.equal(parsed[0].message.role, 'assistant');
assert.equal(parsed[2].delta.text, 'hello');
assert.equal(parsed[4].usage.output_tokens, 0);
const buffered = await formatBuffered({text: 'hello', finish: 'stop', usage: {prompt_tokens: 3, completion_tokens: 1}}, 'messages', 'deepseek-fixture');
assert.equal(buffered[0].type, 'message_start');
assert.equal(buffered[0].message.id.startsWith('msg_'), true);
assert.equal(buffered.at(-1).type, 'message_stop');
console.log('PASS: Anthropic client compatibility (message roles, hints, named SSE events)');
