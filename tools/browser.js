/**
 * tools/browser.js — 找到可用的 Chrome/Chromium，供 visual.js / e2e.js 启动浏览器。
 *
 * 优先使用环境变量 CHROME_PATH，其次查找三大平台的常见安装位置。
 * 找不到时返回 null，调用方可以退回 Playwright 自带的 Chromium。
 */

'use strict';

const fs = require('fs');
const path = require('path');

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : null,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium'
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch (e) {
      // 忽略无权限/无效路径，继续找下一个
    }
  }
  return null;
}

/** 只在找到浏览器时传 executablePath，否则交给 Playwright 自带 Chromium。 */
function launchOptions(extra = {}) {
  const executablePath = findChrome();
  return executablePath ? { ...extra, executablePath } : { ...extra };
}

module.exports = { findChrome, launchOptions };
