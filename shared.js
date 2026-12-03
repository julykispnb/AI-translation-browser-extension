/**
 * shared.js — 设置模型、语言表与站点规则的唯一来源。
 *
 * 同时被 Service Worker（importScripts）、内容脚本、弹窗与设置页加载。
 * 不依赖 window，避免在 MV3 worker 里拿不到 DOM 全局对象。
 */

(function (root) {
  'use strict';

  const LANGS = [
    ['zh-CN', '简体中文'],
    ['zh-TW', '繁體中文'],
    ['en', 'English'],
    ['ja', '日本語'],
    ['ko', '한국어'],
    ['fr', 'Français'],
    ['de', 'Deutsch'],
    ['es', 'Español'],
    ['ru', 'Русский'],
    ['pt', 'Português'],
    ['it', 'Italiano'],
    ['ar', 'العربية'],
    ['th', 'ไทย'],
    ['vi', 'Tiếng Việt'],
    ['id', 'Bahasa Indonesia'],
    ['ms', 'Bahasa Melayu'],
    ['hi', 'हिन्दी'],
    ['tr', 'Türkçe'],
    ['nl', 'Nederlands'],
    ['pl', 'Polski'],
    ['uk', 'Українська'],
    ['sv', 'Svenska'],
    ['fa', 'فارسی'],
    ['he', 'עברית']
  ];

  const DEFAULT_CUSTOM = Object.freeze({
    url: '',
    method: 'POST',
    headers: '{\n  "Content-Type": "application/json"\n}',
    body: '{\n  "text": "{{text}}",\n  "target_lang": "{{target}}",\n  "source_lang": "{{source}}"\n}',
    responsePath: '',
    key: ''
  });

  const DEFAULTS = Object.freeze({
    provider: 'google',
    targetLang: 'zh-CN',
    sourceLang: 'auto',
    googleBase: 'https://translate.googleapis.com',
    autoTranslate: false,
    siteRules: Object.freeze({}),
    excludedSites: Object.freeze([]),
    custom: DEFAULT_CUSTOM
  });

  /** 浏览器内置页面、扩展页等无法注入内容脚本的地址。 */
  const RESTRICTED_URL = /^(chrome|edge|about|chrome-extension|moz-extension|devtools|view-source|chrome-search|chrome-untrusted|data):/i;

  const isPlainObject = (value) =>
    !!value && typeof value === 'object' && !Array.isArray(value);

  /** 允许用户输入带协议、路径、通配符的域名，统一成可比较的 host。 */
  function normalizeHost(value) {
    return String(value == null ? '' : value)
      .trim()
      .toLowerCase()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
      .replace(/^\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/^\*\./, '')
      .replace(/^\.+|\.+$/g, '');
  }

  function normalizeExcluded(list) {
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map(normalizeHost).filter(Boolean))];
  }

  function normalizeSiteRules(rules) {
    if (!isPlainObject(rules)) return {};
    const out = {};
    for (const [key, value] of Object.entries(rules)) {
      const host = normalizeHost(key);
      if (host && typeof value === 'boolean') out[host] = value;
    }
    return out;
  }

  function normalizeCustom(custom) {
    const src = isPlainObject(custom) ? custom : {};
    const text = (value, fallback) => (typeof value === 'string' ? value : fallback);
    return {
      url: text(src.url, DEFAULT_CUSTOM.url),
      method: String(src.method || DEFAULT_CUSTOM.method).toUpperCase() === 'GET' ? 'GET' : 'POST',
      headers: text(src.headers, DEFAULT_CUSTOM.headers),
      body: text(src.body, DEFAULT_CUSTOM.body),
      responsePath: text(src.responsePath, DEFAULT_CUSTOM.responsePath),
      key: text(src.key, DEFAULT_CUSTOM.key)
    };
  }

  /** 把任意存储内容整理成完整、可安全使用的设置对象。 */
  function normalize(stored) {
    const src = isPlainObject(stored) ? stored : {};
    return {
      provider: src.provider === 'custom' ? 'custom' : 'google',
      targetLang: typeof src.targetLang === 'string' && src.targetLang.trim()
        ? src.targetLang.trim()
        : DEFAULTS.targetLang,
      sourceLang: typeof src.sourceLang === 'string' && src.sourceLang.trim()
        ? src.sourceLang.trim()
        : DEFAULTS.sourceLang,
      googleBase: typeof src.googleBase === 'string' && src.googleBase.trim()
        ? src.googleBase.trim().replace(/\/+$/, '')
        : DEFAULTS.googleBase,
      autoTranslate: src.autoTranslate === true,
      siteRules: normalizeSiteRules(src.siteRules),
      excludedSites: normalizeExcluded(src.excludedSites),
      custom: normalizeCustom(src.custom)
    };
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch (e) {
      return '';
    }
  }

  /** host 等于 domain，或是它的子域。 */
  function hostMatches(host, domain) {
    const h = normalizeHost(host);
    const d = normalizeHost(domain);
    if (!h || !d) return false;
    return h === d || h.endsWith('.' + d);
  }

  function isExcluded(host, excludedSites) {
    const list = Array.isArray(excludedSites) ? excludedSites : [];
    return list.some((domain) => hostMatches(host, domain));
  }

  /**
   * 站点级自动翻译决策：
   *   站点规则 true  -> 开；false -> 关；没有规则时跟随全局 autoTranslate。
   * “永不翻译”优先级最高。
   */
  function autoEnabledFor(host, settings) {
    const s = settings || DEFAULTS;
    if (!host || isExcluded(host, s.excludedSites)) return false;
    const rules = s.siteRules || {};
    const rule = Object.prototype.hasOwnProperty.call(rules, host) ? rules[host] : undefined;
    return rule === true || (rule !== false && s.autoTranslate === true);
  }

  function langName(code) {
    const hit = LANGS.find(([value]) => value === code);
    return hit ? hit[1] : code;
  }

  const AT = {
    LANGS,
    DEFAULTS,
    RESTRICTED_URL,
    normalize,
    normalizeHost,
    normalizeExcluded,
    hostOf,
    hostMatches,
    isExcluded,
    autoEnabledFor,
    langName,

    /** 读取完整设置（补齐默认值）。 */
    async read() {
      let stored = {};
      try {
        stored = await chrome.storage.local.get(null);
      } catch (e) {
        stored = {};
      }
      return normalize(stored);
    }
  };

  root.AT = AT;
})(typeof globalThis !== 'undefined' ? globalThis : this);
