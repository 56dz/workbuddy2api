import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { WorkBuddy } from '../src/upstream.mjs';
import { Hub } from '../src/gateway.mjs';
import { createFeatures, bodyJson } from '../src/features.mjs';

process.env.WB2API_ADMIN_PASSWORD ||= 'test-only-local-admin-2026';
const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb2api-optin-'));
const servers = [];
const log = (...args) => process.stdout.write(args.map(String).join(' ') + '\n');
const send = (res, status, value) => {
  const raw = JSON.stringify(value);
  if (!res.headersSent) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Length', Buffer.byteLength(raw));
  }
  res.end(raw);
};
try {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push({ url: req.url, body: raw ? JSON.parse(raw) : null, headers: req.headers });
    const json = x => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(x)); };
    if (req.url === '/agenttool/v1/search') return json({ code: 0, data: { results: [{ url: 'https://example.com/a', title: 'A' }, { url: 'https://example.com/a' }, { url: 'https://example.com/b' }] } });
    if (req.url === '/agenttool/v1/agentic_search') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); return res.end('event: done\ndata: ' + JSON.stringify({ synthesis: { content: 'See [A](https://example.com/a).' } }) + '\n\n'); }
    if (req.url === '/v3/config') return json({ code: 0, data: { models: [
      { id: 'image-1', tags: ['text-to-image'] },
      { id: 'video-1', tags: ['text-to-video'], videoGeneration: { minSeconds: 1, maxSeconds: 60, defaultSeconds: 5, defaultResolution: '720p', resolutions: ['720p', '1080p'], aspectRatios: ['16:9'], allowAspectRatio: true } },
    ] } });
    if (req.url === '/v2/images/generations') return json({ code: 0, data: { created: 100, data: [{ url: 'https://example.com/image.png' }], usage: { credit: 7 } } });
    if (req.url === '/v2/videos/generations') return json({ code: 0, data: { id: 'task-1', status: 'processing' } });
    if (req.url === '/v2/videos/tasks') return json({ code: 0, data: { status: 'completed', data: [{ url: 'https://example.com/movie.mp4' }], usage: { credit: 9 } } });
    json({});
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  servers.push(upstream);
  const base = 'http://127.0.0.1:' + upstream.address().port;
  const store = new Store(path.join(tmp, 'data'));
  await store.init();
  const a = { uid: 'optin', accessToken: 'fixture-optin', refreshToken: 'fixture-refresh', refreshExpiresAt: Date.now() + 600000, domain: 'codebuddy.cn', region: 'cn', extra: { base }, enabled: true };
  store.snapshot.accounts.push(a);
  store.snapshot.selected = 'optin';
  await store.saveAccount(a);
  const up = new WorkBuddy(store);
  const f = createFeatures({ store, up, hub: new Hub(store, up) });
  const api = http.createServer(async (req, res) => {
    try {
      const sub = new URL(req.url, 'http://localhost').pathname;
      if (req.method !== 'POST' && sub !== '/v1/media/models') return send(res, 405, { error: 'POST' });
      if (sub === '/v1/web/search') { const b = await bodyJson(req); return send(res, 200, { ok: true, ...await f.search(b.query, { maxResults: b.max_results ?? b.maxResults }) }); }
      if (sub === '/v1/media/models') return send(res, 200, { models: await f.mediaCatalog(AbortSignal.timeout(2000)) });
      if (sub === '/v1/images/generations') return send(res, 200, await f.image(await bodyJson(req), AbortSignal.timeout(2000)));
      if (sub === '/v1/videos/generations') return send(res, 200, await f.video(await bodyJson(req), AbortSignal.timeout(2000)));
      if (sub === '/v1/videos/tasks') { const b = await bodyJson(req); return send(res, 200, { id: b.task_id, ...await f.video({ ...b, wait: false, poll: false }, AbortSignal.timeout(2000), true) }); }
      send(res, 404, { error: 'not found' });
    } catch (e) { log('endpoint error:', e.code || e.message); if (!res.headersSent) send(res, e.status || 502, { error: e.code || 'upstream_error', message: e.message }); }
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  servers.push(api);
  const root = 'http://127.0.0.1:' + api.address().port;
  const post = (p, body) => fetch(root + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const get = p => fetch(root + p);
  assert.equal((await get('/v1/web/search?query=a')).status, 405);
  assert.equal((await post('/v1/web/search', { query: '' })).status, 400);
  const q1 = await post('/v1/web/search', { query: 'test' });
  assert.equal(q1.status, 403);
  assert.equal((await get('/v1/media/models')).status, 403);
  assert.equal((await post('/v1/images/generations', { model: 'image-1', prompt: 'x' })).status, 403);
  assert.equal(seen.length, 0);
  await store.mutate(s => { s.permissions.searchAgent = true; s.search.agentic = true; });
  const g = await post('/v1/web/search', { query: 'test', max_results: 1 });
  log('agentic denied', g.status, await g.clone().text());
  assert.equal(g.status, 403);
  assert.equal((await post('/v1/web/search', { query: 'test' })).status, 403);
  await store.mutate(s => { s.permissions.agentic = true; s.search.agentic = true; });
  const agent = await post('/v1/web/search', { query: 'test' });
  log('agentic allowed', agent.status, await agent.clone().text());
  assert.equal(agent.status, 200);
  assert.equal((await agent.json()).sources[0].url, 'https://example.com/a');
  const aSearch = seen.at(-1);
  assert.equal(aSearch.url, '/agenttool/v1/agentic_search');
  assert.equal(aSearch.body.search_mode, 2);
  assert.equal(aSearch.headers['x-requested-with'], 'XMLHttpRequest');
  assert.equal(aSearch.headers.origin, 'https://www.codebuddy.cn');
  await store.mutate(s => { s.search.agentic = false; });
  for (const [n, want] of [[1, 1], [3, 2], [undefined, 2]]) {
    const rr = await post('/v1/web/search', { query: 'test', ...(n === undefined ? {} : { max_results: n }) });
    log('normal', n, rr.status, await rr.clone().text());
    assert.equal(rr.status, 200);
    const result = await rr.json();
    assert.equal(result.sources.length, want);
    assert.ok(result.sources.every(x => x.url === 'https://example.com/a' || x.url === 'https://example.com/b'));
    assert.equal(seen.at(-1).headers['x-requested-with'], 'XMLHttpRequest');
  }
  await store.mutate(s => { s.permissions.media = true; });
  const catal = await get('/v1/media/models');
  log('media catalog', catal.status, await catal.clone().text());
  assert.equal(catal.status, 200);
  const image = await post('/v1/images/generations', { model: 'image-1', prompt: 'x' });
  log('image', image.status, await image.clone().text());
  assert.equal(image.status, 200);
  const img = await image.json();
  assert.ok(img.url || img.data || img.images || img.output);
  const body = seen.at(-1).body;
  assert.equal(body.model, 'image-1');
  const job = await post('/v1/videos/generations', { model: 'video-1', prompt: 'x' });
  log('video submit', job.status, await job.clone().text());
  assert.equal(job.status, 200);
  const id = (await job.json()).id;
  assert.ok(id);
  const wait = await post('/v1/videos/tasks', { task_id: id });
  log('video poll', wait.status, await wait.clone().text());
  assert.equal(wait.status, 200);
  assert.match(await wait.text(), /movie\.mp4/);
  assert.equal(seen.at(-1).body.task_id, 'task-1');
  log('PASS opt-in permissions/search/media/video gateway mock');
} finally {
  for (const s of servers.reverse()) await new Promise(r => { s.close(r); s.closeAllConnections?.(); });
  await rm(tmp, { recursive: true, force: true });
}
