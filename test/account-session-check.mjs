import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';

// A saved refresh token belongs to the encrypted account record, not to the
// public account metadata in state.json. The admin UI must still report it.
const tmp = await mkdtemp(path.join(os.tmpdir(), 'wb2api-account-session-'));
let store;
try {
  store = new Store(tmp);
  await store.init();
  const metadata = {uid:'fixture-account',nickname:'Fixture User',domain:'codebuddy.cn',region:'cn',status:'idle',enabled:true,expiresAt:Date.now()+600000};
  const credential = {...metadata,accessToken:'fixture-access-not-real',refreshToken:'fixture-refresh-not-real',refreshExpiresAt:Date.now()+86400000};
  await store.saveAccount(credential);
  await store.mutate(s => {s.accounts.push(metadata);s.selected=metadata.uid;});
  const saved = await readFile(path.join(tmp,'state.json'),'utf8');
  assert.ok(!saved.includes(credential.refreshToken),'refresh token must stay encrypted in its account record');
  const signedIn = await store.publicState();
  assert.equal(signedIn.accounts[0].session,true,'a stored refresh token means the account has a saved login session');
  assert.ok(!JSON.stringify(signedIn).includes(credential.refreshToken),'public state must never expose a token');
  await store.saveAccount({...credential,accessToken:'',refreshToken:''});
  const signedOut = await store.publicState();
  assert.equal(signedOut.accounts[0].session,false,'an account without a refresh token is not a completed login');
  console.log('PASS account session status reflects encrypted login credentials');
} finally {
  await store?.flush();
  await rm(tmp,{recursive:true,force:true});
}
