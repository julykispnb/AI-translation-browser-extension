/** popup.js — 工具栏弹出面板交互 */

'use strict';

const el = (id) => document.getElementById(id);
const AT = window.AT;
const { LANGS } = AT;

let settings = null;
let tab = null;
let page = null;          // 内容脚本上报的状态
let supported = true;
let pending = false;      // 防止连续点击重复下发翻译/还原
let pollTimer = null;
let closed = false;
let transientError = '';  // 单次通信失败提示，避免被下一轮轮询立即覆盖

/* ------------------------------------------------------------------ *
 * 基础
 * ------------------------------------------------------------------ */

function currentHost() {
  return tab && tab.url ? AT.hostOf(tab.url) : '';
}

async function init() {
  try {
    settings = await AT.read();
  } catch (e) {
    settings = AT.normalize({});
  }

  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tab = activeTab || null;

  const host = currentHost();
  el('host').textContent = host || '当前页面';
  el('host').title = (tab && tab.url) || '';

  renderProvider();
  renderLangs();
  renderShortcut();
  renderAuto();

  await connect();
  startPolling();
}

async function connect() {
  if (!tab || !tab.id || !tab.url || AT.RESTRICTED_URL.test(tab.url)) {
    supported = false;
    renderStatus();
    return;
  }

  let res = await ping();

  // 页面在扩展安装/更新前就打开了，补注入一次（顺序与 manifest 一致）
  if (!res) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['shared.js', 'content.js']
      });
      await new Promise((resolve) => setTimeout(resolve, 140));
      res = await ping();
    } catch (e) {
      res = null;
    }
  }

  if (!res || !res.ok) {
    supported = false;
    renderStatus();
    return;
  }

  page = res;
  renderStatus();
}

async function ping() {
  try {
    return await chrome.tabs.sendMessage(tab.id, { type: 'at:ping' });
  } catch (e) {
    return null;
  }
}

function sendTab(message) {
  return chrome.tabs.sendMessage(tab.id, message);
}

/* ------------------------------------------------------------------ *
 * 渲染
 * ------------------------------------------------------------------ */

function renderStatus() {
  const dot = el('statusDot');
  const text = el('statusText');
  const btn = el('action');
  const progress = el('progress');

  if (!supported) {
    dot.className = 'status-dot off';
    text.textContent = '浏览器内置页面无法注入翻译';
    text.title = '';
    btn.disabled = true;
    btn.textContent = '无法翻译此页';
    btn.classList.remove('secondary');
    progress.hidden = true;
    return;
  }

  const active = !!(page && page.active);
  const unconfigured = settings.provider === 'custom' && !settings.custom.url;

  // 自定义接口没填地址时不允许开始新翻译，但已翻译的页面仍要能一键还原。
  if (unconfigured && !active) {
    dot.className = 'status-dot off';
    text.textContent = '配置自定义接口后即可翻译';
    text.title = text.textContent;
    btn.disabled = true;
    btn.textContent = '先配置接口';
    btn.classList.remove('secondary');
    btn.setAttribute('aria-busy', 'false');
    progress.hidden = true;
    return;
  }

  const total = (page && page.total) || 0;
  const done = (page && page.done) || 0;
  const busy = active && total > 0 && done < total;

  btn.disabled = pending;
  btn.textContent = active ? '显示原文' : '翻译此页';
  btn.classList.toggle('secondary', active);
  btn.setAttribute('aria-busy', busy ? 'true' : 'false');

  if (busy) {
    dot.className = 'status-dot busy';
    text.textContent = `正在翻译 ${done}/${total} 段…`;
  } else if (transientError) {
    dot.className = 'status-dot error';
    text.textContent = transientError;
  } else if (active) {
    dot.className = 'status-dot done';
    text.textContent = `已显示译文 · ${AT.langName((page && page.target) || settings.targetLang)}`;
  } else if (page && page.error) {
    dot.className = 'status-dot error';
    text.textContent = `翻译失败：${page.error}`;
  } else {
    dot.className = 'status-dot';
    text.textContent = '尚未翻译';
  }
  text.title = text.textContent;

  progress.hidden = !busy;
  el('progressFill').style.width = busy && total ? `${Math.round((done / total) * 100)}%` : '0%';
}

function renderProvider() {
  for (const btn of el('provider').children) {
    const selected = btn.dataset.value === settings.provider;
    btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
  }

  const unconfigured = settings.provider === 'custom' && !settings.custom.url;
  const badge = el('providerBadge');
  badge.textContent = settings.provider === 'google' ? '免费 · 无需密钥' : '第三方接口';
  badge.classList.toggle('warn', unconfigured);

  const hint = el('providerHint');
  hint.hidden = !unconfigured;
  if (unconfigured) hint.textContent = '自定义接口尚未配置，点击前往设置 →';
}

function renderLangs() {
  const sel = el('lang');
  sel.innerHTML = '';

  for (const [code, name] of LANGS) {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = name;
    sel.appendChild(opt);
  }

  const custom = document.createElement('option');
  custom.value = '__custom__';
  custom.textContent = '自定义语言…';
  sel.appendChild(custom);

  const current = settings.targetLang || 'zh-CN';
  if (LANGS.some(([code]) => code === current)) {
    sel.value = current;
    el('langCustom').hidden = true;
  } else {
    sel.value = '__custom__';
    el('langCustom').hidden = false;
    el('langCustom').value = current;
  }

  const source = settings.sourceLang;
  el('sourceName').textContent = !source || source === 'auto' ? '自动识别' : AT.langName(source);
  el('srcBadge').textContent = !source || source === 'auto' ? '自动识别原文' : '指定原文语言';
}

function renderAuto() {
  const host = currentHost();
  const excluded = AT.isExcluded(host, settings.excludedSites);
  const effective = AT.autoEnabledFor(host, settings);

  const toggle = el('autoSite');
  toggle.checked = !!effective;
  toggle.disabled = !host || excluded;

  const sub = el('autoSub');
  if (!host) sub.textContent = '在当前页面不可用';
  else if (excluded) sub.textContent = '该站点在「永不翻译」列表中';
  else sub.textContent = `下次打开 ${host} 时直接显示译文`;
}

async function renderShortcut() {
  let shortcut = 'Alt+T';
  try {
    const commands = await chrome.commands.getAll();
    const command = commands.find((item) => item.name === 'toggle-translate');
    if (command && command.shortcut) shortcut = command.shortcut;
  } catch (e) {
    // 某些环境不提供 commands API，保留默认提示
  }

  const box = el('shortcutHint');
  box.textContent = '';
  shortcut.split('+').forEach((part, index) => {
    if (index) {
      const plus = document.createElement('span');
      plus.textContent = '+';
      box.appendChild(plus);
    }
    const kbd = document.createElement('kbd');
    kbd.textContent = part;
    box.appendChild(kbd);
  });
  box.appendChild(document.createTextNode(' 切换原文'));
}

/* ------------------------------------------------------------------ *
 * 交互
 * ------------------------------------------------------------------ */

el('action').addEventListener('click', async () => {
  if (!supported || !tab || pending) return;
  const active = !!(page && page.active);
  pending = true;
  renderStatus();

  try {
    const res = await sendTab({ type: active ? 'at:restore' : 'at:translate' });
    if (res && res.ok) {
      page = res;
      transientError = '';
    }
  } catch (e) {
    transientError = '无法与页面通信，请刷新页面后重试';
  } finally {
    pending = false;
    renderStatus();
    schedulePoll(350);
  }
});

el('lang').addEventListener('change', async () => {
  const value = el('lang').value;
  if (value === '__custom__') {
    el('langCustom').hidden = false;
    el('langCustom').focus();
    return;
  }
  el('langCustom').hidden = true;
  await setTarget(value);
});

el('langCustom').addEventListener('change', async () => {
  const value = el('langCustom').value.trim();
  if (!value) return;
  await setTarget(value);
});

async function setTarget(code) {
  settings.targetLang = code;
  await chrome.storage.local.set({ targetLang: code });

  if (supported && tab) {
    try {
      const res = await sendTab({ type: 'at:setTarget', target: code });
      if (res && res.ok) page = res;
    } catch (e) {
      // 页面无内容脚本时忽略，设置仍然会保存
    }
  }
  renderStatus();
}

el('provider').addEventListener('click', async (event) => {
  const btn = event.target.closest('button[data-value]');
  if (!btn) return;
  const value = btn.dataset.value;
  if (value === settings.provider) return;

  settings.provider = value;
  await chrome.storage.local.set({ provider: value });
  renderProvider();
  renderStatus();
});

el('autoSite').addEventListener('change', async () => {
  const host = currentHost();
  if (!host) return;

  const checked = el('autoSite').checked;
  settings.siteRules = { ...settings.siteRules };
  settings.siteRules[host] = checked;

  await chrome.storage.local.set({ siteRules: settings.siteRules });
  renderAuto();

  if (checked && supported && page && !page.active) {
    try {
      const res = await sendTab({ type: 'at:translate' });
      if (res && res.ok) page = res;
      renderStatus();
      schedulePoll(300);
    } catch (e) {
      // 忽略：自动翻译规则已保存
    }
  }
});

function openOptions(event) {
  if (event) event.preventDefault();
  chrome.runtime.openOptionsPage();
  window.close();
}

el('openOptions').addEventListener('click', openOptions);
el('settingsLink').addEventListener('click', openOptions);
el('providerHint').addEventListener('click', openOptions);

/* ------------------------------------------------------------------ *
 * 轮询页面进度（递归 setTimeout，避免请求重叠，弹窗关闭即停）
 * ------------------------------------------------------------------ */

function schedulePoll(delay = 900) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(tick, delay);
}

function startPolling() {
  schedulePoll(700);
}

async function tick() {
  if (closed || !supported || !tab) return;
  try {
    const res = await sendTab({ type: 'at:status' });
    if (res && res.ok) {
      const changed = !page ||
        res.active !== page.active ||
        res.done !== page.done ||
        res.total !== page.total ||
        res.error !== page.error ||
        res.target !== page.target;
      page = res;
      if (changed) renderStatus();
    }
  } catch (e) {
    supported = false;
    renderStatus();
    return;
  }
  schedulePoll();
}

window.addEventListener('unload', () => {
  closed = true;
  clearTimeout(pollTimer);
});

init().catch((err) => {
  el('statusText').textContent = '初始化失败：' + ((err && err.message) || err);
});
