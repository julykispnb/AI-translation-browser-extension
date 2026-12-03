/**
 * background.js — 翻译服务层（MV3 Service Worker）
 *
 * 职责：
 *   1. 统一对外提供 { texts: string[], target, source, provider } -> string[] 的翻译能力
 *   2. 两种来源：免费谷歌翻译 / 用户自定义第三方 API
 *   3. 批量合并、并发池、失败重试、内存缓存，保证稳定性与响应速度
 *
 * 放在 Service Worker 而不是内容脚本里请求，是为了绕开页面 CSP 与跨域限制。
 */

'use strict';

// 设置模型与默认值只在 shared.js 维护，Service Worker 通过 importScripts 复用。
importScripts('shared.js');

const AT = globalThis.AT;
const DEFAULTS = AT.DEFAULTS;

/* ------------------------------------------------------------------ *
 * 设置读取
 * ------------------------------------------------------------------ */

async function getSettings() {
  let stored = {};
  try {
    stored = await chrome.storage.local.get(null);
  } catch (e) {
    stored = {};
  }
  return AT.normalize(stored);
}

/* ------------------------------------------------------------------ *
 * 通用工具
 * ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 限制并发执行，避免对上游接口造成瞬时压力 */
async function pool(items, limit, worker) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}

/** 带超时与退避重试的 fetch。计时器在每次尝试结束时清理，避免悬挂。 */
async function fetchWithRetry(url, init = {}, retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await sleep(400 * (attempt + 1));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(400 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(describeFetchError(lastErr));
}

/** 把底层网络异常翻译成用户能看懂、能行动的中文提示。 */
function describeFetchError(err) {
  if (!err) return '网络错误';
  if (err.name === 'AbortError') return '请求超时（20 秒），请检查网络后重试';
  const message = String(err.message || '');
  if (err.name === 'TypeError' || /^(failed to fetch|networkerror|load failed)$/i.test(message)) {
    return '网络请求失败：无法连接翻译接口，请检查网络、代理或接口地址';
  }
  return message || '网络错误';
}

/* ------------------------------------------------------------------ *
 * 译文缓存（进程内 LRU，Service Worker 休眠后自动清空，不会写盘膨胀）
 * ------------------------------------------------------------------ */

const CACHE_MAX = 4000;
const cache = new Map();

function cacheGet(key) {
  if (!cache.has(key)) return undefined;
  const val = cache.get(key);
  cache.delete(key);
  cache.set(key, val);       // 命中后移到队尾
  return val;
}

function cacheSet(key, val) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, val);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

/**
 * 缓存还必须绑定“接口配置”：换了代理地址、模板、密钥或响应路径后，
 * 旧译文不应继续命中，否则用户会以为新配置没有生效。
 */
function providerFingerprint(settings, provider) {
  if (provider === 'custom') {
    const c = settings.custom || {};
    return ['custom', c.url, c.method, c.responsePath, c.headers, c.body, c.key].join('\u0001');
  }
  return 'google\u0001' + (settings.googleBase || DEFAULTS.googleBase);
}

/* ------------------------------------------------------------------ *
 * 谷歌翻译（免费网页接口）
 * ------------------------------------------------------------------ */

const GOOGLE_MAX_CHARS = 1600;

/** 把超长文本按句子边界切开，避免 GET 请求过长被拒（切分保证字符无损） */
function splitLongText(text, max = 1500) {
  if (text.length <= max) return [text];
  const pieces = [];
  let buf = '';
  // 按「到标点为止 + 其后的空白」切片，不丢任何字符
  const parts = text.match(/[^。！？；.!?;]*[。！？；.!?;]+\s*|[^。！？；.!?;]+/g) || [text];
  for (const part of parts) {
    if (!part) continue;
    if (part.length > max) {
      if (buf) { pieces.push(buf); buf = ''; }
      for (let i = 0; i < part.length; i += max) pieces.push(part.slice(i, i + max));
      continue;
    }
    if (buf.length + part.length > max) { pieces.push(buf); buf = ''; }
    buf += part;
  }
  if (buf) pieces.push(buf);
  return pieces.length ? pieces : [text];
}

async function googleRaw(text, target, source, base) {
  const root = (base || DEFAULTS.googleBase).replace(/\/+$/, '');
  const url =
    `${root}/translate_a/single?client=gtx&dt=t&ie=UTF-8&oe=UTF-8` +
    `&sl=${encodeURIComponent(source || 'auto')}&tl=${encodeURIComponent(target)}` +
    `&q=${encodeURIComponent(text)}`;

  const res = await fetchWithRetry(url, {
    headers: { Accept: 'application/json,text/plain,*/*' }
  });

  if (!res.ok) {
    if (res.status === 400) throw new Error('谷歌翻译拒绝了该请求（文本过长或语言代码无效）');
    if (res.status === 429) throw new Error('谷歌翻译请求过于频繁，请稍后重试');
    throw new Error(`谷歌翻译请求失败（HTTP ${res.status}）`);
  }

  const raw = await res.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error('谷歌翻译返回内容无法解析，接口可能被网络拦截');
  }
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('谷歌翻译返回格式异常');
  }
  // data[0] 是分段数组，每段 [译文, 原文, ...]；换行会作为独立分段返回，直接拼接即可复原
  return data[0]
    .filter((seg) => Array.isArray(seg) && typeof seg[0] === 'string')
    .map((seg) => seg[0])
    .join('');
}

/** 单条文本翻译（内部自动处理超长切分） */
async function googleOne(text, target, source, base) {
  if (text.length <= GOOGLE_MAX_CHARS) return googleRaw(text, target, source, base);
  const out = [];
  for (const piece of splitLongText(text, GOOGLE_MAX_CHARS - 100)) {
    out.push(await googleRaw(piece, target, source, base));
  }
  return out.join('');
}

/** 按条数与字符总量切块，一次请求翻译多条 */
function buildChunks(texts, maxItems = 12, maxChars = 1400) {
  const chunks = [];
  let cur = [];
  let len = 0;
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i];
    if (t.length > maxChars) {
      if (cur.length) { chunks.push(cur); cur = []; len = 0; }
      chunks.push([i]);
      continue;
    }
    if (cur.length && (cur.length >= maxItems || len + t.length + 1 > maxChars)) {
      chunks.push(cur); cur = []; len = 0;
    }
    cur.push(i);
    len += t.length + 1;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

/**
 * 批量谷歌翻译：把多条文本用换行拼成一次请求，回来再按换行拆开。
 * 若拆出的段数与输入条数不一致（少数语言/内容会出现），退回逐条翻译，保证不错位。
 * 单块失败不会拖垮整批：记录错误继续下一块，全部失败才向上抛，交给 UI 报错。
 */
async function translateWithGoogle(texts, target, source, base) {
  const map = new Map();
  const chunks = buildChunks(texts);
  let firstError = null;

  for (const idxs of chunks) {
    if (idxs.length === 1) {
      const i = idxs[0];
      try {
        map.set(texts[i], await googleOne(texts[i], target, source, base));
      } catch (e) {
        if (!firstError) firstError = e;
      }
      continue;
    }

    const joined = idxs.map((i) => texts[i]).join('\n');
    let parts = null;
    try {
      parts = (await googleOne(joined, target, source, base)).split('\n');
    } catch (e) {
      if (!firstError) firstError = e;
    }

    if (parts && parts.length === idxs.length) {
      idxs.forEach((i, k) => map.set(texts[i], parts[k]));
    } else if (!parts) {
      // 合并请求直接失败，本块内逐条再试一次
      for (const i of idxs) {
        try {
          map.set(texts[i], await googleOne(texts[i], target, source, base));
        } catch (e) {
          if (!firstError) firstError = e;
        }
      }
    } else {
      // 能拿到结果但段数对不上：逐条翻译，宁可慢一点也不串行错位
      for (const i of idxs) {
        try {
          map.set(texts[i], await googleOne(texts[i], target, source, base));
        } catch (e) {
          if (!firstError) firstError = e;
        }
      }
    }
  }

  if (map.size === 0 && firstError) throw firstError;
  return map;
}

/* ------------------------------------------------------------------ *
 * 自定义第三方翻译 API
 * ------------------------------------------------------------------ */

/**
 * 模板变量：
 *   {{text}}        当前文本（URL 中自动 URL 编码，请求体/请求头中自动 JSON 转义）
 *   {{textRaw}}     当前文本原文
 *   {{textUrl}}     当前文本 URL 编码
 *   {{target}}      目标语言代码
 *   {{targetUpper}} 目标语言代码大写（DeepL 需要）
 *   {{source}}      源语言代码（auto 表示自动识别）
 *   {{sourceUpper}} 源语言代码大写
 *   {{key}}         API 密钥
 */
function renderTemplate(tpl, text, target, source, key, escape) {
  return String(tpl).replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, name) => {
    switch (name) {
      case 'text': return escape(text);
      case 'textRaw': return text;
      case 'textUrl': return encodeURIComponent(text);
      case 'target': return escape(target);
      case 'targetUpper': return escape(target.toUpperCase());
      case 'source': return escape(source || 'auto');
      case 'sourceUpper': return escape((source || 'auto').toUpperCase());
      // 密钥可能包含引号、斜杠等字符：URL 中编码，JSON 中转义，避免模板被破坏。
      case 'key': return key == null ? '' : escape(String(key));
      default: return whole;
    }
  });
}

const escapeForUrl = (s) => encodeURIComponent(s);
const escapeForJson = (s) => JSON.stringify(String(s)).slice(1, -1);

function parseHeaders(raw) {
  if (!raw || !raw.trim()) return {};
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    throw new Error('请求头不是合法的 JSON，请检查设置');
  }
  const out = {};
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (k) out[k] = String(v);
    }
  }
  return out;
}

function resolvePath(obj, path) {
  if (!path) return typeof obj === 'string' ? obj : null;
  return String(path)
    .split('.')
    .map((p) => p.trim())
    .filter(Boolean)
    .reduce((acc, key) => {
      if (acc == null) return null;
      return acc[/^\d+$/.test(key) ? Number(key) : key];
    }, obj);
}

async function customOne(text, target, source, cfg) {
  if (!cfg || !cfg.url) {
    throw new Error('尚未配置自定义 API 地址，请点击「设置」填写接口信息');
  }
  const key = cfg.key || '';
  const method = String(cfg.method || 'POST').toUpperCase();
  const url = renderTemplate(cfg.url, text, target, source, key, escapeForUrl);
  const headers = parseHeaders(renderTemplate(cfg.headers || '{}', text, target, source, key, escapeForJson));

  const init = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = renderTemplate(cfg.body || '', text, target, source, key, escapeForJson);
    if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
  }

  const res = await fetchWithRetry(url, init);
  const raw = await res.text();

  if (!res.ok) {
    throw new Error(`接口返回 HTTP ${res.status}${raw ? '：' + raw.slice(0, 120) : ''}`);
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    // 接口直接返回纯文本且未配置响应路径时，把整体当译文
    if (!cfg.responsePath) {
      const plain = raw.trim();
      if (plain) return plain;
    }
    throw new Error('接口返回的不是 JSON，无法按「响应路径」解析');
  }

  const val = cfg.responsePath
    ? resolvePath(data, cfg.responsePath)
    : (typeof data === 'string' ? data : resolvePath(data, ''));

  if (val == null) {
    throw new Error('未能从响应中取到译文，请检查「响应路径」设置');
  }
  return typeof val === 'string' ? val : String(val);
}

async function translateWithCustom(texts, target, source, cfg) {
  const map = new Map();
  let firstError = null;
  let success = 0;

  await pool(texts, 3, async (t) => {
    try {
      map.set(t, await customOne(t, target, source, cfg));
      success++;
    } catch (e) {
      if (!firstError) firstError = e;
    }
  });

  if (success === 0 && firstError) throw firstError;
  return map;
}

/* ------------------------------------------------------------------ *
 * 对外统一入口
 * ------------------------------------------------------------------ */

async function handleTranslate({ texts, target, source, provider }) {
  if (!Array.isArray(texts) || texts.length === 0) return { ok: true, results: [], failed: 0 };

  const settings = await getSettings();
  const prov = provider || settings.provider;
  const tgt = target || settings.targetLang;
  const src = source || settings.sourceLang || 'auto';

  const results = new Array(texts.length);
  const missing = [];
  let failed = 0;
  const fingerprint = providerFingerprint(settings, prov);

  for (let i = 0; i < texts.length; i++) {
    const key = `${prov}|${src}|${tgt}|${fingerprint}|${texts[i]}`;
    const hit = cacheGet(key);
    if (hit !== undefined) results[i] = hit;
    else missing.push(i);
  }

  if (missing.length) {
    // 同一批次内去重，避免重复请求
    const uniq = [...new Set(missing.map((i) => texts[i]))];
    const map = prov === 'custom'
      ? await translateWithCustom(uniq, tgt, src, settings.custom)
      : await translateWithGoogle(uniq, tgt, src, settings.googleBase);

    for (const i of missing) {
      const text = texts[i];
      const value = map.get(text);
      if (typeof value === 'string' && value.length) {
        results[i] = value;
        cacheSet(`${prov}|${src}|${tgt}|${fingerprint}|${text}`, value);
      } else {
        results[i] = text;   // 取不到就保留原文，绝不破坏页面
        failed++;
      }
    }
  }

  return { ok: true, results, failed };
}

/* ------------------------------------------------------------------ *
 * 消息路由
 * ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'at:translate') {
    handleTranslate(msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || '翻译失败' }));
    return true;   // 异步响应
  }

  if (msg.type === 'at:test') {
    (async () => {
      const settings = await getSettings();
      const target = msg.target || settings.targetLang;
      const source = msg.source || settings.sourceLang || 'auto';
      const provider = msg.provider || settings.provider;
      const sample = msg.text || 'Hello world. This is a translation test.';
      const googleBase = (msg.googleBase || '').trim() || settings.googleBase;
      try {
        const map = provider === 'custom'
          ? await translateWithCustom([sample], target, source, msg.config || settings.custom)
          : await translateWithGoogle([sample], target, source, googleBase);
        sendResponse({ ok: true, translated: map.get(sample) || '', provider, target });
      } catch (e) {
        sendResponse({ ok: false, error: (e && e.message) || '测试失败' });
      }
    })();
    return true;
  }

  if (msg.type === 'at:openOptions') {
    chrome.runtime.openOptionsPage();
    return;
  }
});

/* ------------------------------------------------------------------ *
 * 快捷键 / 首次安装
 * ------------------------------------------------------------------ */

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-translate') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'at:toggle' });
  } catch (e) {
    // 页面未注入内容脚本（如 chrome:// 页面），忽略
  }
});

chrome.runtime.onInstalled.addListener(async (details) => {
  try {
    const stored = await chrome.storage.local.get(null);
    // 只补齐缺失项，不用默认值覆盖用户已经保存的自定义接口等设置。
    const patch = {};
    for (const [key, value] of Object.entries(DEFAULTS)) {
      if (!(key in stored)) patch[key] = value;
    }
    if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  } catch (e) {
    // 存储暂时不可用时不影响扩展安装完成
  }
  if (details.reason === 'install') {
    chrome.runtime.openOptionsPage();
  }
});
