/**
 * tools/test_shared.js — 校验 shared.js 的设置归一化与站点规则
 *
 * 运行：node tools/test_shared.js
 */

'use strict';

const path = require('path');

require(path.join(__dirname, '..', 'shared.js'));
const AT = globalThis.AT;

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? '  → ' + extra : ''}`); }
}

function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected),
    `实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`);
}

async function run() {
  console.log('\n[1] 默认值与非法输入');
  const base = AT.normalize({});
  eq('空存储补齐默认值', [base.provider, base.targetLang, base.sourceLang], ['google', 'zh-CN', 'auto']);
  eq('非法 provider 回落到谷歌', AT.normalize({ provider: 'unknown' }).provider, 'google');
  eq('空目标语言回落到默认', AT.normalize({ targetLang: '   ' }).targetLang, 'zh-CN');
  eq('googleBase 去掉尾斜杠', AT.normalize({ googleBase: 'https://x.test///' }).googleBase, 'https://x.test');

  console.log('\n[2] 站点规则归一化');
  const rules = AT.normalize({
    siteRules: {
      'Example.COM ': true,
      'bad.example': 'yes',
      '*.news.test': false
    }
  });
  eq('域名转小写、保留布尔值', rules.siteRules, {
    'example.com': true,
    'news.test': false
  });

  console.log('\n[3] 永不翻译列表');
  eq('协议、路径、通配符与重复项被整理', AT.normalize({
    excludedSites: ['https://Mail.Google.com/inbox', 'mail.google.com', '*.bank.test', '']
  }).excludedSites, ['mail.google.com', 'bank.test']);

  console.log('\n[4] host 匹配');
  ok('完全相同', AT.hostMatches('example.com', 'example.com'));
  ok('子域命中', AT.hostMatches('news.example.com', 'example.com'));
  ok('相似域名不误伤', !AT.hostMatches('badexample.com', 'example.com'));
  ok('拒绝空域名', !AT.hostMatches('example.com', ''));

  console.log('\n[5] 自动翻译决策');
  const on = AT.normalize({ autoTranslate: true });
  const off = AT.normalize({ autoTranslate: false });
  ok('全局开启时默认翻译', AT.autoEnabledFor('a.test', on));
  ok('全局关闭时默认不翻译', !AT.autoEnabledFor('a.test', off));
  ok('站点 true 覆盖全局关闭', AT.autoEnabledFor('a.test', {
    ...off, siteRules: { 'a.test': true }
  }));
  ok('站点 false 覆盖全局开启', !AT.autoEnabledFor('a.test', {
    ...on, siteRules: { 'a.test': false }
  }));
  ok('永不翻译优先于站点规则', !AT.autoEnabledFor('a.test', {
    ...on, siteRules: { 'a.test': true }, excludedSites: ['a.test']
  }));
  ok('站点规则按精确 host 匹配，未命中的子域跟随全局', AT.autoEnabledFor('news.a.test', {
    ...on, siteRules: { 'a.test': false }
  }));

  console.log('\n[6] 自定义接口设置');
  const custom = AT.normalize({
    custom: { url: 'https://api.test', method: 'get', headers: '{}', body: '', responsePath: 'x' }
  }).custom;
  eq('GET 转大写', custom.method, 'GET');
  eq('缺失字段保留空字符串', [custom.key, custom.body], ['', '']);
  eq('模板默认值存在', typeof AT.DEFAULTS.custom.headers, 'string');

  console.log('\n[7] 语言与受限地址');
  eq('语言名映射', AT.langName('ja'), '日本語');
  eq('未知语言返回原代码', AT.langName('xx-YY'), 'xx-YY');
  ok('chrome:// 被识别为受限地址', AT.RESTRICTED_URL.test('chrome://extensions'));
  ok('普通 https 不被限制', !AT.RESTRICTED_URL.test('https://example.com'));

  console.log('\n[8] AT.read 读取并整理存储');
  global.chrome = {
    storage: {
      local: {
        get: async () => ({ provider: 'custom', targetLang: 'en', excludedSites: ['https://x.test/a'] })
      }
    }
  };
  const read = await AT.read();
  eq('读取 provider', read.provider, 'custom');
  eq('读取并整理 excludedSites', read.excludedSites, ['x.test']);
  eq('缺失 custom 字段补齐', read.custom.method, 'POST');

  console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
}

run().catch((err) => {
  console.error('\n测试崩溃：', err);
  process.exit(1);
});
