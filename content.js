/**
 * content.js — 页面侧翻译控制器
 *
 * 设计要点：
 *   1. 只替换文本节点的 nodeValue，不包裹 <font>/<span>，DOM 结构完全不变 —— 布局零影响
 *   2. 同一块级容器内的相邻文本节点合并成一组翻译，保证句子上下文完整
 *   3. 严格保留每个文本节点原有的前后空白，避免中英文之间空格丢失导致粘连
 *   4. 原文全部存在内存 Map 里，随时可无损还原
 *   5. MutationObserver 增量翻译动态内容，滚动加载/单页应用切换都能跟上
 */

(() => {
  'use strict';

  if (window.__AUTO_TRANSLATE_CS__) return;

  // shared.js 由 manifest 排在 content.js 之前注入，popup 补注入时也保持同样顺序。
  const AT = globalThis.AT;
  if (!AT) {
    console.warn('[Auto Translate] shared.js 未加载，内容脚本停止初始化');
    return;
  }
  window.__AUTO_TRANSLATE_CS__ = true;

  const TOAST_ID = '__at_toast__';
  const CONCURRENCY = 4;
  const OBSERVE_DELAY = 700;
  const REQUEST_TIMEOUT = 30000;
  const INCREMENTAL_BATCH = 80;

  /* ------------------------------------------------------------------ *
   * 不翻译的区域
   * ------------------------------------------------------------------ */

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE',
    'CODE', 'PRE', 'KBD', 'SAMP', 'VAR', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'OPTGROUP',
    'SVG', 'MATH', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'VIDEO', 'AUDIO', 'TRACK', 'MAP', 'AREA',
    'BR', 'HR', 'IMG', 'PICTURE', 'SOURCE'
  ]);

  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'CAPTION', 'DD', 'DETAILS', 'DIALOG',
    'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HGROUP', 'HR', 'LEGEND', 'LI',
    'MAIN', 'MENU', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY',
    'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
    'BUTTON', 'LABEL'
  ]);

  const SKIP_CLASSES = ['notranslate', 'no-translate', 'notranslate-text'];

  /* ------------------------------------------------------------------ *
   * 状态
   * ------------------------------------------------------------------ */

  const entries = new Map();     // TextNode -> { original, translated }
  let active = false;            // 当前是否处于「显示译文」状态
  let runToken = 0;              // 每次新的翻译任务自增，用于作废旧任务
  let stats = { done: 0, total: 0, failed: 0 };
  let lastError = '';
  let observer = null;
  let debounceTimer = null;
  let flushCount = 0;
  const pendingRoots = new Set();   // 增量翻译的待处理根节点，跨批次保留不丢

  let settings = AT.normalize({});

  /* ------------------------------------------------------------------ *
   * 基础工具
   * ------------------------------------------------------------------ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 拆分文本节点的前导/尾随空白，替换后原样拼回，保证行内元素间距不变 */
  function splitWS(value) {
    const lead = (value.match(/^\s*/) || [''])[0];
    const trail = (value.match(/\s*$/) || [''])[0];
    const core = value.slice(lead.length, value.length - trail.length);
    return { lead, trail, core };
  }

  function nearestBlock(el) {
    let node = el;
    let guard = 0;
    while (node && guard++ < 60) {
      if (node.nodeType === 1 && BLOCK_TAGS.has(node.tagName)) return node;
      node = node.parentElement;
    }
    return document.body || el;
  }

  function shouldSkip(el) {
    if (!el || el.nodeType !== 1) return true;
    if (SKIP_TAGS.has(el.tagName)) return true;

    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && depth++ < 6) {
      if (node.isContentEditable) return true;
      if (node.getAttribute && node.getAttribute('translate') === 'no') return true;
      if (node.hasAttribute && node.hasAttribute('data-at-ignore')) return true;
      const cls = node.classList;
      if (cls && cls.length) {
        for (const c of SKIP_CLASSES) if (cls.contains(c)) return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  /** 是否值得送去翻译：过滤纯数字、纯符号、单字符噪声 */
  function isTranslatableText(raw) {
    const text = raw.trim();
    if (!text) return false;
    if (text.length > 6000) return false;
    if (text.length === 1) return /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(text);
    if (!/\p{L}/u.test(text)) return false;         // 至少要有一个字母
    if (looksLikeTarget(text)) return false;        // 已经是目标语言，跳过
    return true;
  }

  /** 目标语言使用非拉丁文字时，用字符占比快速判断“已经是目标语言”。 */
  const TARGET_SCRIPTS = {
    ja: /[\u3040-\u30ff]/g,
    ko: /[\uac00-\ud7af]/g,
    ru: /[\u0400-\u04ff]/g,
    uk: /[\u0400-\u04ff]/g,
    ar: /[\u0600-\u06ff]/g,
    fa: /[\u0600-\u06ff]/g,
    he: /[\u0590-\u05ff]/g,
    th: /[\u0e00-\u0e7f]/g,
    hi: /[\u0900-\u097f]/g
  };

  function looksLikeTarget(text) {
    const target = String(settings.targetLang || '').toLowerCase();
    if (!target) return false;

    if (target.startsWith('zh')) {
      const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
      return cjk / text.length > 0.4;
    }

    const pattern = TARGET_SCRIPTS[target.split('-')[0]];
    if (!pattern) return false;   // 拉丁字母目标语言无法可靠区分，交给翻译接口
    const matches = (text.match(pattern) || []).length;
    return matches / text.length > 0.3;
  }

  /* ------------------------------------------------------------------ *
   * DOM 扫描与分组
   * ------------------------------------------------------------------ */

  function collectTextNodes(root) {
    if (!root) return [];
    const out = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const value = node.nodeValue;
        if (!value || !value.trim()) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (shouldSkip(parent)) return NodeFilter.FILTER_REJECT;
        if (!isTranslatableText(value)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let node;
    while ((node = walker.nextNode())) out.push(node);
    return out;
  }

  /** 把同一块级容器内的连续文本节点归为一组，一次请求翻译，保留上下文 */
  function groupNodes(nodes) {
    const groups = [];
    let current = null;
    for (const node of nodes) {
      const block = nearestBlock(node.parentElement);
      if (current && current.block === block) {
        current.nodes.push(node);
      } else {
        current = { block, nodes: [node] };
        groups.push(current);
      }
    }
    return groups;
  }

  function isRendered(el) {
    if (!el || !el.isConnected) return false;
    try {
      return el.getClientRects().length > 0;
    } catch (e) {
      return true;
    }
  }

  function collectGroups(root) {
    const groups = groupNodes(collectTextNodes(root));
    return groups.filter((g) => isRendered(g.block) && g.nodes.some((n) => !entries.has(n)));
  }

  /* ------------------------------------------------------------------ *
   * 翻译执行
   * ------------------------------------------------------------------ */

  /** 给消息请求加超时，避免 Service Worker 被回收时页面一直停在“翻译中”。 */
  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const err = new Error('翻译服务响应超时，请重试');
        err.name = 'TimeoutError';
        reject(err);
      }, ms);
      promise.then(
        (value) => { clearTimeout(timer); resolve(value); },
        (err) => { clearTimeout(timer); reject(err); }
      );
    });
  }

  async function requestTexts(texts) {
    let res;
    try {
      res = await withTimeout(chrome.runtime.sendMessage({
        type: 'at:translate',
        texts,
        target: settings.targetLang,
        source: settings.sourceLang,
        provider: settings.provider
      }), REQUEST_TIMEOUT);
    } catch (e) {
      if (e && e.name === 'TimeoutError') throw e;
      throw new Error('扩展连接已失效，请刷新页面后重试');
    }
    if (!res) throw new Error('翻译服务无响应，请重试');
    if (!res.ok) throw new Error(res.error || '翻译失败');
    return {
      results: Array.isArray(res.results) ? res.results : [],
      failed: res.failed || 0
    };
  }

  function applyTranslation(node, part, translated) {
    const original = node.nodeValue;
    if (typeof translated !== 'string') return;
    const clean = translated.trim();
    if (!clean) return;
    const value = part.lead + clean + part.trail;
    entries.set(node, { original, translated: value });
    if (value !== original) node.nodeValue = value;
  }

  async function translateGroup(group, token) {
    const nodes = group.nodes.filter((n) => n.isConnected && !entries.has(n));
    if (!nodes.length) return { count: 0, failed: 0 };

    const parts = nodes.map((n) => splitWS(n.nodeValue));
    const cores = parts.map((p) => p.core);
    let failed = 0;

    // 单节点：直接翻
    if (nodes.length === 1) {
      if (!cores[0]) return { count: 0, failed: 0 };
      const res = await requestTexts([cores[0]]);
      if (token !== runToken) return { count: 0, failed: 0 };
      if (res.results[0]) applyTranslation(nodes[0], parts[0], res.results[0]);
      return { count: 1, failed: res.failed ? 1 : 0 };
    }

    // 组内文本自带换行会破坏分隔协议，逐条翻译
    if (cores.some((c) => !c || c.includes('\n'))) {
      for (let i = 0; i < nodes.length; i++) {
        if (!cores[i] || !nodes[i].isConnected) continue;
        const res = await requestTexts([cores[i]]);
        if (token !== runToken) return { count: 0, failed };
        if (res.results[0]) applyTranslation(nodes[i], parts[i], res.results[0]);
        if (res.failed) failed++;
      }
      return { count: nodes.length, failed };
    }

    const res = await requestTexts(cores);
    if (token !== runToken) return { count: 0, failed };
    for (let i = 0; i < nodes.length; i++) {
      if (res.results[i]) applyTranslation(nodes[i], parts[i], res.results[i]);
    }
    return { count: nodes.length, failed: res.failed || 0 };
  }

  async function translateGroups(groups, token, resetStats) {
    if (resetStats) stats = { done: 0, total: groups.length, failed: 0 };
    else stats.total += groups.length;

    if (!groups.length) return;

    const queue = groups.slice();
    const total = stats.total;
    const visible = resetStats || groups.length >= 10;

    if (visible) showToast();

    const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      while (queue.length) {
        if (token !== runToken) return;
        const group = queue.shift();
        try {
          const result = await translateGroup(group, token);
          if (result.failed > 0) stats.failed++;
        } catch (err) {
          stats.failed++;
          lastError = (err && err.message) || '翻译失败';
        }
        stats.done++;
        if (visible) updateToast(total);
      }
    });

    await Promise.all(workers);

    if (token !== runToken) return;
    if (stats.failed && stats.failed >= stats.total && stats.total > 0) {
      hideToast();
      throw new Error(lastError || '翻译失败');
    }
    if (visible) scheduleHideToast(stats.failed > 0);
  }

  /* ------------------------------------------------------------------ *
   * 主流程
   * ------------------------------------------------------------------ */

  /** 返回 true 表示确实翻译了内容，false 表示页面上暂时没有可翻译的东西 */
  async function translatePage({ quiet = false } = {}) {
    if (!document.body) return false;
    if (active) return true;

    const token = ++runToken;
    active = true;
    lastError = '';
    stats = { done: 0, total: 0, failed: 0 };

    try {
      const groups = collectGroups(document.body);
      if (!groups.length) {
        active = false;
        hideToast();
        if (!quiet) showToastMessage('没有找到可翻译的内容');
        return false;
      }
      await translateGroups(groups, token, true);
      startObserver();
      return true;
    } catch (err) {
      if (token === runToken) {
        active = false;
        lastError = (err && err.message) || '翻译失败';
        if (!quiet) showToastMessage(lastError, 'error');
      }
      throw err;
    }
  }

  function restorePage() {
    runToken++;               // 作废所有在途任务
    active = false;
    lastError = '';
    hideToast();
    stopObserver();

    for (const [node, entry] of entries) {
      if (!node.isConnected) continue;
      // 页面自己改过的节点不要覆盖，尊重站点的动态更新
      if (node.nodeValue === entry.translated) node.nodeValue = entry.original;
    }
    entries.clear();
    stats = { done: 0, total: 0, failed: 0 };
  }

  /* ------------------------------------------------------------------ *
   * 动态内容增量翻译
   * ------------------------------------------------------------------ */

  function pruneEntries() {
    for (const node of entries.keys()) {
      if (!node.isConnected) entries.delete(node);
    }
  }

  function startObserver() {
    if (observer) return;
    observer = new MutationObserver(onMutations);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  /** 还原后立刻停掉监听，避免在用户不需要翻译时白白消耗页面性能 */
  function stopObserver() {
    clearTimeout(debounceTimer);
    debounceTimer = null;
    pendingRoots.clear();
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function scheduleFlush() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (!active || !pendingRoots.size) return;
      if (++flushCount % 8 === 0) pruneEntries();

      // 单批限制节点量，剩余根节点留到下一批，避免大页面一次性卡住主线程。
      const all = [...pendingRoots];
      pendingRoots.clear();
      const batch = all.slice(0, INCREMENTAL_BATCH);
      for (const root of all.slice(INCREMENTAL_BATCH)) pendingRoots.add(root);

      runIncremental(batch).finally(() => {
        if (active && pendingRoots.size) scheduleFlush();
      });
    }, OBSERVE_DELAY);
  }

  function onMutations(records) {
    if (!active) return;

    const roots = [];
    for (const record of records) {
      if (record.type === 'characterData') {
        const node = record.target;
        const entry = entries.get(node);
        if (entry && node.nodeValue === entry.translated) continue;  // 我们自己写的，忽略
        if (entry) entries.delete(node);                             // 站点更新了内容，重新翻
        if (node.parentElement) roots.push(node.parentElement);
      } else if (record.type === 'childList') {
        for (const added of record.addedNodes) {
          if (added.nodeType === 1) {
            if (added.id === TOAST_ID || added.hasAttribute('data-at-ignore')) continue;
            roots.push(added);
          } else if (added.nodeType === 3 && added.nodeValue && added.nodeValue.trim()) {
            if (added.parentElement) roots.push(added.parentElement);
          }
        }
      }
    }

    if (!roots.length) return;
    for (const root of roots) pendingRoots.add(root);
    scheduleFlush();
  }

  async function runIncremental(roots) {
    const token = runToken;
    const nodes = [];
    const seen = new Set();
    for (const root of roots) {
      if (!root || !root.isConnected) continue;
      for (const node of collectTextNodes(root)) {
        if (seen.has(node)) continue;
        seen.add(node);
        nodes.push(node);
      }
    }
    if (!nodes.length) return;

    const groups = groupNodes(nodes).filter(
      (g) => isRendered(g.block) && g.nodes.some((n) => !entries.has(n))
    );
    if (!groups.length) return;

    try {
      await translateGroups(groups, token, false);
    } catch (e) {
      // 增量翻译失败不打扰用户，保留原文即可
    }
  }

  /* ------------------------------------------------------------------ *
   * 页面内进度浮层（Shadow DOM，样式与页面完全隔离）
   * ------------------------------------------------------------------ */

  let toastRoot = null;
  let toastHost = null;
  let hideTimer = null;

  function ensureToast() {
    if (toastRoot) return toastRoot;
    const host = document.createElement('div');
    host.id = TOAST_ID;
    host.setAttribute('data-at-ignore', '1');
    host.style.cssText =
      'all:initial;position:fixed;right:18px;bottom:18px;z-index:2147483647;pointer-events:none;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .card {
          --ink: #191a18;
          --muted: #56605a;
          --line: #ded8cb;
          --paper: #fffdf8;
          --accent: #1f4fa3;
          --ok: #2f7d4f;
          --error: #a3261d;
          font: 12px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
                "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
          width: 224px;
          max-width: calc(100vw - 36px);
          padding: 10px 12px 10px 13px;
          border: 1px solid var(--line);
          border-left: 3px solid var(--accent);
          border-radius: 10px;
          background: var(--paper);
          color: var(--ink);
          box-shadow: 0 12px 30px rgba(25, 26, 24, .16), 0 2px 6px rgba(25, 26, 24, .06);
          opacity: 0;
          transform: translateY(6px);
          transition: opacity .18s ease, transform .18s ease;
          pointer-events: none;
        }
        .card.show { opacity: 1; transform: translateY(0); }
        .card.done { border-left-color: var(--ok); }
        .card.error { border-left-color: var(--error); }
        .card.info { border-left-color: var(--accent); }
        .row { display: flex; align-items: center; gap: 7px; }
        .dot {
          width: 6px; height: 6px; border-radius: 50%;
          background: var(--accent); flex: 0 0 auto;
          animation: pulse 1.1s ease-in-out infinite;
        }
        .card.done .dot { animation: none; background: var(--ok); }
        .card.info .dot { animation: none; background: var(--accent); }
        .card.error .dot { animation: none; background: var(--error); }
        @keyframes pulse { 0%, 100% { opacity: 1 } 50% { opacity: .3 } }
        .label {
          flex: 1 1 auto;
          min-width: 0;
          font-weight: 600;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .card.error .label { white-space: normal; overflow-wrap: anywhere; }
        .count {
          flex: 0 0 auto;
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-size: 10.5px;
          color: var(--muted);
          font-variant-numeric: tabular-nums;
        }
        .bar {
          height: 2px;
          margin-top: 8px;
          border-radius: 2px;
          background: #ece7dc;
          overflow: hidden;
        }
        .bar i {
          display: block; height: 100%; width: 0%;
          border-radius: 2px;
          background: var(--accent);
          transition: width .25s ease;
        }
        .card.done .bar i { background: var(--ok); }
        .card.error .bar i { background: var(--error); width: 100% !important; }
        @media (prefers-reduced-motion: reduce) {
          .card, .bar i { transition-duration: .01ms; }
          .dot { animation: none; }
        }
      </style>
      <div class="card" id="card" role="status" aria-live="polite" aria-atomic="true">
        <div class="row">
          <span class="dot" aria-hidden="true"></span>
          <span class="label" id="label">正在翻译…</span>
          <span class="count" id="count"></span>
        </div>
        <div class="bar" aria-hidden="true"><i id="fill"></i></div>
      </div>`;
    (document.documentElement || document.body).appendChild(host);
    toastHost = host;
    toastRoot = shadow;
    return shadow;
  }

  function showToast() {
    clearTimeout(hideTimer);
    const root = ensureToast();
    const card = root.getElementById('card');
    card.className = 'card show';
    root.getElementById('label').textContent = '正在翻译…';
    updateToast(stats.total);
  }

  function updateToast(total) {
    if (!toastRoot) return;
    const root = toastRoot;
    const t = total || stats.total;
    const d = Math.min(stats.done, t || stats.done);
    const label = root.getElementById('label');
    const count = root.getElementById('count');
    const fill = root.getElementById('fill');
    label.textContent = '正在翻译…';
    count.textContent = t ? `${d}/${t}` : '';
    fill.style.width = t ? `${Math.round((d / t) * 100)}%` : '0%';
  }

  function scheduleHideToast(partial) {
    if (!toastRoot) return;
    const root = toastRoot;
    const card = root.getElementById('card');
    card.classList.add('done');
    root.getElementById('label').textContent = partial ? '部分内容未翻译' : '翻译完成';
    root.getElementById('count').textContent = '';
    root.getElementById('fill').style.width = '100%';
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hideToast, 1400);
  }

  function showToastMessage(message, kind) {
    const root = ensureToast();
    const card = root.getElementById('card');
    card.className = 'card show' + (kind === 'error' ? ' error' : ' info');
    root.getElementById('label').textContent = message || '';
    root.getElementById('count').textContent = '';
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hideToast, kind === 'error' ? 3600 : 2200);
  }

  function hideToast() {
    clearTimeout(hideTimer);
    if (!toastRoot) return;
    const card = toastRoot.getElementById('card');
    if (card) card.classList.remove('show');

    // 淡出后彻底移除宿主节点，不给页面留下任何残留
    const host = toastHost;
    toastRoot = null;
    toastHost = null;
    if (host) {
      setTimeout(() => {
        if (host.isConnected) host.remove();
      }, 220);
    }
  }

  /* ------------------------------------------------------------------ *
   * 与扩展其它部分通信
   * ------------------------------------------------------------------ */

  function status() {
    return {
      active,
      target: settings.targetLang,
      source: settings.sourceLang,
      provider: settings.provider,
      done: stats.done,
      total: stats.total,
      failed: stats.failed,
      error: lastError,
      host: location.hostname
    };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'at:ping') {
      sendResponse({ ok: true, ...status() });
      return;
    }

    if (msg.type === 'at:status') {
      sendResponse({ ok: true, ...status() });
      return;
    }

    if (msg.type === 'at:translate') {
      if (!active) {
        translatePage().catch(() => {});
      }
      sendResponse({ ok: true, ...status() });
      return;
    }

    if (msg.type === 'at:restore') {
      restorePage();
      sendResponse({ ok: true, ...status() });
      return;
    }

    if (msg.type === 'at:toggle') {
      if (active) restorePage();
      else translatePage().catch(() => {});
      sendResponse({ ok: true, ...status() });
      return;
    }

    if (msg.type === 'at:setTarget') {
      const changed = msg.target && msg.target !== settings.targetLang;
      if (changed) {
        settings.targetLang = msg.target;
        chrome.storage.local.set({ targetLang: msg.target }).catch(() => {});
        if (active) {
          restorePage();
          setTimeout(() => translatePage().catch(() => {}), 80);
        }
      }
      sendResponse({ ok: true, ...status() });
      return;
    }
  });

  /* 设置变化即时生效 */
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;

    const prev = settings;
    const patch = {};
    for (const [key, change] of Object.entries(changes)) patch[key] = change.newValue;
    settings = AT.normalize({ ...settings, ...patch });

    // 用户把当前站点加入“永不翻译”后，正在显示的译文应立即还原。
    if (active && AT.isExcluded(location.hostname, settings.excludedSites)) {
      restorePage();
      return;
    }

    const needRetranslate =
      settings.targetLang !== prev.targetLang ||
      settings.provider !== prev.provider ||
      settings.sourceLang !== prev.sourceLang ||
      settings.googleBase !== prev.googleBase ||
      JSON.stringify(settings.custom) !== JSON.stringify(prev.custom);

    if (needRetranslate && active) {
      restorePage();
      setTimeout(() => translatePage().catch(() => {}), 80);
    }
  });

  /* ------------------------------------------------------------------ *
   * 启动：读取设置，必要时自动翻译
   * ------------------------------------------------------------------ */

  async function boot() {
    try {
      settings = AT.normalize(await chrome.storage.local.get(null));
    } catch (e) {
      return;
    }

    const host = location.hostname;
    if (!AT.autoEnabledFor(host, settings)) return;

    // 等页面首屏稳定一点再动手，避免和站点自身的渲染打架
    await sleep(350);
    if (document.visibilityState === 'hidden') return;

    // 单页应用首屏可能是空的，隔一小段时间重试几次；网络/接口错误则不再重试。
    for (let attempt = 0; attempt < 4; attempt++) {
      let done = false;
      try {
        done = await translatePage({ quiet: true });
      } catch (e) {
        return;
      }
      if (done) return;
      await sleep(900);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
