/**
 * tools/test_dom.js — 用 jsdom 跑 content.js 的真实逻辑
 *
 * 验证四件事：
 *   1. 该翻的翻了、不该翻的（code/pre/notranslate/纯数字）没动
 *   2. 替换后 DOM 结构完全一致 —— 这是「不影响布局」的核心保证
 *   3. 行内元素之间的空白不丢失
 *   4. 「显示原文」能逐字节还原到初始状态
 *
 * 运行：npm run test:dom
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const SRC = path.join(__dirname, '..', 'content.js');
const SHARED_SRC = path.join(__dirname, '..', 'shared.js');
const source = fs.readFileSync(SRC, 'utf8');
const sharedSource = fs.readFileSync(SHARED_SRC, 'utf8');

/* ------------------------------------------------------------------ */

const HTML = `<!DOCTYPE html><html lang="en"><body>
  <h1 id="title">Hello World</h1>
  <p id="inline">Click <a href="#">here</a> to <strong>continue</strong> reading.</p>
  <pre id="code"><code>const x = 1;</code></pre>
  <p id="no" class="notranslate">Do not translate me</p>
  <button id="btn">Submit form</button>
  <div id="mixed">Text before <div>nested block</div> text after</div>
  <ul id="list"><li>Item one</li><li>Item two</li></ul>
  <span id="num">2024</span>
  <p id="empty">   </p>
</body></html>`;

const dom = new JSDOM(HTML, { runScripts: 'outside-only', url: 'https://example.com/article' });
const { window } = dom;
const { document } = window;

// jsdom 没有布局引擎，补一个假的 getClientRects 让可见性判断通过
window.Element.prototype.getClientRects = function () {
  return [{ x: 0, y: 0, width: 10, height: 10 }];
};

/* ------------------------------ chrome 桩 ------------------------------ */

const listeners = [];
const translateCalls = [];
let storageListener = null;

window.chrome = {
  runtime: {
    onMessage: { addListener: (fn) => listeners.push(fn) },
    sendMessage: async (msg) => {
      if (msg.type === 'at:translate') {
        translateCalls.push(msg.texts.slice());
        return { ok: true, results: msg.texts.map((t) => `【${t}】`), failed: 0 };
      }
      return { ok: true };
    }
  },
  storage: {
    local: {
      get: async () => ({ provider: 'google', targetLang: 'zh-CN', sourceLang: 'auto' }),
      set: async () => {}
    },
    onChanged: { addListener: (fn) => { storageListener = fn; } }
  }
};

window.eval(sharedSource);
window.eval(source);

/* ------------------------------ 工具 ------------------------------ */

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? '  → ' + extra : ''}`); }
}

function eq(name, actual, expected) {
  ok(name, actual === expected, `实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`);
}

function send(msg) {
  return new Promise((resolve) => {
    const fn = listeners[0];
    if (!fn) return resolve(null);
    fn(msg, {}, resolve);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 结构骨架：标签序列 + 文本节点占位，用来证明替换前后 DOM 结构没变 */
function skeleton(node) {
  const parts = [];
  (function walk(n) {
    for (const child of n.childNodes) {
      if (child.nodeType === 1) {
        parts.push(`<${child.tagName.toLowerCase()}>`);
        walk(child);
        parts.push(`</${child.tagName.toLowerCase()}>`);
      } else if (child.nodeType === 3) {
        parts.push('#text');
      }
    }
  })(node);
  return parts.join('');
}

async function waitDone(timeout = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const status = await send({ type: 'at:status' });
    if (status && status.total > 0 && status.done >= status.total) return status;
    await sleep(40);
  }
  return send({ type: 'at:status' });
}

/* ------------------------------ 用例 ------------------------------ */

async function run() {
  const originalHTML = document.body.innerHTML;
  const originalSkeleton = skeleton(document.body);

  console.log('\n[1] 触发整页翻译');
  const before = await send({ type: 'at:translate' });
  ok('状态回执正常', before && before.ok === true);
  const status = await waitDone();
  ok('任务已完成', status && status.done === status.total && status.total > 0,
    JSON.stringify(status));
  eq('进入译文态', status.active, true);

  console.log('\n[2] 内容正确替换');
  eq('标题已翻译', document.getElementById('title').textContent, '【Hello World】');
  eq('列表项已翻译', document.querySelectorAll('#list li')[0].textContent, '【Item one】');
  eq('按钮文字已翻译', document.getElementById('btn').textContent, '【Submit form】');
  eq('嵌套块内的文字已翻译', document.querySelector('#mixed div').textContent, '【nested block】');

  console.log('\n[3] 不该翻的内容原封不动');
  eq('code/pre 未翻译', document.getElementById('code').textContent, 'const x = 1;');
  eq('notranslate 未翻译', document.getElementById('no').textContent, 'Do not translate me');
  eq('纯数字未翻译', document.getElementById('num').textContent, '2024');
  eq('纯空白未翻译', document.getElementById('empty').textContent, '   ');

  console.log('\n[4] 行内结构保留、空白不丢');
  const inline = document.getElementById('inline');
  eq('行内链接仍在', inline.querySelectorAll('a').length, 1);
  eq('加粗仍在', inline.querySelectorAll('strong').length, 1);
  eq('整段文本', inline.textContent, '【Click】 【here】 【to】 【continue】 【reading.】');
  ok('没有出现连续空格', !/  /.test(inline.textContent), inline.textContent);
  ok('行内元素之间保留单空格', /】\s【/.test(inline.textContent));

  console.log('\n[5] DOM 结构零改动（布局不受影响）');
  eq('元素结构完全一致', skeleton(document.body), originalSkeleton);

  console.log('\n[6] 批量合并请求生效');
  ok('行内 5 个文本节点合并成 1 次请求',
    translateCalls.some((texts) => texts.length === 5),
    JSON.stringify(translateCalls.map((t) => t.length)));

  console.log('\n[7] 动态内容增量翻译');
  const p = document.createElement('p');
  p.id = 'dynamic';
  p.textContent = 'Lazy loaded text';
  document.body.appendChild(p);
  await sleep(1100);
  eq('新增节点被自动翻译', document.getElementById('dynamic').textContent, '【Lazy loaded text】');

  console.log('\n[8] 显示原文可无损还原');
  await send({ type: 'at:restore' });
  eq('动态节点也还原成原文', document.getElementById('dynamic').textContent, 'Lazy loaded text');
  document.getElementById('dynamic').remove();   // 测试自己加的节点，比对前移除
  const restored = document.body.innerHTML;
  ok('还原后与初始 HTML 完全一致', restored === originalHTML,
    restored.length + ' vs ' + originalHTML.length);

  console.log('\n[9] 二次翻译仍然正确（原文未被污染）');
  await send({ type: 'at:translate' });
  const status2 = await waitDone();
  eq('再次翻译成功', status2.active, true);
  eq('标题仍正确', document.getElementById('title').textContent, '【Hello World】');

  await send({ type: 'at:restore' });
  eq('二次还原仍无损', document.body.innerHTML, originalHTML);

  console.log('\n[10] 目标语言脚本识别');
  const ja = document.createElement('p');
  ja.id = 'ja-src';
  ja.textContent = 'こんにちは世界';
  document.body.appendChild(ja);
  await send({ type: 'at:setTarget', target: 'ja' });
  await send({ type: 'at:translate' });
  await waitDone();
  eq('日文内容在目标为日文时跳过', document.getElementById('ja-src').textContent, 'こんにちは世界');
  eq('英文内容仍然翻译', document.getElementById('title').textContent, '【Hello World】');
  await send({ type: 'at:restore' });

  console.log('\n[11] 设置变化：加入永不翻译后立即还原');
  await send({ type: 'at:translate' });
  await waitDone();
  storageListener({ excludedSites: { oldValue: [], newValue: ['example.com'] } }, 'local');
  await sleep(120);
  eq('标题立即还原为原文', document.getElementById('title').textContent, 'Hello World');
  const excludedStatus = await send({ type: 'at:status' });
  eq('已退出译文态', excludedStatus.active, false);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
}

run().catch((e) => {
  console.error('\n测试崩溃：', e);
  process.exit(1);
});
