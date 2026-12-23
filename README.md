# Eventide Cache Observer

一个 **Obsidian 桌面插件**：在 Obsidian 内运行本机 `OpenAI-compatible` 观测网关，让 Eventide Quill 的 DeepSeek 请求经过它，采集 Context Cache 命中，并定位每轮第一个发生变化的前缀消息。

它只观测和转发，**不修改 prompt、不重排消息、不代替 Eventide 修复缓存问题**。DSH 不是运行时依赖。

![Eventide Cache Observer 仪表盘](docs/dashboard.png)

## 功能

- 在 `127.0.0.1` 上提供 `POST /v1/chat/completions`，原样转发 JSON 请求体，SSE 即时透传；真正的 DeepSeek API key 留在 Obsidian 的 SecretStorage。
- 转发 `GET /v1/models`，方便在 Eventide 中选择当前账号可用的模型。
- 读取 DeepSeek 响应的 `usage.prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`（以及 `prompt_tokens_details.cached_tokens` fallback）。
- 记录 `finish_reason` 与 `completion_tokens_details.reasoning_tokens`；命中 `finish_reason=length` 时仪表盘会显示 “Output limit reached”，区分模型输出上限截断与网络中断。
- 对相邻请求逐条比较消息，报告 `append`、`history-rewritten`、`shortened`、`model-changed`、`tools-changed`。
- 历史被改写时，标出第一个不匹配的消息序号和标签，例如 `context-budget`、`vault-context`、`tool-result`。
- 把**稳态追加**、**首次/冷启动**、**前缀被改写**、**模型/工具变化**分组统计，避免冷启动稀释或掩盖真实的稳态命中。
- 原生 Obsidian 右侧栏仪表盘（Ribbon 的 gauge 图标，或命令 “Open cache dashboard”），以及原生设置页。
- **可选的实验性 Cache-safe budget message 模式**：仅当 Eventide 每轮在历史前插入动态的 `Context budget:` 系统消息时，网关转发前把这一条换成固定说明，消除这个已知的每轮变化点。它不修改 Eventide 本地会话记录，但会改变模型实际看到的这一条提示；设置页可随时关闭，关闭后恢复纯观测。
- 默认只保留最近 500 条请求的元数据；不保存 prompt、响应正文或 API key。

## 安装

需要 **Obsidian Desktop**（本插件声明 `isDesktopOnly: true`，依赖 Node 的 loopback HTTP 服务；移动端不可用）和 Obsidian **1.11.4+**（`SecretStorage` API 的最低版本）。在 **1.16.2** 上实测通过。

### 从 zip 安装

1. 解压 `eventide-cache-observer-0.2.0.zip`。
2. 把包含 `main.js`、`manifest.json`、`styles.css` 的 `eventide-cache-observer` 文件夹放到：

   ```text
   <你的 Vault>/.obsidian/plugins/eventide-cache-observer/
   ```

3. 重启 Obsidian 或重新打开该 Vault，在 **Settings → Community plugins** 中启用 **Eventide Cache Observer**。
4. 如果 Vault 开启了 Restricted mode，需要由你自行决定是否信任并启用第三方插件。

### 开发模式

直接在本目录执行 `npm run build` 生成 `main.js`，或把本目录作为本地插件目录复制/链接到 Vault 的插件目录。

## 配置

### 1. 保存 DeepSeek API key

打开 **Settings → Community plugins → Eventide Cache Observer**，在 **DeepSeek API key** 粘贴你的真实 key 并点 **Save key**。

key 通过 Obsidian `SecretStorage` 保存（不写入 `data.json`）。网关在上游请求时才读取它，修改后立即生效，无需重启插件。若 Obsidian 的 SecretStorage 不可用，则回退到启动环境中的 `DEEPSEEK_API_KEY`；在设置页的 **Upstream credential** 状态可以看到当前来源。

### 2. 连接 Eventide Quill

在设置页复制 **Endpoint** 和 **API key**（这是本机网关 token，**不是** DeepSeek key），然后在 Eventide Quill 中新建或修改一个 **OpenAI-compatible** provider：

- **Endpoint**：`http://127.0.0.1:17321/v1`（如果你改了端口，以设置页显示的为准）
- **API key**：设置页的 **Gateway API key**
- **Chat model**：填一个由 DeepSeek 账号实际支持的模型 ID。可在设置页用 `GET /v1/models` 查询；当前实测账号返回 `deepseek-flash`、`deepseek-v4-pro`。不要继续用已经下线的旧模型名。
- 将它设为默认 chat provider。

**Embedding 仍使用 Eventide 原来的 provider**，不要把 embeddings 指向本网关。网关只代理 chat 和 models，不实现 `/v1/embeddings`。

在 Eventide 里不要填真实 DeepSeek API key，只填本机网关 token。

### 输出上限与推理 token

DeepSeek 的思考模式会把推理 token 计入 `max_tokens`。如果 Eventide Quill 的 **Co-writer max output tokens** 太低（默认 2048），可能出现思维链和回答在同一条回复里被截断、`completion_tokens` 正好等于上限的情况——这不是网关断流。请把 Eventide 的 **Co-writer max output tokens** 调到足以容纳推理和回答的值（例如 8000），必要时同时提高 provider 的 **Max output tokens**。0.2.0 的仪表盘会在截断请求上显示 `finish_reason=length` 与 `Reasoning … tokens`。

### Cache-safe 预算消息（实验）

在设置页打开 **Cache-safe budget message (experimental)** 后，网关仅转发时把系统消息中匹配 `Context budget:` 的文本替换为常量指引，然后重启网关。它主要针对 Eventide 每轮重新计算的数值预算消息；如果仪表盘仍显示其他标签（如 `vault-context`）是首个变化点，说明还有别的动态上下文字段需要处理，可关闭此模式恢复原样。

## 更新与设置保留

- **会保留**：设置保存在插件目录的 `data.json`；DeepSeek key 和 gateway token 保存在 Obsidian `SecretStorage`；请求元数据在 `history.json`。插件升级时只替换 `main.js`、`manifest.json`、`styles.css`，不会删除这三个数据位置。0.2.0 加载 0.1.0 的 `data.json` 时会自动补齐新字段的真实默认值。
- **手动更新方法**：只覆盖 `main.js`、`manifest.json`、`styles.css`（以及文档），**不要删除** 插件的 `data.json`、`history.json`。
- 如果你手动删除整个 `eventide-cache-observer` 插件文件夹再重装，`data.json` 和 `history.json` 会丢失（`SecretStorage` 里的 key/token 仍按 secret id 保留）；这不是更新流程，而是重新安装。
- 目前**没有内置的自动更新检查或自托管更新源**；它是本地插件，不通过 Obsidian 社区插件商店分发。更新包通过 zip 提供。若以后提交到社区插件商店，可由 Obsidian 的插件更新器替换代码文件，`data.json` 同样保留。

### 3. 打开仪表盘

点击左侧 Ribbon 的 gauge 图标，或按 `Ctrl/Cmd+P` 搜索 **Eventide Cache Observer: Open cache dashboard**。

仪表盘包括：

- 当前网关和 DeepSeek 凭证状态、Endpoint、复制按钮；
- 总命中率、缓存命中/未命中 tokens、请求数；
- 按前缀状态分组和每组命中率；
- 历史被改写时，第一个变化消息的标签分布；
- 最近 50 条请求：模型、状态、hit/miss、命中率、前缀关系、首个变化、耗时。

仪表盘每 3 秒自动刷新；也可手动点 Refresh。**Current window** 卡片里有 **History limit** 输入框和 Apply 按钮，可在仪表盘内直接调整保留条数（10–5000）；Apply 后立即裁剪最旧记录并写回，不需要重启。**Reset statistics** 只清空请求元数据，不影响设置和 key。

## 统计口径

- `hitRate = cacheHitTokens / (cacheHitTokens + cacheMissTokens)`，按 token 加权，不是按请求数。
- 只有响应里带缓存 usage 的请求，才进入命中率的分子/分母。
- `Steady append`（请求是上一请求的严格追加或完全相同）才是判断 Eventide 前缀优化是否生效的组。
- `First request / cold start`：新会话/首次出现；首次 miss 是正常的。
- `Prefix rewritten`：历史被改写或缩短；`divergenceLabels` 累计改写时第一个不匹配的当前消息标签。实际定位中，`context-budget` 通常说明每轮重算的预算消息正在破坏前缀。
- `Model / tools changed`：模型或工具定义改变，缓存整体或从工具定义处失效。

DeepSeek 的磁盘 Context Cache 是自动的且 best-effort，不保证 100% 命中。首轮、换模型、工具定义改变和 compaction 后的首个请求都可能冷启动。

### 会话归组

原版 Eventide 不发送会话 ID，网关用“首个 system 消息 + 首个 user 消息”的 hash 识别会话，因此能跨过中间的预算/vault 消息变化。如果 compaction 连首个 user 消息也替换，或会话的 system 消息本身变化，它会被保守地记为新的冷启动。

修改 Eventide 后可以通过 HTTP 请求头 `X-Eventide-Session-Id` 提供显式会话 ID，网关已支持。

## 安全与隐私

- 网关只绑定 `127.0.0.1`，并校验 socket 来源地址和 Host。
- `/v1/*` 只接受配置的 Origin（默认 `app://obsidian.md`、`capacitor://localhost`、`http://localhost`）；处理 CORS 预检和 Private Network Access 头。
- `/v1/*` 与报告接口要求 `Authorization: Bearer <gatewayToken>`；网关 token 存在 Obsidian SecretStorage，用常量时间摘要比较。
- 真正的 DeepSeek key 只在网关向上游发起请求时读取，不记录到日志/报告，不暴露给 Eventide。
- 上报的每条请求只保存：时间、模型、HTTP 状态、token 计数、耗时、消息条数、工具 schema 短 hash、每个消息的 {hash、角色、标签、字符数}。**不保存消息正文、响应正文、API key**。
- 历史元数据文件是插件目录下的 `history.json`，默认保留 500 条；可在设置页或仪表盘的 Current window 卡片中调整（10–5000）。设置页里输入后点 Apply（或回车）才会生效，避免输入到一半时误裁剪；调小后最旧记录会立即被裁掉，磁盘文件随后更新为更小的环形记录。
- 不要把 `17321` 暴露到局域网/公网。手机无法直接访问桌面本机网关。

## 已知限制

- **仅 Obsidian Desktop**；不能用于 Obsidian Mobile。
- Obsidian 必须保持运行，网关才会监听；关闭 Obsidian 或禁用插件后，Eventide 需要切回原直连 provider。
- 不实现 embeddings，也不修改 Eventide 的 prompt。要让稳态命中真正提高，还需要根据仪表盘给出的证据修改 Eventide 的请求组装（把动态上下文移到尾部、稳定工具定义、控制 compaction 边界等）。
- 会话识别是启发式的（见上）。
- 如果上游/中转不返回 cache usage 字段，仪表盘会显示 `—`，而不是把缺失当 0。
- 缓存是 best-effort；命中率是观测值，不是本插件能保证的 SLA。

## 开发与验证

```powershell
npm install
npm run typecheck
npm run build
node tests/analyze.test.mjs
node tests/gateway.test.mjs
```

本实现使用从 **dsh-obsidian-plugin** 下载的官方 Obsidian 插件模板、开发规范和离线冒烟 harness。该 DSH 插件最新 0.9.2 的 peer 依赖要求与本机运行的 DSH `0.3.0-rc.4` 不兼容，因此没有授予版本豁免，也没有把它装入 DSH profile；只使用其模板/harness 作为开发参考。

详细验证记录见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。截图来自真实 Obsidian 1.16.2 的隔离测试实例，上游使用本地 mock；图中的 84% 等数字是 mock usage，不是对真实 DeepSeek 的性能承诺。

## 文件结构

- `src/main.ts`：Obsidian Plugin 生命周期、设置、SecretStorage 接入、命令/视图注册。
- `src/view.ts`：原生右侧栏仪表盘。
- `src/settings.ts`：原生设置页。
- `src/core/gateway.js`：loopback HTTP 服务、鉴权/CORS、SSE 透传、报告接口与历史持久化。
- `src/core/analyze.js`：消息指纹、前缀比较、usage 解析、聚合。
- `styles.css`：Obsidian 主题变量驱动的视图样式。
- `tests/`：网关核心的 17 个单元/集成测试。
