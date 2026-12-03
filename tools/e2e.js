/**
 * tools/e2e.js — 在真实浏览器中加载扩展，跑完整链路并截图
 *
 * 流程：本地 mock 谷歌翻译接口 -> 启动浏览器加载扩展 -> 打开示例文章 ->
 *       由 Service Worker 触发翻译 -> 截图正文 / 弹窗 / 设置页
 *
 * 注意：Chrome 137 起移除了命令行加载扩展的能力，本脚本需要
 *   - Chrome 136 及更早版本，或
 *   - Chrome for Testing / Playwright 自带 Chromium（`playwright install chromium`）
 * 当前机器若只有新版 Chrome，请改用 tools/visual.js（渲染真实页面 + chrome 桩）。
 *
 * 运行：npm run e2e（可用 CHROME_PATH 指定 Chrome for Testing 路径）
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { launchOptions } = require('./browser');

const EXT = path.resolve(__dirname, '..');
const SHOTS = path.resolve(__dirname, '..', 'screenshots');

/* ------------------------------------------------------------------ *
 * 示例文章 + 译文词典
 * ------------------------------------------------------------------ */

const ARTICLE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>The Quiet Revolution of Local-First Software</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: #fbfbfd; color: #1b1e24;
    font: 16px/1.75 -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  .wrap { max-width: 720px; margin: 0 auto; padding: 0 24px 80px; }
  nav {
    display: flex; align-items: center; justify-content: space-between;
    padding: 18px 0; border-bottom: 1px solid #e8e9ee; font-size: 14px;
  }
  nav .brand { font-weight: 700; letter-spacing: -.01em; }
  nav ul { display: flex; gap: 20px; list-style: none; margin: 0; padding: 0; color: #5b6270; }
  h1 { font-size: 34px; line-height: 1.25; letter-spacing: -.02em; margin: 36px 0 12px; }
  .meta { color: #7b8291; font-size: 13.5px; margin-bottom: 32px; }
  h2 { font-size: 21px; margin: 34px 0 10px; letter-spacing: -.01em; }
  p { margin: 0 0 18px; }
  a { color: #3b6ef6; text-decoration: none; border-bottom: 1px solid rgba(59,110,246,.3); }
  blockquote {
    margin: 26px 0; padding: 14px 20px; border-left: 3px solid #3b6ef6;
    background: #f4f7ff; color: #35405a; font-style: italic;
  }
  pre {
    background: #1e2230; color: #d6dbe8; padding: 16px 18px; border-radius: 10px;
    overflow-x: auto; font-size: 13px; line-height: 1.65;
  }
  code { font-family: ui-monospace, Menlo, Consolas, monospace; }
  ul.points { padding-left: 22px; }
  ul.points li { margin-bottom: 8px; }
  footer {
    margin-top: 44px; padding-top: 20px; border-top: 1px solid #e8e9ee;
    color: #8a90a0; font-size: 13px; display: flex; justify-content: space-between;
  }
</style>
</head>
<body>
<div class="wrap">
  <nav>
    <span class="brand">Field Notes</span>
    <ul><li>Essays</li><li>Archive</li><li>About</li></ul>
  </nav>

  <h1>The Quiet Revolution of Local-First Software</h1>
  <div class="meta">By Ada Lin · March 2026 · 8 min read</div>

  <p>For twenty years we have been told that the browser is the operating system. It was a good story, and for a while it was even true.</p>

  <p>But something shifted. Storage got cheap, sync engines got clever, and a new generation of applications started keeping the source of truth on your own device instead of a data center three time zones away.</p>

  <h2>Why the pendulum swung back</h2>

  <p>The first reason is latency. A round trip to the cloud costs between eighty and three hundred milliseconds. When you type, that delay is the difference between an interface that feels alive and one that feels like it is thinking about it.</p>

  <p>The second reason is trust. People are starting to notice how much of their work lives in someone else's database, subject to someone else's pricing page and someone else's outage.</p>

  <blockquote>Local-first is not about being offline. It is about owning the copy that matters.</blockquote>

  <p>When a document lives on your disk, opening it is instant, searching it is instant, and backing it up is a folder copy. The network becomes an enhancement rather than a dependency.</p>

  <h2>The hard part</h2>

  <p>Collaboration is where naive local-first designs fall apart. Two people edit the same paragraph while disconnected, then both reconnect. Someone has to decide what the paragraph now says.</p>

  <p>Conflict-free replicated data types, or CRDTs, are the usual answer. They give you a merge that always succeeds, at the cost of a data structure that grows forever unless you compact it.</p>

  <pre><code>const doc = new Doc()
doc.insert(0, "hello")
doc.delete(2, 3)
console.log(doc.toString())</code></pre>

  <p>The engineering is real, but it is no longer exotic. A handful of open source libraries now handle the merge logic that used to take a team a year to get wrong.</p>

  <h2>What to watch</h2>

  <ul class="points">
    <li>Sync engines that hide the network behind a local database API.</li>
    <li>Storage layers that survive a browser cache wipe.</li>
    <li>Permission models that work without a central server.</li>
  </ul>

  <p>None of this will replace the cloud. But it will quietly move the center of gravity back toward the device in your hand, and most users will never notice the moment it happens.</p>

  <footer>
    <span>Field Notes Weekly</span>
    <span>Subscribe</span>
  </footer>
</div>
</body>
</html>`;

const DICT = {
  'Field Notes': '现场笔记',
  'Essays': '随笔',
  'Archive': '归档',
  'About': '关于',
  'The Quiet Revolution of Local-First Software': '本地优先软件的静默革命',
  'By Ada Lin · March 2026 · 8 min read': '作者 Ada Lin · 2026 年 3 月 · 阅读需 8 分钟',
  'For twenty years we have been told that the browser is the operating system. It was a good story, and for a while it was even true.':
    '二十年来，我们一直被告知浏览器就是操作系统。这是个好故事，而且有段时间它甚至是事实。',
  'But something shifted. Storage got cheap, sync engines got clever, and a new generation of applications started keeping the source of truth on your own device instead of a data center three time zones away.':
    '但有些东西变了。存储变便宜了，同步引擎变聪明了，新一代应用开始把数据的真实来源放在你自己的设备上，而不是三个时区之外的数据中心。',
  'Why the pendulum swung back': '钟摆为何摆回来',
  'The first reason is latency. A round trip to the cloud costs between eighty and three hundred milliseconds. When you type, that delay is the difference between an interface that feels alive and one that feels like it is thinking about it.':
    '第一个原因是延迟。一次云端往返要花八十到三百毫秒。当你打字时，这个延迟决定了界面是「活的」，还是「正在思考」。',
  'The second reason is trust. People are starting to notice how much of their work lives in someone else\'s database, subject to someone else\'s pricing page and someone else\'s outage.':
    '第二个原因是信任。人们开始意识到，自己的工作有多少存放在别人的数据库里，受制于别人的定价页和别人的故障。',
  'Local-first is not about being offline. It is about owning the copy that matters.':
    '本地优先不是为了离线，而是为了拥有那份真正重要的副本。',
  'When a document lives on your disk, opening it is instant, searching it is instant, and backing it up is a folder copy. The network becomes an enhancement rather than a dependency.':
    '当文档存在你的磁盘上，打开是瞬时的，搜索是瞬时的，备份就是复制一个文件夹。网络从依赖变成了一种增强。',
  'The hard part': '难的部分',
  'Collaboration is where naive local-first designs fall apart. Two people edit the same paragraph while disconnected, then both reconnect. Someone has to decide what the paragraph now says.':
    '协作是幼稚的本地优先设计崩掉的地方。两个人在断网时编辑同一段文字，然后都重新连上。总得有人决定这段文字现在是什么。',
  'Conflict-free replicated data types, or CRDTs, are the usual answer. They give you a merge that always succeeds, at the cost of a data structure that grows forever unless you compact it.':
    '无冲突复制数据类型（CRDT）是常见的答案。它让合并永远成功，代价是数据结构会不断增长，除非你压缩它。',
  'The engineering is real, but it is no longer exotic. A handful of open source libraries now handle the merge logic that used to take a team a year to get wrong.':
    '这些工程是实打实的，但已不再稀奇。现在几个开源库就能处理过去需要团队花一年才能搞对的合并逻辑。',
  'What to watch': '值得关注的方向',
  'Sync engines that hide the network behind a local database API.': '把网络藏在本地数据库 API 之后的同步引擎。',
  'Storage layers that survive a browser cache wipe.': '能扛住浏览器缓存被清空的存储层。',
  'Permission models that work without a central server.': '不依赖中心服务器的权限模型。',
  'None of this will replace the cloud. But it will quietly move the center of gravity back toward the device in your hand, and most users will never notice the moment it happens.':
    '这些都不会取代云。但它会悄悄把重心移回你手中的设备，而大多数用户永远不会注意到这一切发生的那一刻。',
  'Field Notes Weekly': '现场笔记周刊',
  'Subscribe': '订阅'
};

const misses = new Set();

function translateLine(line) {
  const key = line.trim();
  if (!key) return line;
  if (Object.prototype.hasOwnProperty.call(DICT, key)) return DICT[key];
  misses.add(key);
  return line;
}

/* ------------------------------------------------------------------ *
 * mock 谷歌翻译接口
 * ------------------------------------------------------------------ */

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');

  if (url.pathname === '/translate_a/single') {
    const q = url.searchParams.get('q') || '';
    const lines = q.split('\n');
    const segs = [];
    lines.forEach((line, i) => {
      segs.push([translateLine(line), line, null, null, 10]);
      if (i < lines.length - 1) segs.push(['\n', '\n', null, null, 10]);
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(JSON.stringify([segs, null, 'en']));
    return;
  }

  if (url.pathname === '/article') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(ARTICLE);
    return;
  }

  res.writeHead(404);
  res.end('not found');
});

/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  console.log('mock 接口已启动：', origin);

  const userDataDir = path.join(__dirname, '.tmp', 'chrome-profile');
  fs.mkdirSync(userDataDir, { recursive: true });
  const context = await chromium.launchPersistentContext(userDataDir, launchOptions({
    headless: false,
    viewport: { width: 1180, height: 900 },
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      // Chrome 137+ 默认禁用命令行加载扩展，这里显式关掉该限制
      '--disable-features=DisableLoadExtensionCommandLineSwitch,Translate,msEdgeTranslate',
      '--no-first-run',
      '--no-default-browser-check'
    ]
  }));

  // 等 Service Worker 起来，拿到扩展 ID
  let worker = context.serviceWorkers()[0];
  for (let i = 0; i < 40 && !worker; i++) {
    await sleep(250);
    worker = context.serviceWorkers()[0];
  }
  if (!worker) throw new Error('扩展未加载，Service Worker 没有启动');

  const extId = new URL(worker.url()).host;
  console.log('扩展 ID：', extId);

  // 把谷歌接口指向本地 mock
  await worker.evaluate(async (base) => {
    await chrome.storage.local.set({
      provider: 'google',
      targetLang: 'zh-CN',
      sourceLang: 'auto',
      googleBase: base,
      autoTranslate: false,
      siteRules: {},
      excludedSites: []
    });
  }, origin);

  // 打开文章页
  const page = await context.newPage();
  await page.goto(`${origin}/article`, { waitUntil: 'load' });
  await sleep(800);

  const before = await page.evaluate(() => document.body.innerText.length);
  await page.screenshot({ path: path.join(SHOTS, '01-before.png'), fullPage: false });

  // 由 Service Worker 触发翻译（等价于用户点击「翻译此页」）
  const tabId = await worker.evaluate(async (target) => {
    const tabs = await chrome.tabs.query({});
    const hit = tabs.find((t) => t.url && t.url.startsWith(target));
    if (!hit) throw new Error('找不到目标标签页');
    await chrome.tabs.sendMessage(hit.id, { type: 'at:translate' });
    return hit.id;
  }, origin);

  // 等翻译完成
  let status = null;
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    status = await worker.evaluate(async (id) => {
      try {
        return await chrome.tabs.sendMessage(id, { type: 'at:status' });
      } catch (e) {
        return null;
      }
    }, tabId);
    if (status && status.total > 0 && status.done >= status.total) break;
  }

  console.log('翻译状态：', JSON.stringify(status));
  await sleep(900);

  const after = await page.evaluate(() => document.body.innerText.slice(0, 120));
  await page.screenshot({ path: path.join(SHOTS, '02-translated.png'), fullPage: false });

  // 整页截图，看布局有没有被撑坏
  await page.screenshot({ path: path.join(SHOTS, '03-translated-full.png'), fullPage: true });

  // 弹窗
  const popup = await context.newPage();
  await popup.addInitScript(() => {
    const original = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = async (info) => {
      const all = await original({});
      const hit = all.find((t) => t.url && t.url.includes('/article'));
      if (hit) return [hit];
      return original(info);
    };
  });
  await popup.setViewportSize({ width: 360, height: 520 });
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await sleep(900);
  await popup.screenshot({ path: path.join(SHOTS, '04-popup.png') });

  // 设置页
  const options = await context.newPage();
  await options.setViewportSize({ width: 900, height: 1200 });
  await options.goto(`chrome-extension://${extId}/options.html`);
  await sleep(500);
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

  // 切回原文
  await worker.evaluate(async (id) => {
    await chrome.tabs.sendMessage(id, { type: 'at:restore' });
  }, tabId);
  await sleep(600);
  const restored = await page.evaluate(() => document.body.innerText.slice(0, 120));

  console.log('\n---- 结果 ----');
  console.log('译文片段：', after.replace(/\n/g, ' | ').slice(0, 90));
  console.log('还原片段：', restored.replace(/\n/g, ' | ').slice(0, 90));
  console.log('未命中的词条：', misses.size ? [...misses].join(' / ') : '无');

  await context.close();
  server.close();
}

main().catch(async (err) => {
  console.error('E2E 失败：', err);
  try { server.close(); } catch (e) {}
  process.exit(1);
});
