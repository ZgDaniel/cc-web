# 架构设计

> 系统拓扑、核心文件职责、Agent 适配层差异。运行时细节见 [RUNTIME.md](./RUNTIME.md)，前后端契约见 [PROTOCOL.md](./PROTOCOL.md)，配置与安全策略见 [CONFIG.md](./CONFIG.md)。

## 一句话定位

cc-web 是 Node.js 服务，通过浏览器 UI 驱动本地 Claude Code / Codex / Antigravity(agy) CLI 会话。文件级持久化（无 DB），三个 Agent 均以 detached 子进程运行，输出落盘后 tail 回前端。

## 系统拓扑

```
Browser (public/)
    │
    ├── HTTP ──── POST /api/attachments、DELETE /api/attachments/:id、静态文件
    │
    └── WebSocket ── 鉴权、会话生命周期、聊天流、斜杠命令、设置更新
              │
              ▼
        server.js (Node.js)
              │
              ├── sessions/<id>.json         会话持久化
              ├── sessions/<id>-run/         运行时输出 + PID
              ├── config/*.json              配置
              └── logs/process.log           plog 进程日志
              │
              ├── spawn ──→ claude (detached)
              ├── spawn ──→ codex  (detached)
              └── spawn ──→ agy    (detached)
```

- HTTP 仅 3 个端点（附件上传、附件删除、静态文件含 SPA fallback）
- WebSocket 承载 95% 业务逻辑，客户端→服务端 37 个 type（含 auth），服务端→客户端 32 个 type（详见 [PROTOCOL.md](./PROTOCOL.md)）
- Claude/Codex/Antigravity detached 子进程，输出写入 `sessions/<id>-run/output.jsonl`，由 `FileTailer` 流式推送前端
- 不引入框架是刻意设计：行为主要在 `server.js`，加 `lib/` 适配层与原生 JS 前端 `public/app.js`

## 核心文件清单

| 文件 | 行数（近似，随重构漂移） | 职责 |
|---|---|---|
| `server.js` | ~5117 | 主应用：`.env` 加载、鉴权/token、IP 封禁、CSP 响应头、静态服务、附件 API、WebSocket 协议、会话持久化（原子写）、进程组 kill、进程恢复、通知（含 agy Gemini AI 摘要）、原生历史导入、远程任务引导、斜杠命令、agy 专属配置（`loadAgyConfig` 首次自动初始化 / `handleSaveAgyConfig` 改名掩码往返合并）、静态会话水位校准（`refreshSessionContextUsageFromDisk`） |
| `lib/agent-runtime.js` | ~997 | Claude/Codex/Antigravity 适配器：构建 spawn 命令、映射权限模式、resume 语义、附件注入（含 agy `--add-dir` 图片读取）、流式事件归一化、三端真实单步水位与压缩水位刷新、agy 模板两级解析（`resolveAgyTemplate`） |
| `lib/auth.js` | ~241 | 鉴权存储工厂：scrypt 密码哈希、token sha256 指纹、原子撤销（先空 tokens.json → 再写 hash → 签新 token） |
| `lib/client-ip.js` | ~113 | 客户端 IP 解析：默认不信任 XFF，配置可信代理后用"从右往左跳过可信代理"标准算法 |
| `lib/codex-rollouts.js` | ~231 | 解析 Codex rollout JSONL 历史，转换为 cc-web session/message 结构（含 tool_call） |
| `lib/config-store.js` | ~140 | 统一配置存储：mtime 缓存、0600 原子写、密钥脱敏与改名往返合并 |
| `lib/context-usage.js` | ~360 | 64KB 反向尾扫上下文水位估算与窗口解析：Claude JSONL 尾扫 + `result.modelUsage` 权威窗口；Codex rollout 尾扫 `last_token_usage` + `model_context_window`；agy 单步快照与 1M 窗口 |
| `lib/fs-utils.js` | ~80 | 共享文件系统工具：`atomicWriteFile`（tmp + 可选 fsync + rename）、`isPathInsideDir`、`walkJsonlFiles` |
| `lib/session-store.js` | ~180 | 轻量会话元数据内存索引（写穿同步，避免列表/分组/导入全量扫描磁盘） |
| `public/app.js` | ~6130 | 整个前端：登录态、`wsBus` 事件总线、侧栏/会话态与 `attach_view`、增量分块 Markdown 渲染（marked + DOMPurify + decorateCodeBlocks）、斜杠命令 UX、附件上传、三 Agent 设置面板、主题切换、WebSocket 重连/resume |
| `scripts/regression.js` | ~2260 | 端到端隔离测试（10 大模块，覆盖鉴权/三端 Agent/水位/多端广播/XSS/IP 封禁/分组/健壮性） |
| `scripts/tests/modules.test.js` | ~225 | Node 原生 `node --test` 核心模块单元测试 |
| `scripts/mocks/mock-claude.js` | ~210 | mock Claude CLI 二进制（测试用：多步工具 + 子代理 sidechain + `modelUsage` 1M + `/compact` boundary） |
| `scripts/mocks/mock-codex.js` | ~154 | mock Codex CLI 二进制（测试用：多步工具 + rollout `last_token_usage` + `/compact` + `/init`） |
| `scripts/mocks/mock-agy.js` | ~274 | mock Antigravity CLI 二进制（测试用：env 校验 / 工具轮 / 水位防归零 / `/compact` checkpoint / 图片 / 出错陷阱） |

## 安全防御层

cc-web 采用**纵深防御**（defense in depth），多层独立失效才发生 XSS/越权：

| 层 | 防御机制 | 失效时的兜底 |
|---|---|---|
| 输入层 | 客户端 IP 解析（`lib/client-ip.js`）：默认不信任 XFF | 无 XFF 信任 = 攻击者无法伪造 IP 绕过封禁 |
| 鉴权层 | scrypt 密码哈希 + token sha256 指纹 + 常量时间比较（`lib/auth.js`） | 时序侧信道被防住；token 泄漏后 7d 绝对过期兜底 |
| 改密层 | `revokeAllTokens` 原子封装：先空 tokens.json → 再写 hash → 签新 token | 任意点崩溃都不会出现"密码已改但旧 token 仍可用" |
| 越权层 | 改密同时踢掉所有其他已认证 WS 连接（`_ccwebAuthed=false` + close + close race 拦截） | 已登录的浏览器标签页不能继续操作 |
| 渲染层 | marked.parse → **DOMPurify sanitize** → decorateCodeBlocks（DOM API 注入受信任 UI） | DOMPurify 加载失败时 fail-closed（降级为 `<pre>escape</pre>`） |
| 浏览器层 | CSP 响应头（`script-src 'self' cdnjs.cloudflare.com`，禁止 `unsafe-inline`） | DOMPurify 失效时浏览器拒绝执行内联脚本 |
| 持久化层 | `atomicWriteJson`（tmp + rename，含密钥配置 0600） | 崩溃不会撕裂 JSON；密钥文件不被同机用户读 |
| 进程层 | `killProcess` 杀整个进程组（Linux `kill(-pid)`，detached child 是 pgid leader） | abort 后孙子进程不成孤儿继续烧 token |

## 前端渲染管线（XSS 防御核心）

```
LLM/用户文本
    │
    ▼
marked.parse(text)         → 标准 Markdown + 代码高亮 HTML
    │
    ▼
DOMPurify.sanitize(raw, {
  FORBID_TAGS: ['style','iframe','object','embed','base','form','input','button','svg','math'],
  FORBID_ATTR: ['style'],
})                          → 移除任何内联事件、危险标签
    │
    ▼
container.innerHTML = ...   → 注入 DOM（此时是干净的）
    │
    ▼
decorateCodeBlocks(container) → DOM API 注入受信任 UI：
                                - Copy 按钮（addEventListener，非 onclick）
                                - Preview 按钮 + iframe（sandbox="allow-scripts"）
                                闭包捕获 code 文本（不用全局 cid Map）
```

**关键不变量**：decorateCodeBlocks 注入的按钮/iframe 是**程序构造的受信任代码**，不经过 DOMPurify；用户/LLM 文本经过 sanitize，永不可能注入恶意 iframe 或 onclick。

**幂等性**：每个 `<code>` 节点用 `data-cc-decorated` 标记，流式刷新重写 innerHTML 后新节点自动 decorate，已标记节点不重复处理（保留 iframe srcdoc 状态）。

## Agent 适配层差异（Claude / Codex / Antigravity）

UI 统一支持三个 Agent，底层不对称。所有差异在 `lib/agent-runtime.js` 实现。

### 持久化与 resume

| 维度 | Claude | Codex | Antigravity(agy) |
|---|---|---|---|
| resume 句柄 | `claudeSessionId` | `codexThreadId` + `codexHomeDir` + `codexRuntimeKey` | `agyConversationId` |
| resume 命令 | `claude --resume <id>` | `codex exec resume <runtimeId> -` | `agy -r <id>`（prompt 走 stdin） |
| runtime id 取法 | 直接 `claudeSessionId` | `getRuntimeSessionId` 取自 profile/线程 | 直接 `agyConversationId` |

### 权限模式映射

| cc-web 内部值 | Claude CLI 参数 | Codex CLI 参数 | agy CLI 参数 |
|---|---|---|---|
| `default` | `--permission-mode default` | `--full-auto` | `--mode accept-edits` |
| `plan` | `--permission-mode plan` | `-s read-only` | `--mode plan` |
| `yolo`（= Claude 的 `--dangerously-skip-permissions`） | `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` | `--dangerously-skip-permissions` |

agy 的 `--mode` 只有 plan / accept-edits 两档语义，cc-web `default` 映射到 `accept-edits`（`buildAntigravitySpawnSpec`）。

⚠ **Codex plan 模式 + resume 顺序陷阱**：`-s read-only` 是 `codex exec` 的选项，**不是** `exec resume` 的选项。resume 场景必须把 `-s read-only` **push 到 `resume` 子命令前**，否则 Codex CLI 报 `unexpected argument '-s'`。

实现位置：`lib/agent-runtime.js:buildCodexSpawnSpec`（plan + resume 分支）；回归断言：`scripts/regression.js` 中针对 `-s read-only resume` 顺序的断言。历史反复回归（commit `7ec8771`、`29bb938`）。

### 附件注入

| Agent | 机制 |
|---|---|
| Claude | 图片附件切换 `--input-format stream-json`，通过 stdin base64 注入；普通文件落盘 cwd + prompt 提示 |
| Codex | 图片附件逐个追加 `--image <path>` 命令行参数；普通文件落盘 cwd + prompt 提示 |
| Antigravity(agy) | 图片附件通过 `--add-dir <attachmentsDir>` 授权读取，并在 prompt 引导 `read_file` 原生视觉查看；普通文件落盘 cwd + prompt 提示 |

### 模型 spec 拆分

Codex 支持 `model(effort)` 语法，如 `gpt-5.4(high)`：

- 正则 `^(.*)\((medium|high|xhigh)\)\s*$` 捕获 base + effort
- 命中 → `--model <base>` + `-c model_reasoning_effort="<lvl>"`（TOML 字符串字面量）
- 未命中 → 原样 `--model <raw>`
- 支持的 effort 等级：`medium`、`high`、`xhigh`

Claude 直接 `--model <name>`，不拆分。

### 自定义 Claude 模板（独立 `--settings` 文件）

Claude 自定义模板不再改写宿主机全局 `~/.claude/settings.json`，而是在 `config/claude-runtime-settings/tpl-<hash>.json` 生成 `0600` 权限的隔离配置文件并通过 `--settings <file>` 注入每次 spawn：
- 不与宿主机终端或并发会话争抢全局 `settings.json`
- 密钥不出现在 CLI 参数字符串与 `process.log` 中
- 未设置的 `ANTHROPIC_*` 键显式置空字符串以屏蔽 `~/.claude/settings.json` 的残留键

### 自定义 Codex profile

每个 Codex profile（以及本地模式）在 `config/codex-profile-home/<local|profile-hash>` 共享独立的 `CODEX_HOME` 目录，内含隔离的 `config.toml` / `auth.json`。环境变量级隔离，多 profile 不串扰，同时避免按会话重复复制整套运行时目录导致磁盘膨胀。

### Antigravity(agy)：Gemini 原生协议与独立配置

- **API 模式 = Gemini 原生协议**：激活模板的 apiKey/apiBase 以 `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL` 环境变量注入子进程；`modelProvider` 用 `--settings '{"modelProvider":"gemini"}'` 内联声明，不落盘、不依赖全局 `~/.gemini/antigravity-cli/settings.json`
- **独立配置 `config/agy.json`**：结构 `{ activeTemplate, templates: [{name, apiKey, apiBase, defaultModel}] }`，0600 权限原子写，与 Claude 模板（model.json）、Codex profile 完全独立。首次访问自动从 Claude 模板列表复制首个 gemini 系列模板初始化（找不到则为空配置，界面引导填写）
- **模板两级解析**（`resolveAgyTemplate`）：①会话建会话时绑定的 `session.agyTemplate`（改配置不影响旧会话；模板被删或字段不齐则失效）②`agy.json` 激活模板；均无 → 拒绝创建会话并提示。usable 判定 = defaultModel 匹配 `/^gemini/i` 且 apiKey、apiBase 齐全
- **掩码往返**：API Key 界面全程掩码显示（前4+****+后4），保存时含 `****` 的值保留磁盘原值（`handleSaveAgyConfig`）
- **上下文水位**：Gemini 口径（input 与 cache_read 并列相加），窗口常量 1M（`lib/context-usage.js`）
- **错误判定**：agy 出错也可能 exit 0（错误只落 stderr），`handleProcessComplete` 以 result.status + AGY_ERROR stderr 文本兜底判错
- **CLI 路径**：`AGY_PATH` 环境变量指定，默认 `~/.local/bin/agy`（`npm i -g @google-antigravity/cli` 安装）

### 修改时的影响域

变更下列任一行为，必须**同时**检查 `server.js`（共享 session 代码）与 `lib/agent-runtime.js`（agent 特定 spawn 逻辑），并跑 `npm run regression`：

- 模型选择
- 权限模式处理
- `/compact`
- resume 行为
- 附件注入
- agy 模板解析 / `config/agy.json` 结构
