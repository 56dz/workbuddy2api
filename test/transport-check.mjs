import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store, HttpError } from '../src/store.mjs';
import { WorkBuddy, decodeJwt } from '../src/upstream.mjs';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb2api-transport-check-'));
try {
  const store = new Store(tmp);
  await store.init();
  const first = store.mutate(async s => {
    await new Promise(resolve => setTimeout(resolve, 10));
    s.pool.cooldownSeconds = 17;
    return { credential: 'returned-to-caller' };
  });
  const second = store.mutate(s => {
    s.pool.rotate = false;
    return 'second-result';
  });
  assert.deepEqual(await first, { credential: 'returned-to-caller' });
  assert.equal(await second, 'second-result');
  assert.equal(store.snapshot.pool.cooldownSeconds, 17);
  const saved = JSON.parse(await readFile(path.join(tmp, 'state.json'), 'utf8'));
  assert.equal(saved.pool.cooldownSeconds, 17);
  assert.equal(saved.pool.rotate, false);

  const jwt = exp => 'eyJhbGciOiJub25lIn0.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.sig';
  const futureToken = jwt(Math.floor(Date.now() / 1000) + 3600);
  assert.ok(decodeJwt(futureToken).exp);
  const up = new WorkBuddy(store);
  const credential = { uid: 'unit-account', domain: 'www.codebuddy.cn', region: 'cn', accessToken: futureToken, refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3600000 };
  const normalized = up.creds(credential);
  assert.equal(normalized.expiresAt, undefined);
  let refreshCalls = 0;
  up.refresh = async () => { refreshCalls++; throw new Error('unexpected refresh'); };
  const fresh = await up.fresh(normalized);
  assert.equal(refreshCalls, 0, 'a future JWT without expiresAt must not refresh');
  assert.equal(fresh.uid, 'unit-account');
  assert.equal(fresh.accessToken, futureToken);

  const expiredToken = jwt(Math.floor(Date.now() / 1000) - 60);
  up.refresh = async a => { refreshCalls++; return { ...a, accessToken: futureToken }; };
  const updated = await up.fresh({ ...normalized, accessToken: expiredToken });
  assert.equal(refreshCalls, 1, 'an expired JWT should refresh once');
  assert.equal(updated.uid, 'unit-account');
  assert.equal(updated.accessToken, futureToken);

  let calls = 0;
  const retried = await up.withRetry(normalized, async c => {
    calls++;
    if (calls === 1) throw new HttpError(401, 'synthetic auth failure');
    return c;
  });
  assert.equal(calls, 2);
  assert.equal(refreshCalls, 2);
  assert.equal(retried.uid, 'unit-account');
  assert.equal(retried.accessToken, futureToken);
  console.log('PASS store mutation results, JWT expiry handling and transport credential refresh');
} finally {
  await rm(tmp, { recursive: true, force: true });
}
