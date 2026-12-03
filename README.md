# 自动翻译 · Auto Translate

![Manifest V3](https://img.shields.io/badge/Manifest-V3-1f4fa3)
![Chrome 102+](https://img.shields.io/badge/Chrome-102%2B-1f4fa3)
![License: MIT](https://img.shields.io/badge/License-MIT-2f7d4f)

一个 Chrome / Edge 浏览器扩展（Manifest V3），一键把整个网页翻译成你的语言，支持**免费谷歌翻译**与**可自定义的第三方翻译 API**两条通道。

当前版本 `1.0.0`。本次代码与界面优化的逐项位置、原因和验证方式见 [docs/OPTIMIZATION.md](docs/OPTIMIZATION.md)，版本变更见 [CHANGELOG.md](CHANGELOG.md)。


## 核心特性

| 能力 | 说明 |
| --- | --- |
| 两种翻译来源 | 谷歌翻译（免费、无需密钥）／ 任意第三方 HTTP 接口（自填地址与密钥） |
| 原文 ⇄ 译文切换 | 随时一键还原，逐字节回到原始状态，可反复切换 |
| 目标语言自选 | 内置 24 种常用语言，也可手填任意语言代码（如 `pt-BR`、`zh-Hant`） |
| 自动识别并翻译 | 打开页面即翻译，支持全局默认 + 按站点单独开关 |
| 动态内容跟进 | 滚动加载、单页应用切路由产生的新内容会自动翻译 |
| 布局零影响 | 只改文本节点的值，不插入任何包裹元素，DOM 结构完全不变 |
| 稳定优先 | 批量合并请求、失败自动降级、并发控制、超时重试、结果缓存 |
| 配置变更即失效缓存 | 更换代理地址、请求模板、响应路径或密钥后，旧译文缓存不会继续命中 |
| 目标语言脚本识别 | 目标为中文、日文、韩文、俄文等非拉丁文字时，已经是目标语言的内容自动跳过 |
| 可行动的错误提示 | 网络不可达、超时、HTTP 错误会显示中文原因，而不是只显示 `Failed to fetch` |
| 统一设置模型 | 默认值、域名清洗与站点规则集中在 `shared.js`，Service Worker、内容脚本、弹窗、设置页共用一套逻辑 |


## 安装

1. 打开 `chrome://extensions/`（Edge 为 `edge://extensions/`）
2. 右上角打开「开发者模式」
3. 点击「加载已解压的扩展程序」，选择本目录 `auto-translate`
4. 首次安装会自动打开设置页

快捷键 `Alt + T` 可快速在译文与原文之间切换。

## 使用

点击工具栏图标打开面板：

- **翻译引擎**：在「谷歌翻译」与「自定义 API」之间切换，切换后已翻译的页面会自动用新引擎重译
- **翻译方向**：左侧显示原文语言（默认自动识别），右侧选择目标语言；选「自定义语言…」可手填语言代码
- **翻译此页 / 显示原文**：一键切换
- **自动翻译此网站**：下次打开该站点直接显示译文
- 自定义接口尚未配置时，主按钮会变成「先配置接口」，点击上方提示即可前往设置
- 底部快捷键提示会读取浏览器实际绑定的快捷键，若被修改会同步显示

设置页使用左侧分区导航与底部固定保存栏，所有修改点击「保存设置」后写入本机；`Ctrl / ⌘ + S` 也可保存。离开页面前若有未保存修改会提醒。

「自动翻译此网站」规则按当前完整 host 保存（子域名需单独设置）；「永不翻译的站点」按域名后缀生效，填 `example.com` 会同时排除其子域名。



## 自定义 API 配置

进入「高级设置 → 自定义 API」。请求由模板拼装，你只需要告诉插件三件事：往哪儿发、怎么发、译文在返回结果的哪个位置。

### 占位符

| 占位符 | 含义 |
| --- | --- |
| `{{text}}` | 当前文本。在 URL 中自动 URL 编码，在请求体/请求头中自动 JSON 转义 |
| `{{textRaw}}` | 当前文本原文，不做任何转义 |
| `{{textUrl}}` | 当前文本的 URL 编码形式（表单格式请求体用这个） |
| `{{target}}` / `{{targetUpper}}` | 目标语言代码，后者为大写（DeepL 需要 `ZH`） |
| `{{source}}` / `{{sourceUpper}}` | 源语言代码，`auto` 表示自动识别 |
| `{{key}}` | 设置里填写的密钥；在 URL 中自动 URL 编码，在请求头/请求体中自动 JSON 转义 |

### 响应路径

用点号表示层级，数字表示数组下标：

- DeepL：`translations.0.text`
- OpenAI 兼容：`choices.0.message.content`
- 自建服务：`data.translations.0.translatedText`

留空则要求接口直接返回纯文本译文。

### 配置示例

**OpenAI 兼容接口**（设置页有「快速填充模板」可直接套用）

- 地址：`https://api.openai.com/v1/chat/completions`
- 请求头：`{"Content-Type":"application/json","Authorization":"Bearer {{key}}"}`
- 请求体：

```json
{
  "model": "gpt-4o-mini",
  "temperature": 0,
  "messages": [
    { "role": "system", "content": "你是一名专业翻译。把用户提供的文本翻译成 {{target}}，只输出译文本身。" },
    { "role": "user", "content": "{{text}}" }
  ]
}
```

- 响应路径：`choices.0.message.content`

**DeepL**

- 地址：`https://api-free.deepl.com/v2/translate`
- 请求头：`{"Content-Type":"application/x-www-form-urlencoded","Authorization":"DeepL-Auth-Key {{key}}"}`
- 请求体：`text={{textUrl}}&target_lang={{targetUpper}}`
- 响应路径：`translations.0.text`

配置完点「测试连接」，成功会直接显示一句示例译文。

## 关于「不影响布局」

很多翻译插件会把每段文字包进 `<font>` 或额外的 `<span>`，导致行高、字距、flex/grid 布局错位。本扩展的做法是：

- 遍历文本节点，直接修改 `node.nodeValue`，**不新增任何元素**
- 严格保留每个文本节点原有的前导与尾随空白，行内元素（链接、加粗）之间的间距不会丢失
- 同一块级容器内的相邻文本节点合并成一句送去翻译，保证上下文完整
- 自动跳过 `script` / `style` / `code` / `pre` / 输入框 / `contenteditable` / `.notranslate` / `translate="no"` 区域
- 纯数字、纯符号、以及已经是目标语言（如中文页面翻成中文）的内容直接跳过，省请求也不折腾页面

## 隐私与安全

- 扩展不包含统计、广告或遥测代码，不收集浏览记录。
- 页面文本会发送到当前选择的翻译服务：谷歌 `translate.googleapis.com`，或你在设置中填写的自定义接口。
- API 密钥以明文保存在 `chrome.storage.local`，这是浏览器扩展的常规做法；请使用专用/限额密钥，勿在公用电脑上保存。
- 自定义 API 可以指向任意地址，请只配置你信任的服务；扩展不会校验接口内容。
- 谷歌通道使用的是非官方网页接口，限流、变动或地区不可用都可能发生；需要稳定服务时请改用自定义 API。

## 已知限制

- 只翻译主文档，不进入 `iframe` 与 Shadow DOM 内部
- 不翻译 `title` 属性、`alt` 文本与输入框占位符
- 谷歌翻译走的是网页接口 `translate.googleapis.com`，部分网络环境无法直连，此时请在设置里把「接口地址」改为自建反向代理，或改用自定义 API
- 谷歌接口有频率限制，超大页面（数千段）翻译时可能触发限流，插件会自动重试并在浮层提示进度
- API 密钥以明文保存在浏览器本地存储（`chrome.storage.local`）中，这是扩展的常规做法；请勿在公用电脑上保存密钥

## 界面与验证

界面方向：纸张底色、墨色正文、单一钴蓝强调色；保留原图标作为品牌标记，去掉原先的紫色渐变与重阴影。弹窗与设置页都使用同一套颜色、圆角与焦点样式，并支持 `prefers-reduced-motion`。

实测同一页面翻译前后：文档宽度 1280 → 1280（无横向溢出），元素数量仅多出一个翻译进度浮层（`position: fixed`，不参与布局），还原后页面高度与初始值逐像素一致（1638 → 1638）。

另外在 Chromium 159 中通过 CDP 加载未打包扩展实测：`/plain` 页面 3/3 组翻译完成，`<pre>` 与 `.notranslate` 内容未改动，页面宽度 762 → 762、高度 428 → 428，元素 11 → 12（仅多出浮层），`at:restore` 后 `body.innerHTML` 与翻译前完全一致。

界面截图不在仓库中保存；本地运行 `npm run visual` 可生成到 `screenshots/`，该目录已被 `.gitignore` 忽略。



## 目录结构

```
auto-translate/
├── manifest.json              扩展清单（MV3）
├── background.js              翻译服务层：谷歌/自定义 API、批量、重试、缓存
├── content.js                 页面侧：扫描、分组、替换、还原、增量翻译、进度浮层
├── shared.js                  设置模型：默认值、语言表、域名清洗、站点规则
├── popup.html/.css/.js        工具栏面板
├── options.html/.css/.js      设置页
├── package.json               测试依赖与 npm scripts
├── CHANGELOG.md               版本变更
├── LICENSE                    MIT 许可证
├── docs/
│   └── OPTIMIZATION.md        v1.0.0 优化位置、原因与验证记录
├── .github/workflows/test.yml  CI：安装依赖并运行 npm test
├── icons/                     图标
└── tools/                     开发用脚本（不参与扩展运行）
    ├── browser.js             跨平台查找 Chrome/Chromium
    ├── make_icons.py          生成图标
    ├── fixture.js             测试用示例文章与译文词典
    ├── test_engine.js         翻译引擎单元测试（Node + mock fetch）
    ├── test_shared.js         设置归一化与站点规则测试
    ├── test_dom.js            DOM 行为测试（jsdom）
    ├── test_manifest.js       清单与脚本加载顺序静态检查
    ├── visual.js              真实浏览器渲染 + 布局校验 + 截图
    └── e2e.js                 加载完整扩展的端到端测试
```

## 开发与测试

```bash
npm install

npm test            # 引擎 + 设置 + DOM + 清单，共 97 项断言
npm run test:unit   # 引擎 + 设置 + 清单（不需要 jsdom）
npm run test:dom    # DOM 行为（jsdom）
npm run visual      # 真实 Chrome 渲染，截图输出到本地 screenshots/（不入库）
npm run e2e         # 加载未打包扩展跑完整链路（会打开有头浏览器）
```

- `npm test` 是 CI 使用的命令，不依赖显示器。
- `npm run visual` 会优先使用 `CHROME_PATH`，其次查找 Windows/macOS/Linux 的常见 Chrome/Chromium 路径；都找不到时退回 Playwright 自带 Chromium。
- `npm run e2e` 需要支持命令行加载扩展的浏览器（Chrome for Testing 或 Chromium）；Chrome 137+ 正式版已移除该能力。
- 单独指定浏览器：`CHROME_PATH=/path/to/chrome npm run visual`（Windows PowerShell 用 `$env:CHROME_PATH`）。

测试覆盖：翻译引擎 28 项、设置模型 26 项、DOM 行为 28 项、清单与脚本顺序 15 项。

## 许可证

本项目使用 [MIT License](LICENSE)，Copyright (c) 2026 julykispnb。



