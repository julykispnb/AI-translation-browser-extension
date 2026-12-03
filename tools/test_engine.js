/**
 * tools/test_engine.js — 在 Node 里跑 background.js 的真实代码路径
 * 用假的 chrome API 与 fetch 验证：批量拼接/拆分、失败兜底、模板渲染、响应解析、缓存。
 *
 * 运行：node tools/test_engine.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'background.js');

/* ------------------------------ 桩 ------------------------------ */

const storage = {};

const chromeStub = {
  storage: {
    local: {
      get: async (keys) => {
        if (keys === null || keys === undefined) return { ...storage };
        if (typeof keys === 'string') return { [keys]: storage[keys] };
        if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, storage[k]]));
        return { ...storage };
      },
      set: async (obj) => Object.assign(storage, obj)
    }
  },
  runtime: {
    onMessage: { addListener() {} },
    onInstalled: { addListener() {} },
    openOptionsPage() {}
  },
  commands: { onCommand: { addListener() {} } }
};

let fetchCalls = [];
let fetchHandler = null;

function makeResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body)
  };
}

const context = {
  chrome: chromeStub,
  console,
  setTimeout,
  clearTimeout,
  AbortController,
  URL,
  encodeURIComponent,
  decodeURIComponent,
  JSON,
  Math,
  String,
  Number,
  Array,
  Object,
  Map,
  Set,
  Promise,
  Error,
  RegExp,
  importScripts: (file) => {
    const target = path.join(__dirname, '..', file);
    vm.runInContext(fs.readFileSync(target, 'utf8'), context, { filename: file });
  },
  fetch: async (url, init) => {
    fetchCalls.push({ url, init });
    if (!fetchHandler) throw new Error('no fetch handler');
    return fetchHandler(url, init);
  }
};
context.globalThis = context;
context.self = context;

const code = fs.readFileSync(SRC, 'utf8') + `
globalThis.__EXPORT = {
  googleRaw, googleOne, translateWithGoogle, buildChunks, splitLongText,
  customOne, translateWithCustom, resolvePath, renderTemplate, handleTranslate, cache
};`;

vm.createContext(context);
vm.runInContext(code, context, { filename: 'background.js' });

const E = context.__EXPORT;

/* ------------------------------ 断言 ------------------------------ */

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${extra ? '  → ' + extra : ''}`);
  }
}

function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected),
    `实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`);
}

/* 模拟谷歌接口：每行一个分段，换行也作为独立分段返回 */
function googleLineMock(url) {
  const q = new URL(url).searchParams.get('q');
  const lines = q.split('\n');
  const segs = [];
  lines.forEach((line, i) => {
    segs.push([`【${line}】`, line, null, null, 10]);
    if (i < lines.length - 1) segs.push(['\n', '\n', null, null, 10]);
  });
  return makeResponse([segs, null, 'en']);
}

/* ------------------------------ 用例 ------------------------------ */

async function run() {
  console.log('\n[1] 谷歌接口：单条翻译');
  fetchHandler = (url) => googleLineMock(url);
  fetchCalls = [];
  let out = await E.googleRaw('Hello', 'zh-CN', 'auto', 'https://translate.googleapis.com');
  eq('返回译文', out, '【Hello】');
  ok('请求带 sl/tl 参数', fetchCalls[0].url.includes('sl=auto') && fetchCalls[0].url.includes('tl=zh-CN'));

  console.log('\n[2] 谷歌接口：批量拼接后按换行还原');
  fetchCalls = [];
  const batch = ['Hello', 'World', 'Third line'];
  const map = await E.translateWithGoogle(batch, 'zh-CN', 'auto', 'https://x.test');
  eq('三条都翻到', [...map.values()], ['【Hello】', '【World】', '【Third line】']);
  eq('只发了一次请求', fetchCalls.length, 1);

  console.log('\n[3] 分段数不匹配时逐条兜底，绝不串行错位');
  fetchCalls = [];
  let first = true;
  fetchHandler = (url) => {
    const q = new URL(url).searchParams.get('q');
    if (first && q.includes('\n')) {
      first = false;
      // 故意只返回一整段，无法按换行拆开
      return makeResponse([[['【合并输出】', q, null, null, 10]], null, 'en']);
    }
    return googleLineMock(url);
  };
  const map2 = await E.translateWithGoogle(['a1', 'b2'], 'zh-CN', 'auto', 'https://x.test');
  eq('兜底后各自正确', [...map2.values()], ['【a1】', '【b2】']);
  eq('兜底产生了额外请求（1 次合并 + 2 次单条）', fetchCalls.length, 3);

  console.log('\n[4] 超长文本按句子切分');
  const long = ('This is a sentence. ').repeat(200);   // 4200 字符
  ok('被切成多段', E.splitLongText(long, 1500).length > 1);
  const joined = E.splitLongText(long, 1500).join('');
  eq('切分后内容无损', joined.length, long.length);

  console.log('\n[5] 自定义 API：模板变量与响应路径');
  fetchCalls = [];
  fetchHandler = async () => makeResponse({ data: { translations: [{ text: '你好，世界' }] } });
  const cfg = {
    url: 'https://api.test/translate?q={{text}}&to={{target}}',
    method: 'POST',
    key: 'sk-123',
    headers: '{"Content-Type":"application/json","Authorization":"Bearer {{key}}"}',
    body: '{"text":"{{text}}","target":"{{target}}","upper":"{{targetUpper}}"}',
    responsePath: 'data.translations.0.text'
  };
  const translated = await E.customOne('Hello, "world"', 'zh-CN', 'auto', cfg);
  eq('按路径取到译文', translated, '你好，世界');

  const call = fetchCalls[0];
  ok('URL 中的文本被编码', call.url.includes('q=Hello%2C%20%22world%22'));
  eq('请求头变量替换', call.init.headers.Authorization, 'Bearer sk-123');
  const body = JSON.parse(call.init.body);
  eq('请求体中的文本保持原样', body.text, 'Hello, "world"');
  eq('targetUpper 生效', body.upper, 'ZH-CN');

  console.log('\n[6] 自定义 API：特殊字符不会破坏 JSON');
  fetchCalls = [];
  fetchHandler = async () => makeResponse({ out: 'ok' });
  await E.customOne('line1\nline2 "quoted" \\ back', 'ja', 'auto', {
    url: 'https://api.test/t',
    method: 'POST',
    headers: '{}',
    body: '{"q":"{{text}}"}',
    responsePath: 'out'
  });
  const parsed = JSON.parse(fetchCalls[0].init.body);
  eq('换行/引号/反斜杠被正确转义', parsed.q, 'line1\nline2 "quoted" \\ back');

  console.log('\n[6b] 自定义 API：密钥中的引号不会破坏请求头');
  fetchCalls = [];
  fetchHandler = async () => makeResponse({ out: 'ok' });
  await E.customOne('x', 'zh-CN', 'auto', {
    url: 'https://api.test/t',
    method: 'POST',
    headers: '{"Authorization":"Bearer {{key}}"}',
    body: '{}',
    responsePath: 'out',
    key: 'a"b\\c'
  });
  eq('密钥按 JSON 规则转义', fetchCalls[0].init.headers.Authorization, 'Bearer a"b\\c');

  console.log('\n[7] 自定义 API：错误信息可读');
  fetchHandler = async () => makeResponse('rate limited', 429);
  let errMsg = '';
  try {
    await E.customOne('x', 'zh-CN', 'auto', {
      url: 'https://api.test/t', method: 'POST', headers: '{}', body: '{"q":"{{text}}"}', responsePath: 'out'
    });
  } catch (e) {
    errMsg = e.message;
  }
  ok('429 会重试后抛出带状态码的错误', errMsg.includes('429'), errMsg);

  console.log('\n[8] 响应路径写错时给出明确提示');
  fetchHandler = async () => makeResponse({ data: { wrong: 'x' } });
  let pathErr = '';
  try {
    await E.customOne('x', 'zh-CN', 'auto', {
      url: 'https://api.test/t', method: 'POST', headers: '{}', body: '{}', responsePath: 'data.text'
    });
  } catch (e) {
    pathErr = e.message;
  }
  ok('提示检查响应路径', pathErr.includes('响应路径'), pathErr);

  console.log('\n[9] handleTranslate：缓存命中不重复请求');
  storage.provider = 'google';
  storage.targetLang = 'zh-CN';
  fetchCalls = [];
  fetchHandler = (url) => googleLineMock(url);
  const r1 = await E.handleTranslate({ texts: ['Cache me', 'Cache me'], target: 'zh-CN' });
  eq('同批次去重后结果正确', r1.results, ['【Cache me】', '【Cache me】']);
  const before = fetchCalls.length;
  const r2 = await E.handleTranslate({ texts: ['Cache me'], target: 'zh-CN' });
  eq('第二次命中缓存', r2.results, ['【Cache me】']);
  eq('没有新增请求', fetchCalls.length, before);

  console.log('\n[10] 缓存会随接口配置失效');
  storage.provider = 'google';
  storage.targetLang = 'zh-CN';
  storage.googleBase = 'https://proxy-a.test';
  fetchCalls = [];
  fetchHandler = (url) => googleLineMock(url);
  await E.handleTranslate({ texts: ['Proxy check'], target: 'zh-CN' });
  storage.googleBase = 'https://proxy-b.test';
  await E.handleTranslate({ texts: ['Proxy check'], target: 'zh-CN' });
  eq('换了接口地址后重新请求', fetchCalls.length, 2);
  ok('第二次请求打到新地址', fetchCalls[1].url.startsWith('https://proxy-b.test'));

  console.log('\n[11] handleTranslate：全部失败时抛错，交给 UI 报错');
  fetchHandler = async () => {
    throw new Error('network down');
  };
  let thrown = '';
  try {
    await E.handleTranslate({ texts: ['fallback text'], target: 'fr' });
  } catch (e) {
    thrown = e.message;
  }
  ok('抛出可读的网络错误', thrown.includes('network down'), thrown);

  console.log('\n[12] handleTranslate：部分失败时保留原文并上报 failed');
  fetchHandler = (url) => {
    const q = new URL(url).searchParams.get('q');
    if (q.includes('BAD')) return makeResponse('boom', 500);
    return googleLineMock(url);
  };
  const r4 = await E.handleTranslate({ texts: ['GOOD one', 'BAD one'], target: 'de' });
  eq('好的照翻', r4.results[0], '【GOOD one】');
  eq('坏的保留原文', r4.results[1], 'BAD one');
  eq('failed 计数正确', r4.failed, 1);

  console.log('\n[13] 切块策略');
  const chunks = E.buildChunks(Array.from({ length: 30 }, (_, i) => `text ${i}`), 12, 1400);
  eq('30 条切成 3 块', chunks.length, 3);
  ok('每块不超过 12 条', chunks.every((c) => c.length <= 12));

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
}

run().catch((e) => {
  console.error('\n测试崩溃：', e);
  process.exit(1);
});
