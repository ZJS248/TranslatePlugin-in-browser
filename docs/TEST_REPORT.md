# 测试报告

## 环境

- Ubuntu 26.04 / Node.js 24
- Chrome for Testing 152.0.7977.54（headless，单进程测试模式）
- 本地 mock OpenAI-compatible API：`tests/mock-openai-server.js`（支持流式 SSE、OCR image_url）
- 测试站点服务器：`tests/serve-fixtures.js`

> 说明：该沙箱的 Chrome 在常规多进程模式下会触发环境级网络服务崩溃，因此浏览器测试使用 `--single-process --disable-crashpad-for-testing`。单进程模式下 `chrome.runtime` 消息和 `storage` 受到 Chromium 测试限制，所以集成测试通过 CDP 直接进入内容脚本 isolated world 调用控制器，并注入等价 Port 的流式请求实现；真实 background 的 API Client 和 SSE 解析由单元测试独立覆盖。代码在普通桌面 Chrome 中走标准消息通道，不依赖测试注入。

## 执行命令

```bash
node tests/run-unit-tests.js
node tests/run-integration-test.js
node tests/run-large-page-test.js
node tests/run-live-sites-test.js youtube 20
node tests/run-live-sites-test.js asmr 24
```

## 结果

### 1. 单元测试：通过

- hash / URL 规范化
- 设置清洗、`toPublicSettings` 不包含 apiKey
- 批量 Prompt 含 JSONL 约束
- 输出解析：JSONL、JSON 数组、markdown 代码块、混杂对象、未知 id 过滤
- 流式解析：不完整行缓存、UTF-8 中文
- 优先队列顺序
- 任务队列：首次失败后指数退避重试、并发不超过限制
- API Client 请求体：不向未启用 thinking 的模型发送参数；qwen + `enable_thinking` 正确生成
- SSE：同一行跨两个 TCP chunk，UTF-8 中文字符被截断，最终正确拼接「你好世界」
- 错误：401 显示 API 错误、abort 显示超时

### 2. 本地测试页集成：通过

测试页包含可见文本、`code/pre`、链接、按钮、图片、隐藏评论、动态评论区、React 式文本替换、邮箱/URL/数字。

验证点：

- `Visible title` -> `可见标题`；`Hello world` -> `你好，世界`
- `code` / `pre` / 邮箱 / URL / 纯数字不被翻译
- 链接 `href` 不变；按钮点击仍能插入动态评论
- 动态插入的评论自动翻译
- `display:none` 节点初次不翻译；点击显示后被自动翻译
- 原文/译文切换前后 mock API 请求数不变
- 选中文本浮层显示流式译文
- 同源 `img` canvas 捕获成功；OCR API 请求发出并返回「你好，世界」
- 重载后缓存命中，页面直接显示译文，API 请求数不增加
- 页面文本被 React 式替换后，只翻译新内容
- 停止翻译后 session 关闭

### 3. 10,000 节点大页面：通过

- 检测文本节点：10000
- 分片扫描耗时：约 3.3s（每片 `requestIdleCallback` 让出主线程，非单次阻塞 3.3s）
- 翻译前 200 节点：全部成功，无失败
- 翻译前后 `<p>` 数量均为 10000，DOM 结构未破坏

### 4. 真实 YouTube 页面：通过

URL：`https://www.youtube.com/watch?v=lMzixMzPqgI`

- 扫描结果：检测约 302 个文本节点，其中约 242 个隐藏节点（默认不翻译）
- 扫描耗时约 31ms（已渲染部分）
- 翻译可见节点子集成功，页面 DOM 中可见译文
- 原文/译文切换正常
- 翻译前后 `img` / `button` / `a` 数量不变
- 注入动态文本节点后，MutationObserver 自动翻译该节点
- 页面标题、频道名、订阅数等 YouTube 文本均进入节点级流程，未出现页面崩溃或交互破坏

### 5. ASMR 页面：环境受限，扩展未崩溃

URL：`https://www.asmr.one/work/RJ01649774`

该测试环境访问到的是站点反爬提示页：

- 页面标题：`remember, no english`
- 可扫描文本仅 1 条：`I have an idea: how about not using asmr.one?`
- 扩展在该页面完成扫描、节点翻译、原文/译文切换、动态节点 MutationObserver 测试，DOM 元素数量未变化
- 未能验证商品标题/描述/标签/按钮/价格/规格/评论区等真实内容；需要普通浏览器/登录环境人工复测

## Console / Network 观察

- mock API 统计确认：页面翻译产生流式请求，OCR 产生多模态请求
- 重载缓存测试：API 请求数在重载前后一致，证明未重复翻译
- 单进程测试环境下，Chromium 自身会输出 DBus / proxy resolver / nssdb 环境警告，与扩展无关
- 测试注入模式不经过 `chrome.runtime.connect`，因此不产生真实 extension Port；该路径的 API Client 与流式解析已由单元测试和 background OCR 调用覆盖

## 测试中发现并修复的问题

1. **隐藏节点显示后未进入队列**：`_handleHiddenCandidateVisible` 增加 `record.status = 'idle'` 后调用 `_enqueueRecord`。
2. **大页面节点指纹 O(N²)**：移除父节点子元素序号计算，10,000 节点扫描从约 57s 降至约 3.3s。
3. **端口完成时序**：`_runPortTranslation` 先 resolve 再 `disconnect`，避免正常完成被 `onDisconnect` 误判为失败。
4. **mock 流式数据最初不是 OpenAI choices 结构**：测试服务器改为 `choices[0].delta.content`，与真实 OpenAI 流一致。
5. **背景单进程 storage 不可用兜底**：background settings 增加内存兜底，不影响普通 Chrome。
