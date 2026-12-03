/**
 * tools/test_manifest.js — 扩展清单与脚本加载顺序的静态检查
 *
 * 运行：node tools/test_manifest.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? '  → ' + extra : ''}`); }
}

function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}

function orderIn(file, needles) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const positions = needles.map((needle) => text.indexOf(needle));
  return positions.every((pos) => pos >= 0) && positions.every((pos, i) => i === 0 || pos > positions[i - 1]);
}

console.log('\n[1] 清单基础字段');
ok('Manifest V3', manifest.manifest_version === 3);
ok('版本号为三段式数字且与 package.json 一致',
  /^\d+\.\d+\.\d+$/.test(manifest.version) && manifest.version === pkg.version,
  `${manifest.version} / ${pkg.version}`);
ok('声明 storage/scripting/activeTab 权限',
  ['storage', 'scripting', 'activeTab'].every((p) => manifest.permissions.includes(p)));
ok('声明 all_urls 主机权限', manifest.host_permissions.includes('<all_urls>'));

console.log('\n[2] 入口文件存在');
ok('Service Worker 文件存在', exists(manifest.background.service_worker), manifest.background.service_worker);
ok('弹窗页面存在', exists(manifest.action.default_popup), manifest.action.default_popup);
ok('设置页存在', exists(manifest.options_ui.page), manifest.options_ui.page);
ok('所有图标存在', Object.values(manifest.icons).every(exists));

console.log('\n[3] 脚本加载顺序');
const contentScripts = manifest.content_scripts[0].js;
ok('内容脚本先加载 shared.js 再加载 content.js',
  contentScripts[0] === 'shared.js' && contentScripts[1] === 'content.js',
  contentScripts.join(', '));
ok('弹窗中 shared.js 先于 popup.js',
  orderIn('popup.html', ['shared.js', 'popup.js']));
ok('设置页中 shared.js 先于 options.js',
  orderIn('options.html', ['shared.js', 'options.js']));
ok('Service Worker 通过 importScripts 复用 shared.js',
  fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8').includes("importScripts('shared.js')"));

console.log('\n[4] 共用设置模型');
const shared = fs.readFileSync(path.join(ROOT, 'shared.js'), 'utf8');
ok('shared.js 暴露 globalThis.AT', shared.includes('root.AT = AT'));
ok('shared.js 不依赖 window', !/\bwindow\./.test(shared));
ok('popup 与 options 都从 window.AT 读取设置',
  fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8').includes('const AT = window.AT;') &&
  fs.readFileSync(path.join(ROOT, 'options.js'), 'utf8').includes('const AT = window.AT;'));

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail ? 1 : 0);
