'use strict';
const basePath = document.documentElement.dataset.basePath || '';
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const fmt = n => new Intl.NumberFormat('zh-CN').format(Number(n) || 0);
const time = (value, fallback = '—') => value ? new Intl.DateTimeFormat('zh-CN', {month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false}).format(new Date(value)) : fallback;
const state = { data:null, tab:'overview', dialog:null, busy:false, settingsDirty:false };
let toastTimeout, pollTimer, openUrl;
const login = $('#login'), app = $('#app'), dialog = $('#dialog'), message = $('#global-message'), notice = $('#notice');
const titles = { overview:'总览', accounts:'账号与模型', keys:'API 密钥', settings:'设置与路由' };

async function request(path, options = {}) {
  let response;
  try { response = await fetch(basePath + '/api' + path, {cache:'no-store', credentials:'same-origin', ...options, headers:options.body ? {'Content-Type':'application/json'}:{}}); }
  catch { throw new Error('无法连接服务，请确认服务仍在运行'); }
  let data = {};
  try { data = await response.json(); } catch { throw new Error(`服务返回无效响应（HTTP ${response.status}）`); }
  if (!response.ok) { const error = new Error(data.error?.message || `操作失败（HTTP ${response.status}）`); error.status = response.status; throw error; }
  return data;
}
function toast(text) { const node = $('#toast'); if (node.textContent === text && !node.hidden) { clearTimeout(toastTimeout); toastTimeout = setTimeout(() => { node.hidden = true; }, 3600); return; } node.textContent = text; node.hidden = false; clearTimeout(toastTimeout); toastTimeout = setTimeout(() => { node.hidden = true; }, 3600); }
function showNotice(text) { notice.textContent = text; notice.hidden = !text; }
function loginError(text) { const node = $('#login-error'); node.textContent = text; node.hidden = !text; }
function setDocument(html, kind = '') { dialog.dataset.kind = kind; delete dialog.dataset.key; $('#dialog-body').innerHTML = html; }
function popup(title, html, kind = '') { setDocument(html); dialog.dataset.kind = kind; $('#dialog-title').textContent = title; dialog.showModal(); }
function closeDialog() { dialog.close(); openUrl = undefined; state.dialog = null; }
$('#dialog-close').addEventListener('click', closeDialog);
dialog.addEventListener('click', event => { if (event.target === dialog) closeDialog(); });
dialog.addEventListener('close', () => { openUrl = undefined; state.dialog = null; });

async function checkLogin() {
  try {
    if ((await request('/auth/state')).authenticated) await refresh();
    else showLogin();
  } catch (error) { showLogin(); loginError(error.message); }
}
function showLogin() { app.hidden = true; login.hidden = false; state.data = null; stopPolling(); }
function switchTab(tab) {
  if (!titles[tab]) return;
  state.tab = tab;
  $$('[data-panel]').forEach(node => { node.hidden = node.dataset.panel !== tab; });
  $$('#tabs [data-tab]').forEach(node => { const active = node.dataset.tab === tab; node.classList.toggle('nav-active', active); node.setAttribute('aria-current', active ? 'page' : 'false'); });
  $('#page-title').textContent = titles[tab];
}

$('#login-form').addEventListener('submit', async event => {
  event.preventDefault(); const button = event.submitter || $('#login-form button[type=submit]'); button.disabled = true; loginError('');
  try { await request('/auth/login', {method:'POST', body:JSON.stringify({password:$('#admin-password').value})}); $('#admin-password').value = ''; await refresh(); }
  catch (error) { loginError(error.message); } finally { button.disabled = false; }
});
$('#logout').addEventListener('click', async () => { try { await request('/auth/logout', {method:'POST',body:'{}'}); } catch {} showLogin(); loginError(''); $('#admin-password').focus(); });
$('#refresh').addEventListener('click', () => refresh(true));
$('#tabs').addEventListener('click', event => { const button = event.target.closest('button[data-tab]'); if (button) switchTab(button.dataset.tab); });
notice.addEventListener('click', event => { if (event.target.closest('[data-dismiss]')) { notice.hidden = true; notice.textContent = ''; } });
document.addEventListener('click', event => {
  const tab = event.target.closest('main [data-tab]'); if (tab) switchTab(tab.dataset.tab);
  const copyNode = event.target.closest('[data-copy]'); if (copyNode) copyText(copyNode.dataset.copy, copyNode);
});

async function copyText(value, button) {
  try { await navigator.clipboard.writeText(value); toast('已复制到剪贴板'); }
  catch { try { const area = document.createElement('textarea'); area.value = value; area.style.position = 'fixed'; area.style.opacity = '0'; document.body.append(area); area.select(); const ok = document.execCommand('copy'); area.remove(); if (!ok) throw new Error(); toast('已复制到剪贴板'); } catch { toast('复制失败，请手动选择并复制'); } }
}

async function refresh(showToast = false) {
  if (state.busy) return;
  state.busy = true; $('#refresh').disabled = true;
  try {
    const data = await request('/state'); state.data = data; data.featureTimers = {}; maintainFeatureSlots(); message.hidden = true; login.hidden = true; app.hidden = false; render();
    $('#last-updated').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', {hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false});
    if (showToast) toast('数据已刷新');
  } catch (error) {
    if (error.status === 401) { showLogin(); loginError('登录已失效，请重新登录。'); }
    else { app.hidden = false; login.hidden = true; message.textContent = error.message; message.hidden = false; }
  } finally { state.busy = false; $('#refresh').disabled = false; }
}

function render() {
  const {data, tab} = state; if (data) { renderOverview(); renderAccounts(); renderKeys(); renderSettings(); }
  switchTab(tab);
}
function renderOverview() {
  const {usage, accounts, keys, models} = state.data;
  const enabled = accounts.filter(a => a.enabled).length;
  const available = new Set(models ? Object.values(models).flatMap(m => (m.available || []).map(model => model.id)) : []).size;
  const stat = (label, value, foot) => `<div class="metric"><span class="metric-label">${label}</span><strong class="metric-value">${value}</strong><span class="metric-foot">${foot}</span></div>`;
  $('#metrics').innerHTML = stat('可用账号', `${enabled}<span class="muted"> / ${accounts.length}</span>`, '上游账号池') + stat('已启用的密钥', fmt(keys.filter(k => k.enabled).length), `共 ${fmt(keys.length)} 个密钥`) + stat('成功请求', fmt(usage.requests), `累计 ${fmt((usage.input || 0) + (usage.output || 0))} tokens`) + stat('已发现模型', fmt(available), '来自已连接账号');
  $('#origin').textContent = window.location.origin + basePath + '/v1';
  $('#quick-start').innerHTML = accounts.some(a => a.enabled) ? (keys.some(k => k.enabled) ? '<p class="muted">使用已启用的 API 密钥即可选择账号的模型。支持 OpenAI Chat Completions、Anthropic Messages 和 Responses。</p>' : '<p class="muted">下一步：创建 API 密钥，然后用它连接你的客户端。</p>') : '<p class="muted">当前未配置模型。在「账号与模型」中添加 WorkBuddy 账号，然后启用模型。</p>';
  const history = [...(state.data.history || [])].reverse();
  $('#history').innerHTML = history.length ? history.map(row => `<div class="history-row"><span><span class="ok">●</span> ${escapeHTML(row.model || '模型请求')}</span><span class="${row.outcome === 'error' || row.ok === false || row.status === 'error' ? 'failed' : 'ok'}">${row.outcome === 'error' || row.ok === false ? '失败' : '完成'}</span><span class="history-time">${time(row.at || row.finishedAt || row.time)}</span></div>`).join('') : '<div class="empty">还没有调用记录</div>';
}
const statusLabel = status => ({idle:'空闲', busy:'请求中', expired:'需重新登录', cooling:'冷却中'}[status] || status || '空闲');
function pill(text, kind = '') { return `<span class="pill ${kind}">${escapeHTML(text)}</span>`; }
function modelCheckbox(uid, model) { return `<label><input type="checkbox" name="model" value="${escapeHTML(model.id)}" ${model.selected ? 'checked' : ''}><span>${escapeHTML(model.name || model.id)}</span></label>`; }
function renderAccounts() {
  const accounts = state.data.accounts || [];
  const selected = state.data.selected;
  $('#accounts').innerHTML = accounts.length ? accounts.map(a => {
    const models = state.data.models?.[a.id] || {available:[], selected:[]}; const chosen = new Set(models.selected);
    const status = a.cooldownUntil > Date.now() ? 'cooling' : a.status;
    const statusKind = status === 'idle' ? 'good' : ['expired'].includes(status) ? 'bad' : 'warn';
    const quota = a.credit && Number.isFinite(a.credit.total) ? `<p class="quota"><span class="card-label">积分余额</span>${escapeHTML(String(a.credit.total))} · 更新于 ${time(a.credit.updatedAt)}${a.credit.packages?.length ? ' · ' + a.credit.packages.length + ' 个积分包' : ''}</p>` : '';
    const checkin = a.checkin?.message ? `<p>最近签到：${escapeHTML(a.checkin.message)}（${time(a.checkin.at)}）</p>` : '';
    const benefitState = state.data.benefitDrafts?.[a.id];
    const benefits = benefitState?.benefits?.length
      ? `<div class="account-detail"><span class="card-label">权益详情 · ${time(benefitState.at)}</span><div class="account-actions">${benefitState.benefits.map(x => x.error ? `<span class="failed">${x.kind === 'gift' ? '礼包' : '补偿'}：${escapeHTML(x.error)}</span>` : x.active && !x.claimed ? `<button class="ghost small" data-account="claim" data-kind="${escapeHTML(x.kind)}">领取${x.kind === 'gift' ? '礼包' : '补偿'}${x.credit ? ' · ' + escapeHTML(String(x.credit)) + ' 积分' : ''}</button>` : pill(`${x.kind === 'gift' ? '礼包' : '补偿'} · ${x.claimed ? '已领取' : '当前未开放'}`)).join('')}</div></div>` : '';
    const policy = state.data.poolAccounts?.[a.id] || {};
    return `<article class="card account-card" data-uid="${escapeHTML(a.id)}"><div class="account-top"><div class="account-identity"><span class="avatar">${escapeHTML((a.alias || a.name || 'W').slice(0,1).toUpperCase())}</span><div><div class="account-name">${escapeHTML(a.alias || a.name || 'WorkBuddy 账号')} ${a.id === selected ? pill('当前默认','good') : ''} ${a.enabled === false ? pill('未启用') : ''} ${pill(statusLabel(status), statusKind)} ${a.poolDisabled ? pill('不在请求池') : ''}</div><div class="account-meta">${escapeHTML(a.alias ? `${a.name} · ` : '')}${a.region === 'global' ? '国际版' : '国内版'} · ${a.session ? '会话已保存' : '未完成登录'}</div></div></div><div class="account-actions"><button class="ghost small" data-account="alias">重命名</button><button class="ghost small" data-account="select" ${a.id === selected || a.enabled === false ? 'disabled' : ''}>设为默认</button><button class="ghost small" data-account="pool">${policy.poolDisabled === false ? '移出请求池' : '加入请求池'}</button><button class="ghost small" data-account="enable">${a.enabled === false ? '启用' : '停用'}</button><button class="ghost small" data-account="refresh">拉取模型</button><button class="ghost small" data-account="credits">查询积分</button><button class="ghost small" data-account="benefits">查询权益</button>${benefits}<button class="ghost small" data-account="checkin">签到</button><button class="ghost small danger" data-account="logout">移除</button></div></div><div class="account-detail">${a.lastError || a.statusMessage ? `<p class="account-error">${escapeHTML(a.lastError || a.statusMessage)}</p>` : ''}${quota}${checkin}<div><span class="card-label">已启用模型 ${models.selected.length} / 可用 ${models.available.length}</span>${models.available.length ? `<div class="checkbox-list">${models.available.map(m => modelCheckbox(a.id, {...m, selected:chosen.has(m.id)})).join('')}</div><div class="inline-controls" style="margin-top:10px"><button class="primary small" data-account="models">保存模型</button>${models.updatedAt ? `<span class="muted">更新于 ${time(models.updatedAt)}</span>` : ''}</div>` : '<p class="muted">点击「拉取模型」获取当前账号可用的模型，再勾选要通过网关提供的模型。</p>'}${models.note ? `<p class="model-note">${escapeHTML(models.note)}</p>` : ''}</div></div></article>`;
  }).join('') : '<div class="card empty">还没有连接 WorkBuddy 账号。<br><button class="primary" data-open-add style="margin-top:18px">添加第一个账号</button></div>';
}
$('#accounts').addEventListener('click', async event => {
  if (event.target.closest('[data-open-add]')) return openAddAccount();
  const button = event.target.closest('button[data-account]'); if (!button) return;
  const uid = button.closest('[data-uid]')?.dataset.uid, a = state.data.accounts.find(x => x.id === uid), action = button.dataset.account; if (!a || !action) return;
  if (action === 'alias') { state.dialog = {action:'alias', uid}; popup('编辑账号名称', `<form id="subform" class="stack"><label for="alias">账号别名（仅本地显示）</label><input id="alias" maxlength="40" value="${escapeHTML(a.alias || '')}" placeholder="例如：个人账号">${a.upstreamName ? `<p class="muted">上游账号：${escapeHTML(a.upstreamName)}</p>` : ''}<div class="dialog-actions"><button type="button" class="ghost" data-close>取消</button><button class="primary" type="submit">保存名称</button></div></form>`); return; }
  if ((action === 'logout' || action === 'remove') && (a.enabled !== false || !confirm(`从网关移除账号「${a.alias || a.name}」？\n\n这会删除网关保存的账号与令牌，不会退出 WorkBuddy 客户端的登录。`))) { if(a.enabled !== false)toast('请先停用账号，再移除本地登录',5000); return; }
  if (action === 'enable' && a.enabled !== false && !confirm(`停用「${a.alias || a.name}」？\n\n停用后该账号不会参与请求，但现有的本地数据会保留。`)) return;
  if (action === 'checkin' && !confirm(`立即为「${a.alias || a.name}」签到？\n\n将向上游发送签到请求，实际结果以 WorkBuddy 为准。`)) return;
  if (action === 'credits' && !confirm(`查询「${a.alias || a.name}」的积分余额？\n\n将只读查询上游额度。`)) return;
  if (action === 'benefits' && !confirm(`查询「${a.alias || a.name}」的可领取权益？\n\n将只读查询上游权益。`)) return;
  if (action === 'claim' && !confirm(`领取「${a.alias || a.name}」的${button.dataset.kind === 'gift' ? '礼包' : '补偿'}？\n\n将向上游提交一次领取请求，不可撤销。`)) return;
  if (action === 'refresh') button.textContent = '正在拉取…';
  const sending = (path, body) => request(path, {method:'POST', body:JSON.stringify(body)});
  const routes = {enable:'/accounts/' + encodeURIComponent(uid) + '/enable', pool:'/accounts/' + encodeURIComponent(uid) + '/pool', select:'/accounts/' + encodeURIComponent(uid) + '/select', logout:'/accounts/' + encodeURIComponent(uid) + '/logout', remove:'/accounts/' + encodeURIComponent(uid) + '/delete', alias:'/accounts/' + encodeURIComponent(uid) + '/alias', models:'/accounts/' + encodeURIComponent(uid) + '/models', refresh:'/accounts/' + encodeURIComponent(uid) + '/refresh', credits:'/accounts/' + encodeURIComponent(uid) + '/credits', checkin:'/accounts/' + encodeURIComponent(uid) + '/checkin', benefits:'/accounts/' + encodeURIComponent(uid) + '/benefits', claim:'/accounts/' + encodeURIComponent(uid) + '/benefits/claim'};
  const body = action === 'enable' ? {enabled:a.enabled === false} : action === 'pool' ? {enabled:a.poolDisabled === true} : action === 'alias' ? {alias:$('#alias').value} : action === 'models' ? {models:$$('input[name="model"]:checked', button.closest('[data-uid]')).map(x => x.value)} : action === 'claim' ? {kind:button.dataset.kind} : {};
  button.disabled = true; let summary;
  try {
    const response = await sending(routes[action], body);
    if (action === 'refresh') summary = `模型已更新：${response.models?.length ?? 0} 个`;
    if (action === 'pool') summary = `已${body.enabled ? '加入' : '移出'}请求池`;
    if (action === 'credits') summary = `积分余额：${response.total ?? '已更新'}`;
    if (action === 'checkin') summary = response.message || (response.checked ? '签到成功' : '已完成签到检查');
    if (action === 'benefits') { (state.data.benefitDrafts ??= {})[uid] = {at:Date.now(), benefits:response.benefits || []}; await refresh(); toast('权益状态已更新，请查看账号卡片'); return; }
    if (action === 'claim') summary = response.result === 'already' ? '权益已经领取，无需重复操作' : '权益已领取，请查询积分确认到账';
    if (action === 'logout') summary = '本地账号及令牌已移除';
    if (action === 'enable') summary = body.enabled ? '账号已启用' : '账号已停用';
    if (action === 'models') summary = '模型选择已保存';
    if (action === 'select') summary = `已将「${a.alias || a.name}」设为默认账号`;
    closeDialog(); await refresh(); toast(summary || '已保存');
  } catch (error) { toast(error.message); } finally { button.disabled = false; }
});

function openAddAccount() {
  popup('添加 WorkBuddy 账号', `<form id="subform" class="stack"><label for="domain">账号区域</label><select id="domain"><option value="codebuddy.cn">国内版 · codebuddy.cn</option><option value="codebuddy.ai">国际版 · codebuddy.ai</option><option value="workbuddy.ai">国际版 · workbuddy.ai</option></select><p class="muted">下一步将打开 WorkBuddy 官方授权页面，并查询本次授权的登录结果。</p><div class="dialog-actions"><button type="button" class="ghost" data-close>取消</button><button type="submit" class="primary">生成登录页面</button></div></form>`, 'login');
}
$('#add-account').addEventListener('click', openAddAccount);
const stopped = {poll:0};
function stopPolling() { stopPolling.poll++; if (pollTimer) clearTimeout(pollTimer); }
function dialogClosed() { return !dialog.open || dialog.dataset.kind !== 'login'; }
async function beginAuthorization(domain, id, loginUrl, loginWindow = null) {
  const token = (state.dialog = {poll:0, generation:stopPolling.poll + 1});
  openUrl = loginUrl;
  // The caller opens the blank window synchronously on the button click.
  // Navigating it here, after the network request, keeps browser popup blockers
  // from treating this as an unsolicited popup.
  let opened = false;
  if (loginWindow && !loginWindow.closed) {
    try { loginWindow.opener = null; loginWindow.location.href = loginUrl; opened = true; } catch {}
    if (opened) { try { loginWindow.focus(); } catch {} }
    else { try { loginWindow.close(); } catch {} }
  }
  const link = `<a href="${escapeHTML(loginUrl)}" target="_blank" rel="noopener noreferrer">打开官方登录页面</a>`;
  const hint = opened ? `登录页面已在新窗口打开。如果没有看到，请${link}。` : `浏览器未能自动打开新窗口。请${link}并完成授权。`;
  setDocument(`<ol class="login-steps"><li>${hint}</li><li>在该页面完成 WorkBuddy 授权，然后回到这里等待连接结果。</li></ol><p class="muted">授权链接：</p><div class="secret">${escapeHTML(loginUrl)}</div><div id="login-wait" class="muted" role="status">正在等待登录结果…</div><div class="dialog-actions"><button type="button" class="ghost" data-close>稍后继续检查</button></div>`, 'login');
  try { if (navigator.clipboard) await navigator.clipboard.writeText(loginUrl).catch(()=>{}); } catch {}
  const poll = async () => {
    if (dialogClosed() || state.dialog !== token) return;
    try {
      const result = await request('/accounts/login/poll', {method:'POST', body:JSON.stringify({id})});
      if (dialogClosed() || state.dialog !== token) return;
      if (result.done) { state.dialog = null; closeDialog(); await refresh(); toast('账号已连接，可继续拉取并启用模型'); return; }
      $('#login-wait').textContent = `正在等待授权结果…（${++token.poll}）`;
    } catch (error) { if (dialogClosed() || state.dialog !== token) return; toast(error.message); if (/失效|过期|不存在/.test(error.message)) { state.dialog = null; $('#login-wait').textContent = '登录会话已过期，请关闭后重新开始。'; return; } }
    if (!dialogClosed() && state.dialog === token) pollTimer = setTimeout(poll, 3000);
  };
  pollTimer = setTimeout(poll, 1500);
}

function renderKeys() {
  const keys = state.data.keys || [];
  $('#keys').innerHTML=keys.length ? keys.map(k => `<div class="keyrow"><div><div class="keyname">${escapeHTML(k.name || '未命名密钥')}</div><div class="muted"><code>${escapeHTML(k.prefix)}</code> · 创建于 ${time(k.createdAt)}${k.lastUsedAt ? ` · 最近使用 ${time(k.lastUsedAt)}` : ' · 尚未使用'}</div></div><div class="account-actions">${pill(k.enabled ? '已启用' : '已停用', k.enabled ? 'good' : '')}<button class="ghost small" data-key="toggle" data-id="${escapeHTML(k.id)}">${k.enabled ? '停用' : '启用'}</button><button class="ghost small danger" data-key="delete" data-id="${escapeHTML(k.id)}" data-name="${escapeHTML(k.name)}">删除</button></div></div>`).join('') : '<div class="card empty">还没有网关密钥。<br><button id="new-key-empty" class="primary" data-new-key style="margin-top:18px">创建第一个密钥</button></div>';
}
function openNewKey() { state.dialog = {action:'key'}; popup('创建 API 密钥', `<form id="subform" class="stack"><label for="key-name">密钥名称</label><input id="key-name" maxlength="60" required placeholder="例如：本地开发"><p class="muted">命名仅用于识别，例如按项目或客户端区分。创建后请妥善保存完整密钥。</p><div class="dialog-actions"><button type="button" class="ghost" data-close>取消</button><button type="submit" class="primary">生成密钥</button></div></form>`); }
$('#new-key').addEventListener('click', openNewKey);
$('#change-password').addEventListener('click', () => { state.dialog = {action:'password'}; popup('修改管理密码', `<form id="subform" class="stack"><label for="new-password">新密码（至少 8 个字符）</label><input id="new-password" type="password" autocomplete="new-password" minlength="8" required><label for="confirm-password">再次输入新密码</label><input id="confirm-password" type="password" autocomplete="new-password" minlength="8" required><p class="muted">修改后，所有管理面板会话都需要重新登录。已有的 API 密钥不受影响。</p><div class="dialog-actions"><button type="button" class="ghost" data-close>取消</button><button type="submit" class="primary">保存新密码</button></div></form>`); });
$('#keys').addEventListener('click', async event => {
  if (event.target.closest('[data-new-key]')) return openNewKey();
  const button = event.target.closest('button[data-key]'); if (!button) return;
  if (button.dataset.key === 'delete' && !confirm(`删除 API 密钥「${button.dataset.name}」？\n\n使用此密钥的客户端将无法继续调用，此操作不可恢复。`)) return;
  button.disabled = true;
  try { await request('/keys/' + button.dataset.key, {method:'POST', body:JSON.stringify({id:button.dataset.id})}); await refresh(); toast(button.dataset.key === 'delete' ? '密钥已删除' : '密钥状态已更新'); }
  catch (error) { toast(error.message); } finally { button.disabled = false; }
});

function renderAccountSummary() {
  const accounts=state.data.accounts || [];
  $('#account-summary').innerHTML=accounts.length ? accounts.map(a => {const per=state.data.poolAccounts?.[a.id] || {};return `<div class="account-policy" data-policy="${escapeHTML(a.id)}"><p><strong>${escapeHTML(a.alias || a.name)}</strong> · ${a.enabled === false ? '已停用' : statusLabel(a.status)} · 累计 ${fmt(a.requests)} 次请求</p><div class="form-grid"><div class="toggle-row"><label for="account-${escapeHTML(a.id)}">允许失败切换账号</label><input id="account-${escapeHTML(a.id)}" type="checkbox" class="toggle" ${per.allowRetry !== false ? 'checked' : ''}></div><div class="toggle-row"><label for="checkin-${escapeHTML(a.id)}">参与自动签到</label><input id="checkin-${escapeHTML(a.id)}" type="checkbox" class="toggle" ${per.checkin !== false ? 'checked' : ''}></div></div></div>`;}).join('') : '<p class="muted">尚未连接任何账号。</p>';
  renderSettingsPolicies();
}
function renderSettingsPolicies() {
  const policy=state.data.permissions || {},search=state.data.search || {};
  $('#media-policy').checked=policy.media === true;
  $('#search-policy').checked=policy.searchAgent === true;
  $('#search-agentic').checked=search.agentic === true;
  $('#search-sources').value=search.maxSources || 10;
  $('#search-chars').value=search.maxContentChars || 30000;
  $('#search-agentic').disabled=!policy.searchAgent;
  $('#search-sources').disabled=!policy.searchAgent || search.agentic === true;
  $('#search-chars').disabled=!policy.searchAgent || search.agentic === true;
  const {permissions}=state.data, slot=state.data.featureSlot;
  const node=(key,value)=>{const n=$('#enable-'+key);if(n){n.checked=value===true;n.disabled=true;}const start=$('#start-'+key);if(start)start.hidden=value===true;};
  node('media',permissions.media);node('searchAgent',permissions.searchAgent);
  const checkin=state.data.checkin || {};
  $('#automatic-checkin').checked=checkin.enabled === true;
  $('#checkin-hour').value=checkin.hour ?? 8;
  $('#checkin-minute').value=checkin.minute ?? 0;
  $('#checkin-retry').value=checkin.retryMinutes ?? 30;
  for(const id of ['checkin-hour','checkin-minute','checkin-retry']) $('#checkin-'+id.slice(8)).disabled=!checkin.enabled;
}
function renderProxySettings() {
  const {pool}=state.data;if(!pool || state.settingsDirty) return;
  $('#proxy').value=pool.proxy || '';
  $('#max-attempts').value=pool.maxAttempts;
  $('#cooldown').value=pool.cooldownSeconds;
  $('#rate-cooldown').value=pool.rateCooldownSeconds;
  $('#rotate').checked=pool.rotate;
}
function renderSettings() {
  state.settingsDirty=false;
  renderProxySettings();
  renderAccountSummary();
}
$('#settings-form').addEventListener('input', () => { state.settingsDirty=true; });
$('#settings-form').addEventListener('submit', async event => {
  event.preventDefault(); const button = event.submitter || $('#settings-form button[type="submit"]'); button.disabled = true;
  try {
    const old = state.data.permissions || {}, policy = {media: $('#media-policy').checked, searchAgent: $('#search-policy').checked};
    if (policy.media && !old.media && !confirm('启用媒体生成将可能消耗上游积分，确认开启？')) return;
    if (policy.searchAgent && !old.searchAgent && !confirm('启用智能检索可能调用模型并消耗额外上游额度，确认开启？')) return;
    if ($('#search-agentic').checked && !(state.data.permissions?.agentic && state.data.search?.agentic) && !confirm('启用智能检索综述会调用上游检索模型并消耗额外额度，确认开启？')) return;
    await request('/settings', {method:'POST', body:JSON.stringify({pool:{proxy:$('#proxy').value.trim(), maxAttempts:Number($('#max-attempts').value), cooldownSeconds:Number($('#cooldown').value), rateCooldownSeconds:Number($('#rate-cooldown').value), rotate:$('#rotate').checked}, permissions:{...policy,agentic:$('#search-agentic').checked && policy.searchAgent}, confirmMedia:policy.media && !old.media, confirmSearchAgent:policy.searchAgent && !old.searchAgent, search:{agentic:$('#search-agentic').checked && policy.searchAgent,maxSources:Number($('#search-sources').value),maxContentChars:Number($('#search-chars').value)}, checkin:{enabled:$('#automatic-checkin').checked,hour:Number($('#checkin-hour').value),minute:Number($('#checkin-minute').value),retryMinutes:Number($('#checkin-retry').value)}, accounts:Object.fromEntries((state.data.accounts||[]).map(a=>[a.id,{allowRetry:$('#account-'+CSS.escape(a.id))?.checked??true,checkin:$('#checkin-'+CSS.escape(a.id))?.checked??true}]))})});
    state.settingsDirty=false; await refresh(); toast('设置已保存');
  }
  catch (error) { toast(error.message); } finally { button.disabled = false; }
});

dialog.addEventListener('click', event => { if (event.target.closest('[data-close]')) closeDialog(); });
dialog.addEventListener('submit', async event => {
  event.preventDefault(); if (event.target.id !== 'subform') return;
  const button = event.submitter; const action = dialog.dataset.kind === 'login' ? 'login' : state.dialog?.action;
  let loginWindow = null;
  if (action === 'login') {
    // Open before the first await, while the browser still recognises the click
    // as a user gesture. The official URL is assigned after login/start returns.
    try { loginWindow = window.open('about:blank', '_blank', 'popup=yes,width=720,height=860'); } catch {}
  }
  button.disabled = true;
  try {
    if (action === 'login') {
      const domain = $('#domain').value; let result;
      try { result = await request('/accounts/login/start', {method:'POST', body:JSON.stringify({domain})}); }
      catch (error) {
        if (loginWindow && !loginWindow.closed) { try { loginWindow.close(); } catch {} }
        throw error;
      }
      await beginAuthorization(domain, result.id, result.url, loginWindow);
    } else if (action === 'alias') {
      await request('/accounts/' + encodeURIComponent(state.dialog.uid) + '/alias', {method:'POST', body:JSON.stringify({alias:$('#alias').value})}); closeDialog(); await refresh(); toast('名称已保存');
    } else if (action === 'key') {
      const result = await request('/keys/create', {method:'POST', body:JSON.stringify({name:$('#key-name').value.trim() || '未命名密钥'})});
      state.dialog = null; popup('已创建 API 密钥', `<p class="muted">完整密钥仅显示这一次。请立即复制并保存到安全的位置，然后发送给需要访问网关的客户端。</p><div class="secret">${escapeHTML(result.key)}</div><div class="dialog-actions"><button type="button" class="primary" data-copy-key>复制密钥</button><button type="button" class="ghost" data-close>我已保存</button></div>`, 'created'); dialog.dataset.key = result.key; await refresh();
    } else if (action === 'password') {
      const newPassword = $('#new-password').value; if (newPassword !== $('#confirm-password').value) throw new Error('两次输入的新密码不一致'); if (newPassword.length < 8) throw new Error('新密码至少需要 8 个字符');
      await request('/password', {method:'POST', body:JSON.stringify({password:newPassword})}); closeDialog(); showLogin(); loginError('管理密码已更新，请使用新密码重新登录。'); $('#admin-password').focus();
    }
  } catch (error) { if (event.target.isConnected) toast(error.message); } finally { if (button.isConnected) button.disabled = false; }
});
// Bind the current row to alias dialogs through the popup action's captured data attribute.
document.addEventListener('click', event => { const keyButton = event.target.closest('[data-copy-key]'); if (keyButton) copyText(dialog.dataset.key, keyButton); });

// Optional features stay on the page; outputs are inert data, never executed markup.
function decodeMetadata(encoded) {
  try {
    if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.length % 4 === 1) throw new Error();
    const meta = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - encoded.length % 4) % 4)), c => c.charCodeAt(0))));
    return meta;
  } catch { throw new Error('服务返回了不完整的响应，请刷新后重试'); }
}
async function featureCall(path, options, verifyLocally = false) {
  let response;
  const slot = state.data.featureSlot, grant = state.data.featureGrants?.[slot];
  if (!grant) throw new Error('本地功能会话已过期，请重新登录或刷新后重试。');
  const action = path.startsWith(basePath) ? path.slice(basePath.length) : path, apiPath = action.startsWith('/v1/') ? action.slice(3) : action, asJson = options.method === 'GET' || apiPath === '/web/search';
  try { response = await fetch(basePath + '/api/feature/' + slot + '?' + new URLSearchParams({slot:grant.slot || slot,grant:grant.token,head:basePath + path}), {method:'POST', headers:{'Content-Type':'application/json','X-WB-Local':'feature'}, signal:options.signal, body:asJson?'{}':options.body}); } catch { throw new Error('无法连接服务，请检查网络后重试'); }
  // Functional calls are short-lived and consumed. Read state afresh before the next one.
  if (response.status >= 400) { clearTimeout(state.data.featureTimers?.[slot]); await refresh().catch(() => {}); }
  if (response.status === 401) throw new Error('登录已失效，请重新登录。');
  const raw = await response.text();
  if (!response.ok) { let data={};try{data=JSON.parse(raw);}catch{}throw new Error(data.error?.message || `操作失败（HTTP ${response.status}）`); }
  try {
    if (!verifyLocally && response.headers.get('x-wb-local-result') !== undefined) return JSON.parse(raw);
    const header=response.headers.get('x-wb-local-result'), isDiagnostic = header !== null && header !== '';
    if(!isDiagnostic && !/^!?[A-Za-z0-9+/]+={0,2}\n$/.test(raw)) throw new Error();
    const output=isDiagnostic ? raw.trimEnd().split('\n')[1] : raw.slice(1).trim(), rows=output ? raw.trimEnd().split('\n') : [];
    let expected;
    if (isDiagnostic) {
      if (rows.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(header) || header.length % 4 === 1) throw new Error();
      const meta=decodeMetadata(header); if (!meta?.hash || typeof meta.hash !== 'string' || rows[0] !== encode64(meta)) throw new Error(); expected=meta.hash;
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(output) || output.length % 4 === 1 || expected && expected.length !== 64 || !/^[0-9a-f]{64}$/.test(expected || '0'.repeat(64))) throw new Error();
    const decoded=atob(output), bytes=new Uint8Array(decoded.length); for (let i=0; i<decoded.length; i++) bytes[i]=decoded.charCodeAt(i);
    const verifier = await crypto.subtle?.digest('SHA-256',bytes);
    const digest = verifier ? [...new Uint8Array(verifier)].map(value => value.toString(16).padStart(2,'0')).join('') : null;
    if (expected && digest !== expected) throw new Error();
    if (verifyLocally) { if (!expected) { clearTimeout(state.data.featureTimers?.[slot]); const check=await request('/feature/token/verify',{method:'POST',body:JSON.stringify({header,body:output})}); if (check?.enabled !== true || check.slot !== slot) throw new Error(); } }
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  } catch { throw new Error('服务返回了不完整的响应，请刷新后重试'); }
}
function encode64(meta) { let data=JSON.stringify(meta), ascii=''; for(let i=0;i<data.length;i++) ascii+=String.fromCharCode(data.charCodeAt(i)); return btoa(ascii); }
function featureEnabled(flag) {
  if (flag === 'searchAgent' && state.data?.search?.agentic && state.data?.permissions?.agentic !== true) { switchTab('settings'); throw new Error('请在设置中确认启用智能检索综述'); }
  if (state.data?.permissions?.[flag] === true && state.data.featureGrants?.[state.data.featureSlot]) return;
  throw new Error('功能尚未启用，请重新提交一次。');
}
const mediaOutput = $('#media-result');
async function enableFeature(flag, button=null) {
  button=button||{disabled:false};
  if (button.disabled) return false;
  button.disabled=true;
  try {
    if (!await featureEnabledAsync(flag)) return false;
    await refresh();
    if (!state.data?.permissions?.[flag] || !state.data.featureGrants?.[state.data.featureSlot]) throw new Error('功能尚未就绪，请检查可用 API 密钥后重试。');
    return true;
  } finally {button.disabled=false;}
}
async function featureEnabledAsync(flag) {
  if (state.data?.permissions?.[flag] !== true) {
    if (!confirm(flag === 'media' ? '启用媒体功能？后续生成由你手动提交，可能消耗上游积分。' : '启用智能检索？这将允许对当前账号调用额外的搜索或模型接口并产生相应消耗。')) return false;
    const fields = flag === 'media' ? {permissions:{media:true},confirmMedia:true} : {permissions:{searchAgent:true},confirmSearchAgent:true};
    await request('/settings',{method:'POST',body:JSON.stringify(fields)}); await refresh();
  }
  const button = $('#search-submit'); button.textContent = state.data?.search?.agentic ? '生成综述' : '开始检索';
  if (flag === 'searchAgent' && state.data?.search?.agentic && !state.data?.permissions?.agentic) {
    if (!confirm('启用智能检索综述？将调用额外模型并可能消耗积分。')) return false;
    await request('/settings',{method:'POST',body:JSON.stringify({permissions:{agentic:true},confirmSearchAgent:true})});
  }
  if (state.data?.permissions?.[flag] !== true || !state.data.featureGrants?.[state.data.featureSlot]) throw new Error('本地功能会话尚未就绪，请刷新后重试。');
  return true;
}
function maintainFeatureSlots() {
  for (const [slot, grant] of Object.entries(state.data.featureGrants || {})) {
    clearTimeout(state.data.featureTimers[slot]);
    state.data.featureTimers[slot] = setTimeout(async () => {
      if (state.data.featureSlot !== slot) return;
      try {
        const next = await request('/feature/token/' + slot, {method:'POST', body:'{}'});
        state.data.featureGrants[slot] = {token:next.capability, expiresAt:next.expiresAt, slot:next.slot || slot};
        maintainFeatureSlots();
      } catch (error) { if(error.status===401)return; toast('本地功能会话无法续期，请刷新页面'); }
    }, Math.max(1000, grant.expiresAt - Date.now() - 15000));
  }
}
function renderMedia(data) {
  const model = data.model ? `<p class="muted">模型：${escapeHTML(data.model)}</p>` : '';
  if (data.id) {
    const task = escapeHTML(data.id);
    mediaOutput.innerHTML = `${model}<p>已提交任务 <code>${task}</code>，状态：${escapeHTML(data.status)}。</p><p><button class="ghost small" type="button" data-video-task="${task}">查询当前状态</button></p><div id="video-task-result" class="muted">视频仍在上游处理时，请不要重复提交或扣积分。</div>`;
    return;
  }
  const credit = data.usage?.credit !== undefined ? ` · 已使用 ${escapeHTML(String(data.usage.credit))} 积分` : '';
  mediaOutput.innerHTML = `${model}<p>收到 ${data.data?.length || 0} 项媒体输出${credit}。输出链接由上游签发，可能有有效期。</p><div class="media-results">${(data.data || []).map((item, i) => `<figure>${item.url ? `<a href="${escapeHTML(item.url)}" target="_blank" rel="noopener noreferrer"><img src="${escapeHTML(item.url)}" alt="生成图片 ${i + 1}" loading="lazy"></a><figcaption>${i + 1}. <a href="${escapeHTML(item.url)}" target="_blank" rel="noopener noreferrer">在新窗口查看原图</a></figcaption>` : item.b64_json ? `<img src="data:image/png;base64,${escapeHTML(item.b64_json)}" alt="生成图片 ${i + 1}"><figcaption>${i + 1}. <a href="data:image/png;base64,${escapeHTML(item.b64_json)}" download="generated-${i + 1}.png">下载图片</a></figcaption>` : ''}</figure>`).join('')}</div>`;
}
$('#media-clear').addEventListener('click', () => { mediaOutput.textContent = '已清空结果'; });
$('#media-output').addEventListener('change', () => { $('#media-seconds').disabled = $('#media-output').value !== 'video'; });
$('#media-output').dispatchEvent(new Event('change'));
$('#media-catalog').addEventListener('click', async event => {
  const button = event.currentTarget;
  try {
    try { if (!await featureEnabledAsync('media')) return; } catch (error) { mediaOutput.textContent = error.message; return; }
    button.disabled = true; button.textContent = '正在查询…';
    const response = await featureCall(basePath + '/v1/media/models', {method:'POST', body:'{}'}, true);
    const select = $('#media-model'), previous = select.value;
    select.replaceChildren(new Option('使用目录中第一个适用模型', ''), ...response.models.map(m => new Option(`${m.name} · ${m.tags.map(t => ({'text-to-image':'文生图','image-to-image':'改图','text-to-video':'文生视频','image-to-video':'图生视频'}[t] || t)).join(' / ')}`, m.id)));
    select.value = [...select.options].some(o => o.value === previous) ? previous : '';
    mediaOutput.textContent = response.models.length ? `发现 ${response.models.length} 个媒体模型，可在上方选择。` : '当前账号未返回此类型的媒体模型。';
  } catch (error) { mediaOutput.textContent = error.message; } finally { button.disabled = false; button.textContent = '查看可用模型'; }
});
$('#media-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget, button = event.submitter, mode = $('#media-output').value, prompt = $('#media-prompt').value.trim(), model = $('#media-model').value;
  if (!prompt) { mediaOutput.textContent = '请先填写创意描述。'; return; }
  mediaOutput.textContent = '准备请求…';
  try {
    if (!await featureEnabledAsync('media')) { mediaOutput.textContent = '尚未启用媒体功能。'; return; }
    if (!confirm(mode === 'video' ? '向上游提交一次视频生成？这会消耗积分且可能无法撤销。' : '向上游提交一次图片生成？这会消耗积分且可能无法撤销。')) { mediaOutput.textContent = '尚未提交。'; return; }
    button.disabled = true; mediaOutput.textContent = '等待上游结果，请不要重复操作…';
    let input = $('#media-url').value.trim(), file = $('#media-input').files[0];
    if (file && input) throw new Error('请先清空图片地址，或仅使用其中一种输入方式。');
    if (input && !/^https:\/\/|^data:image\/(png|jpeg|webp);base64,/i.test(input)) throw new Error('请输入 HTTPS 图片地址或图片 data URL。');
    if (file) { if (file.size > 8 * 1024 * 1024) throw new Error('单张图片不得超过 8 MiB。'); await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onerror = () => reject(new Error('无法读取该图片')); reader.onload = () => { input = String(reader.result); resolve(); }; reader.readAsDataURL(file); }); }
    const body = {prompt, ...(model ? {model} : {})};
    if (mode === 'edit') { if (!input) throw new Error('改图需要一张或多张图片输入。'); body.image = input.split(/\r?\n/).map(s => s.trim()).filter(Boolean); }
    if (mode === 'video') { body.seconds = Number($('#media-seconds').value) || undefined; if (input) body.image = input; }
    else body.size = $('#media-size').value;
    const response = await featureCall(basePath + (mode === 'video' ? '/v1/videos/generations' : mode === 'edit' ? '/v1/images/edits' : '/v1/images/generations'), {method:'POST', body:JSON.stringify(body)}, true);
    renderMedia(response);
  } catch (error) { mediaOutput.textContent = error.message; } finally { button.disabled = false; }
});
mediaOutput.addEventListener('click', async event => {
  const button = event.target.closest('[data-video-task]'); if (!button) return;
  if (!confirm('查询该任务的当前状态？只读查询，不会重新提交任务。')) return;
  try {
    if (!await featureEnabledAsync('media')) throw new Error('未启用媒体功能。'); button.disabled = true;
    const response = await featureCall(basePath + '/v1/videos/tasks', {method:'POST', body:JSON.stringify({task_id:button.dataset.videoTask})}, true);
    const taskResult = $('#video-task-result');
    if (response.status === 'completed') taskResult.innerHTML = `<p>任务已完成，结果链接可能有时效。</p>${response.data.map((x,i) => /^https?:\/\//i.test(x.url) ? `<p><a href="${escapeHTML(x.url)}" target="_blank" rel="noopener noreferrer">查看视频 ${i + 1}</a></p>` : '').join('')}`;
    else taskResult.textContent = `当前状态：${response.status}。请稍后再查询。`;
  } catch (error) { $('#video-task-result').textContent = error.message; } finally { button.disabled = false; }
});
// Optional features require an explicit local action on first use.
$('#start-media').addEventListener('click', async event => {
  try { if(await enableFeature('media',event.currentTarget)) toast('媒体功能已启用，可查看模型或提交生成。'); }
  catch(error){toast(error.message);}
});
$('#start-searchAgent').addEventListener('click', async event => {
  try { if(await enableFeature('searchAgent',event.currentTarget)) toast('智能检索已启用，可在上方提交检索。'); }
  catch(error){toast(error.message);}
});
$('#search-form').addEventListener('submit', async event => {
  event.preventDefault(); const button = event.submitter, box = $('#search-result'), query = $('#search-query').value.trim();
  if (!query) { box.textContent = '请先填写需要检索的问题；仅启用检索可留空后选择设置并启用。'; return; }
  if (state.data?.search?.agentic && !confirm('生成智能检索综述将调用上游模型并可能消耗积分，继续提交？')) return;
  box.textContent = '正在检索…'; button.disabled = true;
  try {
    if (!await featureEnabledAsync('searchAgent')) throw new Error('未启用智能检索。');
    const response = await featureCall(basePath + '/v1/web/search', {method:'POST', body:JSON.stringify({query,max_results:state.data.search?.maxSources || 10})}, true);
    if (response.error) throw new Error(response.error.message);
    const element = (tag, text) => { const node = document.createElement(tag); node.textContent = text; return node; };
    box.replaceChildren();
    if (response.content) box.append(element('p', response.content));
    const heading = element('h3', `结果与引用（${response.sources?.length || 0}）`); box.append(heading);
    const list = document.createElement('ol');
    for (const item of response.sources || []) {
      const li = document.createElement('li'), link = document.createElement('a'); link.href = item.url; link.textContent = item.title || item.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
      li.append(link); if (item.publishedAt) li.append(' · ' + item.publishedAt); if (item.snippet) li.append(element('p', item.snippet)); list.append(li);
    }
    box.append(list); if (!response.sources?.length) box.append(element('p', '本次没有返回可显示的引用。'));
    if (response.truncated) box.append(element('p', '展示内容已按设置截断。'));
  } catch (error) { box.textContent = error.message; } finally { button.disabled = false; }
});

checkLogin();
