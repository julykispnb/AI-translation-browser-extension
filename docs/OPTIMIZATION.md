# 自动翻译 v1.0.0 优化记录

> 设计读：这是浏览器扩展的工具型界面，不是营销页。界面语言采用“纸张底色 + 墨色正文 + 单一钴蓝强调色”的编辑手记方向，复用原生 CSS 与系统字体，保留原图标作为品牌标记。
>
> 本文中的文件路径均相对于仓库根目录。

## 1. 交付范围与不变项

- 交付目录仍为 `auto-translate/`，未改变扩展的安装方式：`chrome://extensions/` → 开发者模式 → 加载已解压的扩展程序。
- 使用入口不变：工具栏弹窗、`Alt + T` 快捷键、设置页。
- Manifest 仍是 MV3，权限仍是 `storage`、`scripting`、`activeTab` 与 `<all_urls>`。
- 版本号统一为 `1.0.0`（首个公开版本），Manifest 与 `package.json` 保持一致。
- 原有翻译能力保留：谷歌翻译、自定义 API、原文/译文切换、目标语言、站点自动翻译、动态内容增量翻译、页面内进度浮层。

## 2. 自动翻译实现方式（优化前梳理）

1. **内容脚本 `content.js`**：遍历页面文本节点，按 `SKIP_TAGS`、`contenteditable`、`.notranslate`、`translate="no"`、纯数字/纯符号等规则过滤；把同一块级容器内相邻文本节点合并为一组，通过 `chrome.runtime.sendMessage({ type: 'at:translate' })` 发送到后台。
2. **后台 `background.js`**：统一接收 `{ texts, target, source, provider }`。谷歌通道把多条文本用换行拼成一次请求，返回后按换行拆开；段数不一致时退回逐条翻译。自定义通道按模板渲染 URL、请求头、请求体，并用 `responsePath` 从 JSON 中取译文。两者都有并发池、超时、重试和内存 LRU 缓存。
3. **写回与还原**：内容脚本只修改 `Text.nodeValue`，保留节点前后空白；原文与译文存在内存 `Map` 中，还原时逐字节写回。`MutationObserver` 监听动态内容，700ms 防抖后增量翻译。
4. **自动翻译**：`boot()` 读取设置，按“永不翻译列表 → 站点规则 → 全局开关”的优先级决定是否翻译；首屏为空时最多重试 4 次。
5. **UI 结构**：`popup.html/.css/.js` 是 340px 弹窗；`options.html/.css/.js` 是单列卡片设置页；`content.js` 内含一个 Shadow DOM 进度浮层。

## 3. 代码优化

### 3.1 设置模型集中到 `shared.js`

- **位置**：`shared.js`（新增/重写，主要 API 在 `normalize`、`normalizeHost`、`normalizeExcluded`、`normalizeSiteRules`、`autoEnabledFor`、`read`）；`background.js:14-31`；`content.js:18`；`popup.js:6`；`options.js:6`；`manifest.json:36`；`popup.js:61-64`。
- **改动**：把默认值、语言表、域名清洗、`hostMatches`、永不翻译判断、站点自动翻译判断集中到 `shared.js`。Service Worker 用 `importScripts('shared.js')` 复用；内容脚本由 manifest 先加载 `shared.js`；弹窗补注入时也改为先 `shared.js` 再 `content.js`；弹窗与设置页继续通过 `window.AT` 使用。
- **原因**：优化前 `DEFAULTS` 在 `shared.js` 和 `background.js` 各有一份，内容脚本又维护第三份设置字段；站点规则和“永不翻译”的域名判断在弹窗、设置页、内容脚本中重复。任一处新增字段都容易漏改，且 `background.js` 的默认值可能与设置页不一致。
- **验证**：`tools/test_shared.js` 覆盖默认值、非法输入、域名清洗、站点规则、自动翻译优先级；`tools/test_manifest.js` 校验入口文件和 `shared.js` 加载顺序；`tools/test_engine.js` 在 VM 中通过 `importScripts` 真实加载 `shared.js`；`tools/test_dom.js` 真实执行“`shared.js` + `content.js`”。

### 3.2 缓存绑定接口配置

- **位置**：`background.js:111-118`（`providerFingerprint`）、`background.js:408-432`（`handleTranslate` 的缓存键）。
- **改动**：缓存键从 `provider|source|target|text` 改为 `provider|source|target|配置指纹|text`。谷歌通道的指纹包含 `googleBase`；自定义通道包含 `url`、`method`、`responsePath`、`headers`、`body`、`key`。
- **原因**：优化前用户换了代理地址、接口模板或密钥后，只要 Service Worker 没重启，旧译文仍会命中缓存，表现为“设置改了但页面没变化”。
- **验证**：`tools/test_engine.js` 第 `[10]` 组：同一文本在 `googleBase` 从 `proxy-a` 改成 `proxy-b` 后必须再次请求，并断言第二次请求打到新地址。

### 3.3 网络错误与超时处理

- **位置**：`background.js:53-90`（`fetchWithRetry`、`describeFetchError`）。
- **改动**：每次尝试用 `finally` 清理超时计时器；把 `AbortError`、`TypeError`、`Failed to fetch` 等底层异常映射为中文可行动提示；保留业务错误原文。
- **原因**：原实现只在成功返回时清理计时器，重试/异常路径容易留下悬挂计时器；页面端只能看到 `Failed to fetch`，用户不知道是网络、代理还是接口地址问题。
- **验证**：`tools/test_engine.js` 的 `[7]`（429 重试后报错）与 `[11]`（全部失败时保留原始网络错误文本）。

### 3.4 自定义 API 密钥转义

- **位置**：`background.js:279-293`（`renderTemplate` 的 `key` 分支）。
- **改动**：`{{key}}` 在 URL 中使用 URL 编码，在请求头/请求体中使用 JSON 转义。
- **原因**：原实现直接拼接密钥，密钥中出现 `"`、`\` 时会破坏请求头 JSON，接口收到错误请求。
- **验证**：`tools/test_engine.js` 的 `[6b]`：密钥 `a"b\c` 经过请求头模板后仍能解析出 `Bearer a"b\c`。

### 3.5 安装时只补缺失默认值

- **位置**：`background.js:498-514`。
- **改动**：首次安装/更新时只为缺失的键写入默认值，不再用整个 `DEFAULTS` 覆盖已保存配置。
- **原因**：原逻辑在 `stored.provider` 缺失时会整体写入默认值，可能把用户已保存的自定义接口配置覆盖掉。
- **验证**：代码审查；`tools/test_manifest.js` 确认入口和设置模型未破坏。

### 3.6 目标语言脚本识别

- **位置**：`content.js:120-150`（`TARGET_SCRIPTS`、`looksLikeTarget`）。
- **改动**：除中文外，增加日文假名、韩文、俄文/乌克兰文西里尔字母、阿拉伯文/波斯文、希伯来文、泰文、天城文的占比判断。已经是目标语言的内容直接跳过。
- **原因**：原实现只处理中文，日文页面翻成日文、俄文页面翻成俄文时会重复请求，浪费配额并可能破坏原文。
- **验证**：`tools/test_dom.js` 的 `[10]`：目标语言设为 `ja` 时，`こんにちは世界` 保持不变，英文标题照常翻译。

### 3.7 内容脚本请求超时与错误状态

- **位置**：`content.js:205-240`（`withTimeout`、`requestTexts`）；`content.js:659-668`（`status()` 增加 `error`）。
- **改动**：`chrome.runtime.sendMessage` 增加 30 秒超时；超时、扩展上下文失效、后台无响应分别给出可读错误；状态回执增加 `error` 字段，弹窗可显示失败原因。
- **原因**：Service Worker 被回收或接口卡住时，页面可能一直停在“翻译中”；弹窗也只能显示“翻译失败”，没有原因。
- **验证**：`tools/test_dom.js` 正常路径；浏览器 harness 的弹窗 `?state=error` 预览显示长错误文本且无横向溢出。

### 3.8 增量翻译队列不再丢节点

- **位置**：`content.js:65`（`pendingRoots`）、`content.js:405-455`（`scheduleFlush`、`onMutations`）。
- **改动**：把每次 MutationObserver 产生的根节点放入 Set，按 80 个一批处理，剩余批次继续排队；不再直接 `roots.slice(0, 120)` 丢弃。
- **原因**：大页面一次突变超过 120 个根节点时，超出部分优化前不会补翻，直到下一次突变才可能被处理。
- **验证**：`tools/test_dom.js` 的 `[7]` 动态内容增量翻译；浏览器 harness 的文章页 23 组全部完成。

### 3.9 设置变化即时生效

- **位置**：`content.js:723-755`。
- **改动**：存储变化统一走 `AT.normalize`；目标语言、引擎、原文语言、谷歌地址、自定义配置变化时重译；当前站点被加入“永不翻译”时立即还原。
- **原因**：原实现忽略 `custom` 变化，且用户把当前站点加入永不翻译后，已显示的译文不会退出。
- **验证**：`tools/test_dom.js` 的 `[11]`：模拟 `excludedSites` 变化后标题立即还原、状态退出译文态。

### 3.10 自动翻译启动重试更克制

- **位置**：`content.js:335-363`（`translatePage({ quiet })`）、`content.js:758-780`（`boot`）。
- **改动**：自动启动时静默处理“暂时没有内容”；遇到网络/接口错误直接停止重试；手动触发时仍显示浮层反馈。站点判断改用 `AT.autoEnabledFor`。
- **原因**：原实现把异常也当作“没有内容”重试 4 次，每次弹错误浮层；使用户看到重复报错。
- **验证**：`tools/test_shared.js` 的自动翻译决策；浏览器 harness 手动触发路径；`tools/test_dom.js` 全流程。

### 3.11 弹窗行为

- **位置**：`popup.js:49-72`（补注入顺序）、`popup.js:98-160`（状态与未配置分支）、`popup.js:224-250`（读取真实快捷键）、`popup.js:355-390`（递归轮询）。
- **改动**：
  - 补注入改为 `['shared.js', 'content.js']`，与 manifest 一致。
  - 未配置自定义接口时禁用主按钮并显示“先配置接口”，已翻译页面仍保留“显示原文”。
  - 快捷键提示读取 `chrome.commands.getAll()`，显示实际绑定。
  - 轮询改为递归 `setTimeout`，避免请求重叠，弹窗关闭即停。
  - 增加 `transientError`，通信失败提示不会被下一轮轮询立即覆盖。
- **原因**：补注入顺序错会导致内容脚本拿不到 `AT`；未配置时允许点击只会得到失败；固定 `Alt+T` 文案与实际快捷键可能不一致；`setInterval` 在慢响应时会堆叠请求。
- **验证**：`tools/test_manifest.js`；浏览器 harness 的 `?state=unconfigured` 与 `?state=error`；弹窗 360px 无横向溢出。

### 3.12 设置页行为

- **位置**：`options.js:39-52`（原文语言不再提供“自定义”选项）、`options.js:111-121`（选中卡片同步）、`options.js:123-166`（规则 chip 与可访问名称）、`options.js:319`（`AT.normalizeExcluded`）、`options.js:349-366`（恢复默认）、`options.js:375-380`（未保存提醒）、`options.js:382-426`（分区导航）。
- **改动**：
  - 原文语言只保留 `auto` 和标准语言代码，避免把 `__custom__` 传给接口；目标语言仍支持自定义代码。
  - 规则删除按钮使用具名变量，补 `aria-label`；规则 chip 增加“自动/跳过”状态。
  - 永不翻译列表保存时复用 `AT.normalizeExcluded`，支持粘贴完整网址。
  - 恢复默认先 `storage.clear()` 再写默认值，避免残留键。
  - 保存按钮增加“保存中…”状态；离开页面前提示未保存修改。
  - 侧栏导航按滚动位置高亮，滚到底时高亮最后一个分区。
- **原因**：原文语言选择“自定义…”会产生接口不认识的代码；规则 chip 只有 `×`，读屏用户不知道删的是哪个站点；重置不清理旧键可能留下隐形配置；长页面需要可用的分区导航。
- **验证**：浏览器 harness 的 `sourceOptions` 列表无 `__custom__`；规则删除返回 `aria-label` 和更新后的列表；分区导航在“语言”和页面底部高亮正确；`tools/test_shared.js` 校验域名清洗。

## 4. UI 优化

### 4.1 视觉方向

- **位置**：`popup.css:1-28`、`options.css:1-44`。
- **改动**：建立统一 token：纸张 `#f6f3ec`、表面 `#fffdf8`、墨色 `#191a18`、单一钴蓝 `#1f4fa3`、暖灰分隔线；去掉原来的蓝紫渐变按钮和重阴影。设置页标题使用宋体类字体，正文使用系统中文无衬线；弹窗保持紧凑工具感。
- **原因**：原界面是典型的“白卡片 + 紫色渐变按钮 + 圆角胶囊”模板感，且设置页与弹窗的圆角、颜色、阴影不完全统一。
- **验证**：浏览器渲染检查；颜色对比度脚本检查。截图只在本地生成，不纳入仓库。

### 4.2 弹窗

- **位置**：`popup.html:20-84`、`popup.css:139-489`。
- **改动**：
  - 翻译引擎改为两张带说明和选中圆点的选择卡，保留 `aria-pressed`。
  - 语言区域改为“原文语言 → 目标语言”的对照行，方向更直观。
  - 主按钮改为实心钴蓝；译文态改为描边“显示原文”。
  - 增加进度条、`role="status"` 实时状态、禁用态与未配置引导。
  - 设置入口从纯图标改为有文字的“设置”；页脚快捷键使用 `kbd`。
- **原因**：原弹窗功能正确但信息层级平，主次按钮和状态不够醒目；纯图标设置入口可发现性低。
- **验证**：浏览器 harness 360px 宽；未配置/错误/已翻译三种状态预览；无横向溢出。

### 4.3 设置页

- **位置**：`options.html:20-200`、`options.css:62-670`。
- **改动**：
  - 增加左侧分区导航与右侧设置内容的两列布局；窄屏折叠为顶部横向导航。
  - 每个设置分区用分隔线组织，去掉层层嵌套的白卡片；自定义 API 仍保留一个独立配置面板。
  - 引擎选择改为整卡可点、选中态左侧强调条；表单标签在输入框上方，提示在下方。
  - 保存栏改为与内容同宽的固定底栏，并给页面预留底部空间；窄屏自动换行。
  - 站点规则 chip 使用等宽字体显示 host，带“自动/跳过”状态和可访问的删除按钮。
- **原因**：原设置页所有内容都是同权重卡片，长页面难定位；保存栏 `position: sticky` 在长页面上会盖住表单；移动端两列表单直接堆叠但没有导航。
- **验证**：1280px 全页渲染检查；390px iframe 检查 `overflowX=false`、hero 纵向排列、保存栏高度 57px；分区导航滚动高亮。

### 4.4 页面内进度浮层

- **位置**：`content.js:492-652`。
- **改动**：改为纸色卡片、左侧状态色条、等宽计数、2px 进度条；增加 `role="status"`、`aria-live="polite"`、`aria-atomic="true"`；`prefers-reduced-motion` 下关闭脉冲和过渡。
- **原因**：原浮层是蓝紫渐变进度条，与页面和扩展其它界面风格不一致；进度变化对读屏用户不可见。
- **验证**：浏览器 harness 检查浮层宽 253px、位于右下、状态文案“翻译完成”。

### 4.5 可访问性与对比度

- **位置**：`popup.html`/`options.html` 的 `role`、`aria-*`；`popup.css`/`options.css` 的 `:focus-visible` 与 `@media (prefers-reduced-motion)`。
- **改动**：所有图标按钮有可访问名称；provider 按钮有 `aria-pressed`；状态区域有 `aria-live`；开关有 `aria-label`；表单标签使用 `for`；焦点环统一为钴蓝 2px；减少动态效果。
- **对比度实测**：正文/次要文字 ≥ 4.5:1；占位符 4.97:1；白字对钴蓝 7.76:1；钴蓝对纸色 7.00:1；错误色对纸色 6.64:1。
- **验证**：浏览器计算样式脚本逐项计算对比度；键盘 Tab 顺序检查；390px 与 1280px 渲染检查。

## 5. 验证记录

### 5.1 自动化测试

| 命令 | 结果 |
| --- | --- |
| `node tools/test_engine.js` | 28 通过 / 0 失败 |
| `node tools/test_shared.js` | 26 通过 / 0 失败 |
| `npm run test:dom` | 28 通过 / 0 失败 |
| `node tools/test_manifest.js` | 15 通过 / 0 失败 |
| `node --check`（所有 JS） | 全部通过 |

### 5.2 真实浏览器（会话内 Chrome）验证

- **弹窗**：360px 宽；正常态高度 453px、未配置态 496px；无横向溢出；provider 选中态、禁用态、快捷键、未配置提示均正确。
- **设置页**：1280px 宽、文档高 2228px；无横向溢出；切换引擎时选中卡片与配置面板同步；测试连接返回“连接成功”；删除规则后列表立即更新；分区导航在“语言”和页面底部正确高亮。
- **设置页 390px**：hero 纵向排列、导航横向、表单单列、固定保存栏高 57px、`overflowX=false`。
- **文章页翻译**：翻译 23/23 组；翻译前高度 1638、宽度 1280、元素 40；翻译后高度 1624、宽度 1280、元素 41（仅多出浮层）；无横向溢出；标题变为中文；还原后高度 1638、元素 40、文本长度恢复。
- **真实扩展加载（Chromium 159）**：通过 CDP `Extensions.loadUnpacked` 加载桌面目录的未打包扩展（扩展 ID `aekpklhokkgdhpekpjnaljdpdlkeccnm`），Service Worker 正常启动；`at:ping` 返回正常；在真实页面 `/plain` 上由扩展完成 3/3 组翻译，标题与两段正文变为中文，`<pre>` 与 `.notranslate` 内容保持不变；页面宽度 762 → 762、高度 428 → 428、元素 11 → 12（仅多出浮层）、无横向溢出；`at:restore` 后 `body.innerHTML` 与翻译前完全一致。
- **真实弹窗/设置页**：在扩展实际页面中无 `pageerror` 或 console error；弹窗宽 360px、无横向溢出；设置页 `scrollWidth 747 <= innerWidth 762`、无横向溢出，`sourceLang` 无“自定义”选项、`targetLang` 保留“自定义”选项，保存栏为 fixed。
- **截图**：仅本地运行 `npm run visual` 生成，`screenshots/` 已被 `.gitignore` 忽略，不纳入仓库。

### 5.3 未执行项

- `tools/visual.js` 与 `tools/e2e.js` 需要 Playwright 启动浏览器。本会话的沙箱禁止 Playwright 的 `spawn` 管道（`spawn EPERM`），因此这两个脚本未在本机直接跑通；已用会话内 Chromium + CDP 完成真实扩展加载、翻译、还原、弹窗/设置页渲染检查，并用本地预热服务完成固定截图与三档状态检查。脚本本身已同步更新（共享脚本加载顺序、360px 弹窗视口、固定保存栏全页截图、未配置弹窗截图）。
- 未在带界面的扩展管理页手动点击“加载已解压的扩展程序”；但已通过 CDP 的 `Extensions.loadUnpacked` 加载同一目录并确认 Service Worker、内容脚本、弹窗与设置页均可运行。

## 6. 文件与回滚

**修改**：`manifest.json`、`shared.js`、`background.js`、`content.js`、`popup.html`、`popup.css`、`popup.js`、`options.html`、`options.css`、`options.js`、`README.md`、`tools/test_engine.js`、`tools/test_dom.js`、`tools/visual.js`、`tools/e2e.js`。  
**新增**：`tools/test_shared.js`、`tools/test_manifest.js`、`tools/browser.js`、`docs/OPTIMIZATION.md`、`package.json`、`CHANGELOG.md`、`LICENSE`、`.gitignore`、`.editorconfig`、`.gitattributes`、`.github/workflows/test.yml`。  
**删除**：`screenshots/` 效果截图目录；截图可由 `npm run visual` 在本地重新生成，且已被 `.gitignore` 忽略。

回滚时用优化前目录覆盖以上文件即可；`shared.js` 是新增依赖，回滚旧版时必须同时回滚 `manifest.json` 的内容脚本顺序、`background.js` 的 `importScripts` 和弹窗补注入顺序，否则内容脚本会因缺少 `AT` 停止初始化。
