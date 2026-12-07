# CC-Web

## 版本演进与升级说明（v2.0.0）

> **重要提示（面向开发者与 AI Agent）**：本仓库已于 `v2.0.0` 发布重大架构跃迁公告，全新一代重构继任项目 **[CC-Web Dock](https://github.com/ZgDaniel/cc-web-dock)**（`https://github.com/ZgDaniel/cc-web-dock`）现已独立开源发布。
>
> - **解决的核心缺陷与体验跃升**：`CC-Web Dock` 以真实 POSIX PTY / tmux 宿主与四合一全栈架构替代原有的 detached 子进程 + 文件 tail 模式，解决了会话易断、终端与网页割裂、缺乏端到端加密、内存占用与跨设备不同步等固有局限；新增零知识 Hub + AES-256-GCM 端到端加密、热/冷会话休眠与原位唤醒、双栏四主题工作台、代码高亮/Diff、HTML/SVG 沙箱预览、原生权限审批与 Canvas 实时终端、多 API 渠道会话内切换、飞书/Telegram 网页绑定，以及全栈检查更新与受控自动升级闭环。
> - **仓库当前定位**：`cc-web` 1.x 现已进入维护状态。新部署或版本升级请优先引导至 `https://github.com/ZgDaniel/cc-web-dock` 执行全新部署（不建议在旧版 `cc-web` 目录原地覆盖升级）；详情请先阅读 [UPGRADE.md](./UPGRADE.md) 与 [AGENTS.md](./AGENTS.md)。

浏览器端驱动本地 Claude Code / Codex / Antigravity(agy) CLI 会话的 Node.js 网关。文件级持久化（无 DB），detached 子进程 + JSONL tail 推回前端。

- **默认部署**：systemd 托管，:8002，绑定 127.0.0.1
- **入口**：`npm start` 启动 `server.js`
- **面向终端用户的部署/截图文档**：见 [README.md](./README.md)
- **版本历史**：见 [CHANGELOG.md](./CHANGELOG.md)

## 核心命令

```bash
npm install                  # 装依赖（仅 ws@8）
npm start                    # 启动 = node server.js
npm run test:unit            # 核心模块单测（node --test，零外部依赖）
npm run regression           # 完整自动化验证（模块单测 + 端到端隔离回归）
node --check server.js       # 后端语法检查
node --check public/app.js   # 前端语法检查
```

## 测试契约（红线）

- **无构建 / 无 lint / 无 Jest / Vitest / Playwright**
- 完整自动化验证 = `npm run regression`（Node 原生 `node --test` 核心模块单测 + 隔离端到端回归 + mock CLI + WebSocket 抓包）
- 模块单测位于 `scripts/tests/*.test.js`（`npm run test:unit`）；聚焦端到端测试可手动窄化 `scripts/regression.js`
- 无前端构建步骤；`server.js` 直接静态托管 `public/`

## 安全红线（顶级必读）

- 密码存 `config/auth.json`（scrypt 哈希 + 随机 salt，**绝不落盘明文**），无配置时生成随机 12 字符 + `mustChange: true`
- 启动时检测旧 schema（含明文 `password` 字段）自动迁移为 scrypt 哈希
- 活跃 token 落盘 `config/tokens.json`（**只存 sha256 指纹**），服务重启不踢用户；滑动 24h 续期 + 7 天绝对过期
- 改密**立即失效所有活跃会话**（`revokeAllTokens` 严格顺序：先写空 tokens.json 再换 hash，崩溃安全）+ **踢掉所有其他已认证 WS 连接**（前置 `_ccwebAuthed=false` 防 close race）
- 暴力破解防护：5 分钟内 3 次失败 → IP 封禁 7 天
- **永不封禁**：Tailscale IP（100.x.x.x）、loopback、`CC_WEB_IP_WHITELIST`
- **客户端 IP 解析**：默认**完全不信任** `X-Forwarded-For`（直接用 socket 远端地址），需配置 `CC_WEB_TRUSTED_PROXIES` 才启用「XFF 链 + socket，从右往左跳过可信代理」标准算法（防 XFF 伪造绕过封禁）
- **XSS 纵深防御**：marked 解析 → **DOMPurify sanitize**（fail-closed：未加载降级 `<pre>escape</pre>`）→ decorateCodeBlocks 用 DOM API 注入受信任 UI；兜底为 CSP 响应头（禁止 `unsafe-inline`、`object-src 'none'`、仅允许 cdnjs CDN）
- **HTTP `/api/*` 前置封禁**：被封 IP 调用 API 直接返回 403，不消耗 token 验证算力
- **原子写**：`atomicWriteJson`（tmp + rename）覆盖所有 session/config 落盘；含密钥配置强制 0600
- **进程组 kill**：detached child 是 pgid leader，abort 时 `kill(-pid)` 杀整组防孙子进程成孤儿
- 详细策略见 [docs/CONFIG.md "鉴权与安全"](./docs/CONFIG.md#鉴权与安全) + [docs/ARCHITECTURE.md "安全防御层"](./docs/ARCHITECTURE.md#安全防御层)

## 前后端契约红线（无 schema 驱动）

- WebSocket 消息契约：客户端→服务端 37 个 type（含 auth）、服务端→客户端 32 个 type，与 server.js / public/app.js 双向 switch 完整对称
- Session JSON 结构持久化在 `sessions/*.json`，字段默认值在 `normalizeSession()`（**新增字段必须设默认值**）
- 附件 API：`POST /api/attachments` + `DELETE /api/attachments/:id`（HTTP 仅此 2 个非静态端点）。上传双白名单（图片 MIME / 文件扩展名 50 余种，单文件 10MB、单消息 ≤4 个混合计数），附件分 `kind: 'image' | 'file'` 两路——图片走既有注入管线，文件复制到会话 cwd（重名加序号）并在 prompt 末尾追加「已保存至 <绝对路径>」
- 斜杠命令：`/clear` `/mode` `/model` `/cost` `/compact` `/init` `/loop` `/github` `/ssh` `/cf` `/help` 走 `handleSlashCommand`；**`/goal` 走 `handleMessage` 独立路径**（绕过分发器；Claude 透传原生命令，Codex 转换为目标创建/清除提示）
- 完整契约见 [docs/PROTOCOL.md](./docs/PROTOCOL.md)

## 敏感目录（本地运行时状态，非源码真相源）

- `config/` — 鉴权 / 通知 / 模板 / Codex profile / **agy 专属 API 配置（agy.json，与 claude/codex 独立，首次启动自动从模板列表复制首个 gemini 模板初始化）** / Dev 配置 / 封禁 IP
- `sessions/` — 会话 JSON + `*-run/` 运行时输出
- `sessions/_attachments/` — 上传的图片与文件（原始字节 + 元数据 JSON，7 天 TTL 清理）
- `logs/` — `process.log` 进程日志（2MB 轮转）
- `.env` — 环境变量

## 子目录文档索引

每个核心子目录均维护独立说明文档，修改对应目录前可按需查阅：

| 目录文档 | 覆盖范围 |
|---|---|
| [lib/PROJECT.md](./lib/PROJECT.md) | 8 个无外部依赖后端模块（`agent-runtime` / `auth` / `client-ip` / `codex-rollouts` / `config-store` / `context-usage` / `fs-utils` / `session-store`） |
| [public/PROJECT.md](./public/PROJECT.md) | 零构建前端资源（`index.html` / `theme-init.js` / `app.js` / `style.css` / `sw.js` / 三 Agent 头像图标）与 CSP/XSS 红线 |
| [docs/PROJECT.md](./docs/PROJECT.md) | 4 份架构、协议、运行时、配置内部真相源文档 |
| [scripts/PROJECT.md](./scripts/PROJECT.md) | 隔离式 E2E 回归（`regression.js`）、[scripts/mocks/PROJECT.md](./scripts/mocks/PROJECT.md) 与 [scripts/tests/PROJECT.md](./scripts/tests/PROJECT.md) |

## 详细文档索引

| 文档 | 作用 |
|---|---|
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | 系统拓扑 + 核心文件职责 + **三 Agent 适配层差异**（权限映射 / resume / 附件注入 / 模型 spec 拆分 / agy Gemini 原生协议与独立配置）+ **安全防御层**（8 层纵深防御）+ **前端渲染管线**（marked → DOMPurify → decorateCodeBlocks） |
| [docs/RUNTIME.md](./docs/RUNTIME.md) | 会话持久化（normalizeSession + 字段表 + 原子写）+ detached 进程生命周期（含 killProcess 进程组中断）+ FileTailer + 自动 compact 重试 + /goal 多轮 + /loop 定期执行 + 懒加载 + plog + **WS 重连与改密踢下线** |
| [docs/PROTOCOL.md](./docs/PROTOCOL.md) | WebSocket 37+32 type 清单（C→S 含 auth）+ HTTP 路由（含响应头 + 前置封禁 + 客户端 IP 解析）+ 附件流程 + 原生会话导入 + 斜杠命令表 |
| [docs/CONFIG.md](./docs/CONFIG.md) | config/ 文件 schema + 环境变量 + 环境假设 + 鉴权策略（含 XFF 不信任）+ 通知 5 通道 + AI 摘要 |

## 关键代码文件索引

| 文件 | 行数 | 职责 | 入口锚点（行号会随重构漂移，按函数名定位最稳） |
|---|---|---|---|
| `server.js` | ~5117 | 主应用 | `normalizeSession` / `FileTailer` / `handleProcessComplete` / `recoverProcesses` / WS switch / `handleSlashCommand` / `handleMessage` / `locateCodexRollout` / `refreshSessionContextUsageFromDisk` / agy 配置（`loadAgyConfig` 首次自动初始化 / `handleSaveAgyConfig` 掩码往返合并）/ `/loop` 调度（`scheduleSessionLoop` / `runSessionLoop` / `restoreSessionLoops`） |
| `public/app.js` | ~5935 | 整个前端 | `handleServerMessage` / `flushRender` / `renderMarkdown` / `sendMessage`（含断线守卫 `isWsConnected`） / `applySessionSnapshot` / 设置面板 agy 区块（`renderAgyConfigArea` / `openAgyTplModal` / `_onAgyConfig`） |
| `lib/agent-runtime.js` | ~997 | Claude/Codex/Antigravity 适配器 | `buildClaudeSpawnSpec` / `buildCodexSpawnSpec` / `buildAntigravitySpawnSpec` / `resolveAgyTemplate`（agy.json 两级解析：会话绑定 → 激活模板）/ `processClaudeEvent` / `processCodexEvent` / `processAntigravityEvent` / `processRuntimeEvent` |
| `lib/auth.js` | ~241 | 鉴权存储工厂（scrypt 哈希 + token 指纹 + 原子撤销） | `createAuthStore` / `hashPassword` / `verifyPassword` / `issueToken` / `loadTokens` / `revokeAllTokens` |
| `lib/client-ip.js` | ~113 | 客户端 IP 解析（防 XFF 伪造，从右往左跳过可信代理） | `createClientIpResolver` / `resolveClientIP` / `isTrustedProxy` |
| `lib/codex-rollouts.js` | ~231 | Codex 历史 JSONL 解析 | `parseCodexRolloutLines` / `getCodexRolloutFiles` / `parseCodexRolloutFile` |
| `lib/config-store.js` | ~140 | 五套配置文件统一 mtime 缓存、0600 原子写、密钥脱敏与改名合并 | `createJsonConfigStore` / `maskSecret` / `mergeMaskedSecret` / `findMatchingNamedEntry` |
| `lib/context-usage.js` | ~360 | 64KB 反向尾扫上下文水位与窗口解析（配置按 mtime 缓存） | `sumUsageTokens` / `extractClaudeModelContextWindow` / `estimateClaudeContextUsage` / `estimateCodexContextUsage` / `resolveClaudeContextWindow` / `resolveCodexContextWindow` / `resolveAntigravityContextWindow` / `shouldPreemptiveCompact` |
| `lib/fs-utils.js` | ~80 | 统一原子写（可选 fsync / mode）、目录越界校验与 JSONL 扫描 | `atomicWriteFile` / `isPathInsideDir` / `walkJsonlFiles` |
| `lib/session-store.js` | ~180 | 轻量会话元数据内存索引（写穿同步，避免列表/分组/导入全量扫描磁盘） | `createSessionIndex` |
| `scripts/regression.js` | ~2260 | 端到端隔离测试（10 大模块 + mock CLI + WS 抓包） | 顶部模块头含完整覆盖矩阵 |
| `scripts/tests/modules.test.js` | ~225 | Node 原生 `node --test` 核心模块单测（9 项） | `npm run test:unit` |
| `scripts/mocks/mock-claude.js` | ~210 | mock Claude CLI（多步工具 + 子代理 sidechain + `modelUsage` 1M + `/compact` boundary） | — |
| `scripts/mocks/mock-codex.js` | ~154 | mock Codex CLI（多步工具 + rollout `last_token_usage` + `/compact` + `/init`） | — |
| `scripts/mocks/mock-agy.js` | ~274 | mock Antigravity CLI（env 校验 / 工具轮 / 水位防归零 / `/compact` checkpoint / 图片 / 出错陷阱） | — |

## 修改时的高风险区域

变更以下行为必须**同时**检查 `server.js` + `lib/agent-runtime.js`，并跑 `npm run regression`：

- 模型选择 / 权限模式 / `/compact` / resume / 附件注入
- 进程 spawn / 输出解析 / `*-run/` 目录结构
- WebSocket 消息类型 / 负载 shape（前后端双向）

⚠ **Codex `-s read-only resume` 顺序陷阱**：resume 场景下 `-s read-only` 必须 push 到 `resume` 子命令前，否则 Codex CLI 报错。历史反复回归。

## 关联文档

- [README.md](./README.md) — 终端用户文档（部署、截图、systemd/Nginx 配置）
- [README.en.md](./README.en.md) — 英文版
- [CHANGELOG.md](./CHANGELOG.md) — 版本历史
- [UPGRADE.md](./UPGRADE.md) — v2.0.0 重大更新与迁移至 CC-Web Dock 指南
- [AGENTS.md](./AGENTS.md) — 面向 Coding Agent 的仓库状态与升级处理导读
