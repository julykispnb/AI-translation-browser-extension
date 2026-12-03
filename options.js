/** options.js — 设置页 */

'use strict';

const el = (id) => document.getElementById(id);
const AT = window.AT;
const { LANGS, DEFAULTS } = AT;

const PRESETS = {
  openai: {
    url: 'https://api.openai.com/v1/chat/completions',
    method: 'POST',
    headers: '{\n  "Content-Type": "application/json",\n  "Authorization": "Bearer {{key}}"\n}',
    body: '{\n  "model": "gpt-4o-mini",\n  "temperature": 0,\n  "messages": [\n    {\n      "role": "system",\n      "content": "你是一名专业翻译。把用户提供的文本翻译成 {{target}}，只输出译文本身，不要解释、不要加引号。"\n    },\n    { "role": "user", "content": "{{text}}" }\n  ]\n}',
    responsePath: 'choices.0.message.content'
  },
  deepl: {
    url: 'https://api-free.deepl.com/v2/translate',
    method: 'POST',
    headers: '{\n  "Content-Type": "application/x-www-form-urlencoded",\n  "Authorization": "DeepL-Auth-Key {{key}}"\n}',
    body: 'text={{textUrl}}&target_lang={{targetUpper}}',
    responsePath: 'translations.0.text'
  },
  generic: {
    url: 'https://api.example.com/translate?q={{textUrl}}&target={{target}}',
    method: 'GET',
    headers: '{\n  "Authorization": "Bearer {{key}}"\n}',
    body: '',
    responsePath: 'data.translation'
  }
};

let state = null;
let dirty = false;
let statusTimer = null;

/* ------------------------------------------------------------------ */

function buildLangOptions(select, includeAuto) {
  select.innerHTML = '';
  if (includeAuto) {
    const auto = document.createElement('option');
    auto.value = 'auto';
    auto.textContent = '自动识别';
    select.appendChild(auto);
  }
  for (const [code, name] of LANGS) {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = `${name}（${code}）`;
    select.appendChild(opt);
  }
  // 只有目标语言支持手填代码；原文语言必须是接口认识的标准代码或 auto。
  if (!includeAuto) {
    const custom = document.createElement('option');
    custom.value = '__custom__';
    custom.textContent = '自定义…';
    select.appendChild(custom);
  }
}

function setSelectValue(select, value) {
  const exists = [...select.options].some((o) => o.value === value);
  select.value = exists ? value : '__custom__';
  return exists;
}

/* ------------------------------------------------------------------ *
 * 载入
 * ------------------------------------------------------------------ */

async function load() {
  state = await window.AT.read();

  // 翻译来源
  for (const radio of document.querySelectorAll('input[name="provider"]')) {
    radio.checked = radio.value === state.provider;
  }

  el('googleBase').value = state.googleBase || DEFAULTS.googleBase;

  el('apiUrl').value = state.custom.url || '';
  el('apiMethod').value = state.custom.method || 'POST';
  el('apiKey').value = state.custom.key || '';
  el('apiHeaders').value = state.custom.headers || DEFAULTS.custom.headers;
  el('apiBody').value = state.custom.body || DEFAULTS.custom.body;
  el('apiPath').value = state.custom.responsePath || '';

  // 语言
  buildLangOptions(el('sourceLang'), true);
  buildLangOptions(el('targetLang'), false);

  el('sourceLang').value = state.sourceLang || 'auto';

  const targetKnown = setSelectValue(el('targetLang'), state.targetLang || 'zh-CN');
  el('customLangField').hidden = targetKnown;
  if (!targetKnown) el('customLang').value = state.targetLang || '';

  // 自动翻译
  el('autoTranslate').checked = !!state.autoTranslate;
  el('excludedSites').value = (state.excludedSites || []).join('\n');

  renderRules();
  syncProviderCards();
}

/* ------------------------------------------------------------------ *
 * 渲染
 * ------------------------------------------------------------------ */

function syncProviderCards() {
  const checked = document.querySelector('input[name="provider"]:checked');
  const provider = checked ? checked.value : 'google';

  for (const radio of document.querySelectorAll('.radio[data-provider]')) {
    radio.classList.toggle('selected', radio.dataset.provider === provider);
  }

  el('googleCard').hidden = provider !== 'google';
  el('customCard').hidden = provider !== 'custom';
}

function renderRules() {
  const box = el('siteRules');
  box.innerHTML = '';
  const entries = Object.entries(state.siteRules || {});

  if (!entries.length) {
    const empty = document.createElement('span');
    empty.className = 'empty';
    empty.textContent = '暂无站点规则。在弹出面板打开「自动翻译此网站」即可添加。';
    box.appendChild(empty);
    return;
  }

  entries.sort((a, b) => a[0].localeCompare(b[0]));
  for (const [host, enabled] of entries) {
    const chip = document.createElement('span');
    chip.className = 'rule' + (enabled ? '' : ' host-off');

    const text = document.createElement('span');
    text.className = 'host-name';
    text.textContent = host;
    text.title = host;
    chip.appendChild(text);

    const stateLabel = document.createElement('span');
    stateLabel.className = 'state';
    stateLabel.textContent = enabled ? '自动' : '跳过';
    chip.appendChild(stateLabel);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = '移除规则';
    remove.setAttribute('aria-label', `移除 ${host} 的规则`);
    remove.addEventListener('click', async () => {
      const hadOtherChanges = dirty;
      delete state.siteRules[host];
      try {
        await chrome.storage.local.set({ siteRules: state.siteRules });
        renderRules();
        flash(hadOtherChanges ? '规则已移除；其它修改尚未保存' : '已移除规则', false);
      } catch (err) {
        flash('移除失败：' + ((err && err.message) || err), true);
      }
    });
    chip.appendChild(remove);

    box.appendChild(chip);
  }
}

/* ------------------------------------------------------------------ *
 * 表单读取
 * ------------------------------------------------------------------ */

function currentProvider() {
  const checked = document.querySelector('input[name="provider"]:checked');
  return checked ? checked.value : 'google';
}

function currentTarget() {
  const value = el('targetLang').value;
  if (value === '__custom__') return el('customLang').value.trim();
  return value;
}

function readCustom() {
  return {
    url: el('apiUrl').value.trim(),
    method: el('apiMethod').value,
    key: el('apiKey').value,
    headers: el('apiHeaders').value,
    body: el('apiBody').value,
    responsePath: el('apiPath').value.trim()
  };
}

/* ------------------------------------------------------------------ *
 * 提示
 * ------------------------------------------------------------------ */

function flash(message, isError) {
  const box = el('saveStatus');
  box.textContent = message;
  box.classList.toggle('err', !!isError);
  box.classList.add('show');
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => box.classList.remove('show'), 2400);
}

function markDirty() {
  if (dirty) return;
  dirty = true;
  const box = el('saveStatus');
  box.textContent = '有未保存的修改';
  box.classList.remove('err');
  box.classList.add('show');
}

/* ------------------------------------------------------------------ *
 * 事件
 * ------------------------------------------------------------------ */

for (const radio of document.querySelectorAll('input[name="provider"]')) {
  radio.addEventListener('change', () => {
    syncProviderCards();
    markDirty();
  });
}

el('targetLang').addEventListener('change', () => {
  const isCustom = el('targetLang').value === '__custom__';
  el('customLangField').hidden = !isCustom;
  if (isCustom) el('customLang').focus();
  markDirty();
});

el('preset').addEventListener('change', () => {
  const preset = PRESETS[el('preset').value];
  if (!preset) return;
  el('apiUrl').value = preset.url;
  el('apiMethod').value = preset.method;
  el('apiHeaders').value = preset.headers;
  el('apiBody').value = preset.body;
  el('apiPath').value = preset.responsePath;
  el('preset').value = '';
  markDirty();
  flash('模板已填充，记得填写密钥并测试', false);
});

el('testBtn').addEventListener('click', async () => {
  const provider = currentProvider();
  const target = currentTarget();

  if (provider === 'custom' && !el('apiUrl').value.trim()) {
    setTestResult('请先填写接口地址', 'err');
    return;
  }
  if (!target) {
    setTestResult('请先选择目标语言', 'err');
    return;
  }

  setTestResult('测试中…', '');
  el('testBtn').disabled = true;

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'at:test',
      provider,
      config: readCustom(),
      googleBase: el('googleBase').value.trim(),
      target,
      source: el('sourceLang').value || 'auto'
    });

    if (res && res.ok) {
      const text = String(res.translated || '').slice(0, 60);
      setTestResult(`连接成功：${text}`, 'ok');
    } else {
      setTestResult('失败：' + ((res && res.error) || '未知错误'), 'err');
    }
  } catch (err) {
    setTestResult('失败：' + ((err && err.message) || err), 'err');
  } finally {
    el('testBtn').disabled = false;
  }
});

function setTestResult(message, kind) {
  const box = el('testResult');
  box.textContent = message;
  box.className = 'test-result' + (kind ? ' ' + kind : '');
}

el('saveBtn').addEventListener('click', async () => {
  const provider = currentProvider();
  const target = currentTarget();

  if (!target) {
    flash('请填写目标语言', true);
    el('targetLang').focus();
    return;
  }

  const custom = readCustom();
  if (provider === 'custom') {
    if (!custom.url) {
      flash('请填写自定义接口地址', true);
      el('apiUrl').focus();
      return;
    }
    try {
      JSON.parse(custom.headers || '{}');
    } catch (e) {
      flash('请求头不是合法的 JSON', true);
      el('apiHeaders').focus();
      return;
    }
  }

  const excluded = AT.normalizeExcluded(el('excludedSites').value.split('\n'));

  const next = {
    provider,
    targetLang: target,
    sourceLang: el('sourceLang').value || 'auto',
    googleBase: el('googleBase').value.trim() || DEFAULTS.googleBase,
    autoTranslate: el('autoTranslate').checked,
    siteRules: state.siteRules || {},
    excludedSites: excluded,
    custom
  };

  const saveBtn = el('saveBtn');
  const label = saveBtn.textContent;
  saveBtn.disabled = true;
  saveBtn.textContent = '保存中…';
  try {
    await chrome.storage.local.set(next);
    state = { ...state, ...next };
    dirty = false;
    flash('已保存', false);
  } catch (err) {
    flash('保存失败：' + ((err && err.message) || err), true);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = label;
  }
});

el('resetBtn').addEventListener('click', async () => {
  if (!confirm('确定要恢复默认设置吗？自定义接口配置也会被清空。')) return;
  try {
    await chrome.storage.local.clear();
    await chrome.storage.local.set(JSON.parse(JSON.stringify(DEFAULTS)));
    await load();
    dirty = false;
    flash('已恢复默认设置', false);
  } catch (err) {
    flash('恢复失败：' + ((err && err.message) || err), true);
  }
});

document.addEventListener('input', (event) => {
  if (event.target.closest('.savebar') || event.target.id === 'preset') return;
  markDirty();
});

document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === 's') {
    event.preventDefault();
    el('saveBtn').click();
  }
});

/* 离开页面前提醒未保存的修改 */
window.addEventListener('beforeunload', (event) => {
  if (!dirty) return;
  event.preventDefault();
  event.returnValue = '';
});

/* 滚动时高亮当前分区 */
function startSectionNav() {
  const links = [...document.querySelectorAll('.rail nav a')];
  const sections = links
    .map((link) => document.querySelector(link.getAttribute('href')))
    .filter(Boolean);
  if (!links.length || !sections.length) return;

  const setActive = (id) => {
    for (const link of links) {
      const active = link.getAttribute('href') === '#' + id;
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    }
  };

  let frame = 0;
  const update = () => {
    frame = 0;
    const line = window.scrollY + Math.min(180, window.innerHeight * 0.28);
    let current = sections[0].id;

    for (const section of sections) {
      const top = section.getBoundingClientRect().top + window.scrollY;
      if (top <= line) current = section.id;
    }

    // 页面滚到底时，最后一个分区可能永远到不了判定线，直接高亮它。
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) {
      current = sections[sections.length - 1].id;
    }
    setActive(current);
  };

  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };

  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);
  for (const link of links) link.addEventListener('click', () => setTimeout(update, 360));
  update();
}

startSectionNav();

load().catch((err) => {
  flash('加载设置失败：' + ((err && err.message) || err), true);
});
