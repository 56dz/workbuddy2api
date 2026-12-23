import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Regression: updating the login dialog's waiting view must not clear its
// "login" kind, otherwise dialogClosed() stops the poll before its first call.
const source = fs.readFileSync('public/app.js', 'utf8');
const start = source.indexOf('function setDocument(');
const end = source.indexOf('function closeDialog(');
assert.ok(start >= 0 && end > start, 'dialog helper functions are present');
const dialog = {dataset: {kind: ''}, showModal() { this.open = true; }};
const body = {innerHTML: ''};
const title = {textContent: ''};
const context = vm.createContext({dialog, $: selector => ({'#dialog-body': body, '#dialog-title': title})[selector]});
vm.runInContext(source.slice(start, end) + '\nglobalThis.popup = popup; globalThis.setDocument = setDocument;', context);
context.popup('添加 WorkBuddy 账号', '<p>form</p>', 'login');
assert.equal(dialog.dataset.kind, 'login');
const begin = source.slice(source.indexOf('async function beginAuthorization('), source.indexOf('\nfunction renderKeys'));
assert.match(begin, /setDocument\([\s\S]*?, 'login'\);/);
context.setDocument('<p>waiting</p>', 'login');
assert.equal(dialog.dataset.kind, 'login');
assert.equal(body.innerHTML, '<p>waiting</p>');

// The login window must be opened synchronously on the submit click, before the
// network await that can consume the browser's user-activation window.
const submitStart = source.indexOf("dialog.addEventListener('submit'");
const openAt = source.indexOf("window.open('about:blank'", submitStart);
const startAt = source.indexOf("await request('/accounts/login/start'", submitStart);
assert.ok(openAt > submitStart && startAt > openAt, 'popup must open before login/start is awaited');
const rendered = {};
const beginContext = vm.createContext({
  state: {}, stopPolling: {poll: 0}, openUrl: undefined, pollTimer: undefined,
  escapeHTML: value => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'),
  setDocument(html, kind) { rendered.html = html; rendered.kind = kind; },
  navigator: {clipboard: {writeText: async () => {}}},
  setTimeout: () => 1, clearTimeout: () => {}
});
vm.runInContext(begin + '\nglobalThis.beginAuthorization = beginAuthorization;', beginContext);
const official = 'https://www.codebuddy.cn/login?platform=workbuddy&state=fixture-state';
let focused = false, closed = false;
const popup = {closed: false, opener: {}, location: {href: ''}, focus() { focused = true; }, close() { closed = true; }};
await beginContext.beginAuthorization('codebuddy.cn', 'fixture-login', official, popup);
assert.equal(popup.location.href, official, 'the pre-opened window is navigated to the official login');
assert.equal(popup.opener, null, 'the authorization window must not keep an opener reference');
assert.equal(focused, true);
assert.equal(closed, false);
assert.equal(rendered.kind, 'login');
assert.match(rendered.html, /登录页面已在新窗口打开/);
await beginContext.beginAuthorization('codebuddy.cn', 'fixture-login', official, null);
assert.match(rendered.html, /浏览器未能自动打开新窗口/);
assert.match(rendered.html, /href="https:\/\/www\.codebuddy\.cn\/login\?platform=workbuddy&amp;state=fixture-state"/);
console.log('PASS login dialog keeps polling kind, opens popup on the user click, and handles blocked popups');
