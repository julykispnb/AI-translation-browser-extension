/**
 * tools/visual.js — 用真实 Chrome 渲染，验证「翻译后布局是否稳定」并输出界面截图
 *
 * 说明：Chrome 137+ 已移除命令行加载扩展的能力，这里改为把 content.js 注入真实页面、
 * 用桩替换 chrome.* 接口，其余渲染与布局完全走真实引擎，因此视觉与布局结论是可信的。
 *
 * 运行：npm run visual（可用 CHROME_PATH 指定浏览器路径）
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { launchOptions } = require('./browser');
const { ARTICLE, DICT } = require('./fixture');

const ROOT = path.resolve(__dirname, '..');
const SHOTS = path.join(ROOT, 'screenshots');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8'
};

/* ------------------------------------------------------------------ */

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');

  if (url.pathname === '/article') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(ARTICLE);
    return;
  }

  const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

/* ------------------------------------------------------------------ *
 * 页面内 chrome 桩
 * ------------------------------------------------------------------ */

function articleStubScript(dict) {
  return `(() => {
    const DICT = ${JSON.stringify(dict)};
    let listener = null;
    const base = window.chrome || {};
    base.runtime = {
      onMessage: { addListener: (fn) => { listener = fn; } },
      sendMessage: async (msg) => {
        if (msg.type === 'at:translate') {
          return { ok: true, results: msg.texts.map((t) => DICT[t.trim()] || t), failed: 0 };
        }
        return { ok: true };
      },
      lastError: null
    };
    base.storage = {
      local: {
        get: async () => ({ provider: 'google', targetLang: 'zh-CN', sourceLang: 'auto' }),
        set: async () => {}
      },
      onChanged: { addListener: () => {} }
    };
    window.chrome = base;
    window.__atSend = (msg) => new Promise((resolve) => {
      if (!listener) return resolve(null);
      listener(msg, {}, resolve);
    });
  })();`;
}

function uiStubScript(state) {
  return `(() => {
    const state = ${JSON.stringify(state)};
    let store = state.settings;
    const base = window.chrome || {};
    base.runtime = {
      onMessage: { addListener: () => {} },
      sendMessage: async (msg) => {
        if (msg.type === 'at:test') return { ok: true, translated: '你好，世界。这是一次翻译测试。' };
        return { ok: true };
      },
      openOptionsPage: () => {}
    };
    base.storage = {
      local: {
        get: async (keys) => {
          if (keys === null || keys === undefined) return { ...store };
          if (typeof keys === 'string') return { [keys]: store[keys] };
          return { ...store };
        },
        set: async (obj) => { store = { ...store, ...obj }; }
      },
      onChanged: { addListener: () => {} }
    };
    base.tabs = {
      query: async () => [{ id: 1, url: state.tabUrl, active: true }],
      sendMessage: async () => state.pageStatus
    };
    base.scripting = { executeScript: async () => [] };
    base.commands = { getAll: async () => [{ name: 'toggle-translate', shortcut: 'Alt+T' }] };
    window.chrome = base;
  })();`;
}

/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function boxOf(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  }, selector);
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  console.log('本地服务：', origin);

  const browser = await chromium.launch(launchOptions({ headless: true }));
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, deviceScaleFactor: 2 });

  /* ---------------- 文章页 ---------------- */
  const page = await context.newPage();
  await page.addInitScript(articleStubScript(DICT));
  await page.goto(`${origin}/article`, { waitUntil: 'load' });
  await sleep(300);

  const before = await page.evaluate(() => ({
    height: document.documentElement.scrollHeight,
    width: document.documentElement.scrollWidth,
    elements: document.querySelectorAll('*').length,
    text: document.body.innerText.length
  }));
  await page.screenshot({ path: path.join(SHOTS, '01-before.png') });

  await page.addScriptTag({ path: path.join(ROOT, 'shared.js') });
  await page.addScriptTag({ path: path.join(ROOT, 'content.js') });
  await sleep(300);
  await page.evaluate(() => window.__atSend({ type: 'at:translate' }));

  for (let i = 0; i < 40; i++) {
    await sleep(200);
    const st = await page.evaluate(() => window.__atSend({ type: 'at:status' }));
    if (st && st.total > 0 && st.done >= st.total) break;
  }
  await sleep(600);

  const after = await page.evaluate(() => ({
    height: document.documentElement.scrollHeight,
    width: document.documentElement.scrollWidth,
    elements: document.querySelectorAll('*').length,
    text: document.body.innerText.length,
    overflowX: document.documentElement.scrollWidth > window.innerWidth
  }));

  await page.screenshot({ path: path.join(SHOTS, '02-translated.png') });
  await page.screenshot({ path: path.join(SHOTS, '03-translated-full.png'), fullPage: true });

  const p1 = await boxOf(page, 'p');
  const h1 = await boxOf(page, 'h1');

  /* ---------------- 弹窗 ---------------- */
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 360, height: 520 });
  await popup.addInitScript(uiStubScript({
    tabUrl: 'https://fieldnotes.example.com/local-first',
    pageStatus: { ok: true, active: true, target: 'zh-CN', source: 'auto', provider: 'google', done: 14, total: 14, failed: 0, error: '', host: 'fieldnotes.example.com' },
    settings: {
      provider: 'google', targetLang: 'zh-CN', sourceLang: 'auto',
      googleBase: 'https://translate.googleapis.com', autoTranslate: false,
      siteRules: {}, excludedSites: [],
      custom: { url: '', method: 'POST', headers: '{}', body: '', responsePath: '', key: '' }
    }
  }));
  await popup.goto(`${origin}/popup.html`);
  await sleep(700);
  const popupHeight = await popup.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
  await popup.setViewportSize({ width: 360, height: popupHeight });
  await popup.screenshot({ path: path.join(SHOTS, '04-popup.png') });

  /* ---------------- 弹窗：自定义接口未配置 ---------------- */
  const popupUnconfigured = await context.newPage();
  await popupUnconfigured.setViewportSize({ width: 360, height: 520 });
  await popupUnconfigured.addInitScript(uiStubScript({
    tabUrl: 'https://example.com/',
    pageStatus: { ok: true, active: false, target: 'zh-CN', source: 'auto', provider: 'custom', done: 0, total: 0, failed: 0, error: '', host: 'example.com' },
    settings: {
      provider: 'custom', targetLang: 'zh-CN', sourceLang: 'auto',
      googleBase: 'https://translate.googleapis.com', autoTranslate: false,
      siteRules: {}, excludedSites: [],
      custom: { url: '', method: 'POST', headers: '{}', body: '', responsePath: '', key: '' }
    }
  }));
  await popupUnconfigured.goto(`${origin}/popup.html`);
  await sleep(500);
  const unconfiguredHeight = await popupUnconfigured.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
  await popupUnconfigured.setViewportSize({ width: 360, height: unconfiguredHeight });
  await popupUnconfigured.screenshot({ path: path.join(SHOTS, '08-popup-unconfigured.png') });

  /* ---------------- 设置页 ---------------- */
  const options = await context.newPage();
  await options.setViewportSize({ width: 960, height: 1200 });
  await options.addInitScript(uiStubScript({
    tabUrl: 'https://fieldnotes.example.com/local-first',
    pageStatus: { ok: true, active: false },
    settings: {
      provider: 'custom', targetLang: 'zh-CN', sourceLang: 'auto',
      googleBase: 'https://translate.googleapis.com', autoTranslate: true,
      siteRules: { 'news.ycombinator.com': true, 'mail.google.com': false },
      excludedSites: ['bank.example.com'],
      custom: {
        url: 'https://api.openai.com/v1/chat/completions',
        method: 'POST',
        headers: '{\n  "Content-Type": "application/json",\n  "Authorization": "Bearer {{key}}"\n}',
        body: '{\n  "model": "gpt-4o-mini",\n  "messages": [\n    { "role": "user", "content": "{{text}}" }\n  ]\n}',
        responsePath: 'choices.0.message.content',
        key: 'sk-demo'
      }
    }
  }));
  await options.goto(`${origin}/options.html`);
  await sleep(600);
  // 全页截图时把固定保存栏放回文档流，避免它遮住表单内容。
  await options.evaluate(() => {
    const bar = document.querySelector('.savebar');
    if (bar) {
      bar.style.position = 'static';
      bar.style.boxShadow = 'none';
    }
    document.body.style.paddingBottom = '0';
    window.scrollTo(0, 0);
  });
  await options.screenshot({ path: path.join(SHOTS, '05-options.png'), fullPage: true });

  /* ---------------- 还原 ---------------- */
  await page.bringToFront();
  await page.evaluate(() => window.__atSend({ type: 'at:restore' }));
  await sleep(400);
  const restored = await page.evaluate(() => ({
    height: document.documentElement.scrollHeight,
    text: document.body.innerText.slice(0, 40)
  }));

  console.log('\n---- 布局对比 ----');
  console.log('翻译前：高度', before.height, '宽度', before.width, '元素数', before.elements, '文本长度', before.text);
  console.log('翻译后：高度', after.height, '宽度', after.width, '元素数', after.elements, '文本长度', after.text);
  console.log('横向溢出：', after.overflowX);
  console.log('首段尺寸：', JSON.stringify(p1), '标题尺寸：', JSON.stringify(h1));
  console.log('还原后：高度', restored.height, '首段文本：', restored.text.replace(/\n/g, ' '));

  await browser.close();
  server.close();
}

main().catch((e) => {
  console.error(e);
  try { server.close(); } catch (err) {}
  process.exit(1);
});
