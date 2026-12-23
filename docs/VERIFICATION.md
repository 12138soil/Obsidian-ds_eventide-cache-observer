# 验证记录

日期：2026-12-23

## 结论

0.1.0 的 Obsidian 桌面插件在隔离的 **Obsidian 1.16.2** 实例里真实加载、运行网关、渲染仪表盘和设置页，并完成三条经本地 mock 上游的 SSE 请求。0.2.0 随后在用户的真实 Obsidian 1.16.2 环境中完成原地更新、设置保留、cache-safe 预算改写和真实 DeepSeek 验证，见下一节。

## 0.2.1 历史条数控制验证

- 仪表盘 **Current window** 卡片新增 `History limit` 数字输入框和 `Apply`。在真实 Obsidian 中把值从 500 改为 300 并点击 Apply：`settings.historyLimit` 与运行中网关的 `historyLimit` 都立刻变为 300，输入框刷新后显示 300，6 条记录均保留（未触发裁剪）；再改回 500 并 Apply，运行值恢复 500，记录仍为 6 条。
- 设置页的 **History limit** 改为显式 `Apply`（文本输入回车也可提交），输入到一半的非法数字不会立刻裁剪；显示 “Apply now trims the oldest records immediately.”。
- 网关集成测试新增：5 条记录 → `setHistoryLimit(2)` → 内存与 `history.json` 都只保留最新 2 条，拒绝 0 和 5001；核心测试 9 + 8 = 17 个全部通过，typecheck 通过。
- 0.2.1 更新后正常重启，读回 `manifest.version=0.2.1`、`historyLimit=500`、`cacheSafeBudget=true`、6 条历史记录；原来的设置和历史都保留。

## 0.2.0 更新与真实环境验证

- 读取到用户真实 Vault `西幻小说` 更新前有 4 条 DeepSeek 请求记录：`hit` 一直为 8,448，`miss` 依次 568 → 3202 → 3907 → 3948；后 3 条均为 `history-rewritten`，首个分歧 `context-budget`，命中率落在 68.2%–72.5%。其中两条 `completion_tokens` 正好为 2048，而当时 Eventide 的 `coWriterMaxOutputTokens` 为 2048。
- 0.2.0 只覆盖 `main.js`、`manifest.json`、`styles.css`、文档，不删除 `data.json`、`history.json` 或 SecretStorage。更新后读到 `manifest.version=0.2.0`、原有设置全部保留：`port=17321`、`upstreamBaseUrl=https://api.deepseek.com`、`historyLimit=500`、`autoStart=true`；旧 `data.json` 不存在时新字段 `cacheSafeBudget` 由默认值 false 补齐。
- 更新后加载成功，网关 `/health` 返回 `version=0.2.0`。
- 真实 DeepSeek `/v1/models` 返回 `deepseek-flash` 与 `deepseek-v4-pro`，`context_window=1048576`、`max_output_tokens=393216`。
- 0.2.0 开启了实验性 `cacheSafeBudget`。用真实 DeepSeek 发两条合成请求（动态 `Context budget` 不同，第二条是第一轮加 assistant/user 后的追加）：
  - 第一条：`prompt_tokens=1434`，`hit=0`，`miss=1434`，分类 `baseline`，`finishReason=stop`，`replacedBudgetMessages=1`。
  - 第二条：`prompt_tokens=1445`，`hit=1280`，`miss=165`，命中率约 88.6%，分类 **`append`**，`finishReason=stop`，`reasoningTokens=12`，`replacedBudgetMessages=1`。
  - 证明转发前把动态预算消息固定下来后，先前被破坏的对话后缀能够重新命中缓存（首次改写后需要一轮新的冷启动）。
- 仪表盘刷新后在真实 Obsidian 中读到 “Cache-safe budget message: on.”、6 条历史、最新一条 `Conversation appended` / `Hit 1,280 · Miss 165` / `88.6%` / `Reasoning 12 tokens` / `finish: stop`。
- 用户在自己的 Obsidian 设置中把 Eventide `coWriterMaxOutputTokens` 调到 8000。0.2.0 对未带 `finishReason` 的旧记录不回填，只对之后的记录显示 `Output limit reached` 和 reasoning tokens。
- 更新后正常重启（不带调试端口），网关 `/health` 仍然是 0.2.0；磁盘上的插件 `data.json` 保留了 `cacheSafeBudget=true`，`history.json` 保留 6 条记录。
- 当前没有内置自动更新检查/自托管更新源；通过 zip 原地覆盖代码文件完成更新。settings 保留机制和验证见 README “更新与设置保留”。

## 自动检查

| 检查 | 命令 | 结果 |
|---|---|---|
| TypeScript | `npm run typecheck` | 通过 |
| 分析核心单测 | `node tests/analyze.test.mjs` | 9 / 9 通过（0.2.0） |
| 网关集成测试 | `node tests/gateway.test.mjs` | 8 / 8 通过（0.2.1） |
| 生产构建 | esbuild → `main.js` | 0.2.1 通过（48,445 bytes，minified） |
| dsh-obsidian-plugin 离线冒烟 harness | `harness.cjs <projectDir> --bundle main.js` | **PASS**：bundle 加载、默认导出、onload/onunload、命令/视图/设置页注册均通过；唯一 warning 是无 jsdom DOM host（该 harness 不覆盖 UI 渲染，因此另做下面的真机验证） |

网关测试覆盖：loopback/Host/来源检查、Bearer 鉴权、CORS 预检、Private Network Access header、非流式原样转发、SSE 即时透传、真实 DeepSeek 字段名与 `cached_tokens` fallback、usage 解析、前缀分类（append/rewritten/tools/model）、凭证写入/清除不泄露、历史持久化重启恢复。

## 隔离的真实 Obsidian 运行

环境与隔离方式：

- 使用从官方当前安装复制的便携 Obsidian，版本从 CDP 返回的 UA 确认：`obsidian/1.16.2`、`Electron/32.2.3`。
- 独立 `--user-data-dir` 指向 `obsidian-launcher` 生成的临时配置目录；测试 Vault 是工作区内的 `e2e/vault`。
- 独立 CDP 端口（9333）只操作这个测试实例；未修改用户真实的 `西幻小说` Vault。
- 上游 mock 监听 `http://127.0.0.1:17899`，返回与 DeepSeek 同形的 SSE/usage。

实际观察：

1. 测试 Vault 首次打开后插件不在已启用列表；调用 Obsidian 自身的 manifest 扫描并启用后：
   - `loaded: true`
   - `getStatus() = { running: true, error: null, endpoint: 'http://127.0.0.1:17321/v1' }`
   - `app.plugins.failedLoads = {}`
   - 注册了 4 个命令、1 个 dashboard view、1 个设置 tab、1 个 ribbon 入口。
2. 打开 dashboard：
   - `openLeaves: 1`，view type 是 `eventide-cache-observer-dashboard`；
   - 真实右侧栏宽度约 300 px，`contentEl` 宽 288 px；页面 `scrollWidth === clientWidth`，无横向溢出；
   - 4 个统计卡、3 个请求卡、5 条分组条、`context-budget` chip 均在 DOM 中。
3. 在 Obsidian 渲染进程（`location.origin = app://obsidian.md`）里用原生 `fetch` 经网关请求：
   - `GET /v1/models` → 200，返回 `deepseek-flash`、`deepseek-v4-pro`（mock）。
   - 3 条 `POST /v1/chat/completions`，`stream:true` → 200，`content-type: text/event-stream`，三个响应都完整收到 `[DONE]`。
   - 3 条请求依次被分类为 `baseline`、`append`、`history-rewritten`；最后一个的 `firstDiff.index=1`、`current.label='context-budget'`。
   - mock usage 聚合：3 个有缓存 usage 的请求、hit 840 / miss 660 / 总命中率 56%；稳态组 1 个请求、84%；前缀改写组 1 个请求、0%；`divergenceLabels: { 'context-budget': 1 }`。
   - **这些百分比是人工 mock usage，只用于验证统计、分组和 UI，不代表真实 DeepSeek 性能。**
4. 设置页 modal 的 active tab 是 `eventide-cache-observer`，真实渲染了 Endpoint、API key、DeepSeek 凭据状态、端口、上游 URL、历史条数、自动启动、重置按钮；输入值为测试配置。
5. 生命周期：在测试实例里禁用插件后，`http://127.0.0.1:17321/health` 返回 `ECONNREFUSED`；重新启用后返回 200。证明卸载会释放端口、重新启用会重新监听。
6. 测试中发现过一次 Windows 下同一进程内持久化临时文件竞争导致的 reset 挂起；临时文件名已改为带随机 UUID，重载后 reset 成功并确认 `history.json` 写入空记录。此问题在最终 `main.js` 中已修复并复测。
7. 测试结束：设置恢复为 `https://api.deepseek.com`，测试 DeepSeek key 通过 `clearDeepSeekKey` 清除，统计清零（`history.json` 为 `{"version":1,"savedAt":"...","records":[]}`），沙箱 Obsidian 进程退出，mock 上游停止。

## 截图

- [dashboard.png](dashboard.png)：真实 Obsidian 1.16.2 右侧栏，0.2.0 更新后用真实 DeepSeek 合成请求填充的仪表盘（含 cache-safe 模式与推理 token 字段）。
- [settings.png](settings.png)：0.1.0 时的原生设置页截图；0.2.0 只新增一个 Cache-safe budget toggle。

截图由 CDP `Page.captureScreenshot` 从测试实例捕获；同时用 DOM 文本、元素数量、布局尺寸和 `scrollWidth` 做了可访问性无关的布局断言。

## 0.1.0 尚未覆盖但 0.2.0 已补测

- 0.1.0 的隔离测试使用 mock 上游；0.2.0 已在真实 Vault 中用真实 DeepSeek 完成两条合成请求，并曾通过实际 Eventide provider 代码路径经网关返回 `OK`（流式，usage 可读）。
- 没有在真实 Eventide Quill 的 UI 里点选 provider；但 Eventide 的 OpenAI-compatible provider 使用同一 `window.fetch` + `/chat/completions` SSE 路径，而这条路径已在 Obsidian 渲染进程里验证。
- 未在 Obsidian Mobile 测试（manifest 明确 `isDesktopOnly: true`）。
- 未做 ESLint；本次完成的是 typecheck、核心单测、离线冒烟 harness 与隔离真实 App 运行。
- dsh-obsidian-plugin `0.9.2` 未安装到当前 DSH profile：它与运行中的 DSH `0.3.0-rc.4` 的 `@deepseek-ai/dsh-tools` 版本要求不兼容。未擅自授予 exact-version exemption；本次使用它下载下来的模板、规范和 harness。
