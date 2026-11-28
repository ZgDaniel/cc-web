# 更新记录

## v1.7.1

### 新功能

- **Antigravity（agy）原生 `/compact` 与图片视觉支持**：放开 agy 原生 `/compact`（支持可选摘要指令 `/compact [说明]`）及上下文超限自动压缩重试链路；透传 `checkpoint` 步骤为 `◎ 上下文已压缩` 系统提示；支持向 agy 发送图片附件（通过 `--add-dir` 授权附件目录并引导 `read_file` 原生视觉查看，兼容 yolo / plan / default 权限模式）
- **通知 AI 摘要新增 Antigravity 源**：设置 → 通知配置的 AI 摘要支持选择 `Antigravity (agy)`（走 Gemini 原生 `generateContent` 接口）

### 修复

- **根治三端上下文窗口水位超过 100% 虚高问题（Claude / Codex / agy）**：
  - **Claude**：此前将 `result.usage`（整轮多次工具调用的累计消费）当成上下文水位，导致出现 110%～1366% 虚高。现改为优先取原生 transcript JSONL 最后一条有效主线 `assistant`（跳过 sidechain / 合成错误 / 全 0）或 `compact_boundary.postTokens`；窗口上限优先取 CLI `result.modelUsage[model].contextWindow`（自动识别 `[1m]`），流式主线 `assistant` 即时推进水位，`/compact` 后按 `post_tokens` 立即刷新
  - **Codex**：此前 `turn.completed.usage.input_tokens` 同样是整轮多步累计值，现优先读 rollout JSONL 最后一条 `token_count` 的 `last_token_usage.input_tokens` 与 `model_context_window`，禁止用 0 覆写已有水位，压缩时清空旧高水位
  - **Antigravity（agy）**：防零值覆写已有水位，执行 `/compact`（`checkpoint DONE`）后清空旧高水位快照，避免继续停留压缩前的红色比例
  - **历史脏数据自动校准**：加载历史 Claude/Codex 静态会话时，自动从磁盘原生 transcript/rollout 校准真实单次水位并写回；配置文件窗口解析改为按 `mtime` 缓存支持热生效
- **Antigravity（agy）集成体验与稳定性修复**：
  - 修复 `handleProcessComplete` 先判错后读尾部日志导致快速退出（如 `/compact`）遗漏 `result` 事件、并把 benign stderr warning 误判为报错的问题
  - 修复仅工具调用无回复文本时助手消息未落盘、无前置 `ACTIVE` 的短工具调用丢失、`tool_info.error` 原始 JSON 堆砌与无流式 `text_delta` 时遗漏 `result.response` 的问题
  - 修复首个消息建 agy 会话校验失败仍污染历史、保存 Claude 模型配置误改 agy 会话模型、agy 模板改名丢失掩码 API Key、获取模型列表缺少 `agy.json` 兜底、取消新建模板下拉框卡在 `__new__` 及保存失败仍乐观弹绿色“已保存”等问题
  - 修复 agy `/init` 任务书措辞（区分 Antigravity 与 Codex）、补齐 agy 头像样式并同步 `/help` 文案

## v1.7.0

### 新功能

- **Antigravity（agy）接入，成为第三个 Agent**：新建会话下拉中可选 Antigravity（与 Claude / Codex 并列）。基于 Gemini 原生协议（`--settings` 内联 `modelProvider` + `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL` 环境变量注入，不落盘、不依赖全局配置）；支持流式回复、工具调用展示、上下文窗口水位（Gemini 口径：input 与 cache_read 并列相加，窗口常量 1M）；多轮对话用 `-r <conversation_id>` 续聊；权限模式映射 yolo→`--dangerously-skip-permissions`、plan→`--mode plan`、default→`--mode accept-edits`；`/model` 支持 gemini 系列模型切换（非 gemini 拒绝），`/init` 复用通用任务书生成 AGENTS.md；v1 暂不支持图片附件（发送时友好拦截）与 `/compact`（拦截并提示）
- **Antigravity 独立 API 配置**：设置面板新增「Antigravity API 配置」区块（Codex 区块下方），与 Claude 模板、Codex profile 完全独立互不影响；配置存 `config/agy.json`（`{ activeTemplate, templates: [{name, apiKey, apiBase, defaultModel}] }`，0600 权限原子写）。**首次启动自动初始化**：从已有模板列表自动复制可用的 Gemini 模板作为初始模板并激活（找不到则为空配置，由界面引导填写）。模板默认模型必须为 gemini 系列（前后端双重校验）；已建会话绑定建会话时的模板，之后改配置不影响旧会话；API Key 界面全程掩码显示，不改则保留原值
- agy 无可用模板（未配置 / 字段不齐 / 非 gemini 模型）时拒绝创建会话并明确提示，不再建出用不了的会话；agy 上游报错但进程 exit 0 的场景（错误只落 stderr）也能正确判错提示，不会出现「任务完成却无输出」

## v1.6.1

### 新功能

- **通用文件上传**：回形针按钮升级为「上传图片 / 上传文件」菜单，除图片外还能上传文档（PDF/Word/Excel/PPT/TXT/Markdown 等）、代码文件与压缩包（zip/tar/gz/7z 等，共 50 余种扩展名），单条消息最多 4 个附件（图片与文件混合计数）、单个不超过 10MB；图片仍走原有压缩管线，其他文件会在发送时**自动保存一份到会话工作目录**（重名自动加 -1/-2 序号），并告知 AI 具体路径让它自行读取；可执行程序、脚本与 SVG 等风险类型一律拒绝上传；SSH 远程会话中会提示 AI 可自行传输到远程目录使用
- **上下文窗口水位显示**：右上角新增水位胶囊（窗口按 CC/Codex 各自配置解析，缺省 200K/272K），默认只显示百分比、点击可切换 `94K/200K` 式详情，水位超 75%/90% 分别变黄/变红，彻底不显示累计消耗；全站不再显示美元费用，`/cost` 命令同步改为查看当前水位；顶栏的权限模式下拉移除，切换权限收敛到 `/mode` 命令（点选式菜单，与 `/model` 一致）

### 修复

- **停止给模型名追加 [1m]**：cc-web 不再篡改模型名（此前 opus/sonnet 会被自动追加 `[1m]` 后缀来启用 1M 窗口），模型名一律原样传递给 CLI；上下文窗口大小改为按 Claude Code / Codex 各自配置体系读取（`~/.claude/settings.json` 的 `env.CLAUDE_CODE_MAX_CONTEXT_TOKENS` / `~/.codex/config.toml` 顶层 `model_context_window`）
- **Codex 会话继承 model_context_window 配置**：自定义 API 配置生成的 Codex 隔离运行时 `config.toml` 现在会写入用户 `~/.codex/config.toml` 顶层的 `model_context_window`（此前该键丢失，窗口只能按内置表回退）；用户未配置该键时不写入，仍由 Codex 自行回退

## v1.5.1

### 新功能

- **会话分组管理**：左侧会话列表支持分组——点“+ 分组”直接创建（自动命名“分组1、分组2…”，重名自动跳号），点击分组名称即可修改；会话可**拖拽到分组标题**完成归档（手机端无拖拽，每个会话提供“归组”按钮）；点击分组标题可**收起/展开**该分组，收起状态自动记忆；删除分组时会**连同组内全部会话一起删除**，删除前弹确认框并明确显示会话数量
- **Cloudflare API 接入**：设置的开发者配置新增 Cloudflare 卡片（API Token + 域名清单管理）；新增 `/cf` 命令，用自然语言即可让 AI 查询和管理 DNS 解析、域名等（如 `/cf 查看 example.com 的 DNS 记录`）；Token 在界面全程以掩码显示，明文绝不写入聊天记录

### 修复

- **会话时间“集体同秒”**：保存模型配置后，所有会话的“最后活跃时间”会被统一刷新成保存那一刻，导致列表时间和排序全部失真；现已根治，历史被污染的时间也已按各会话最后一条消息恢复
- **任务偶发“秒完成、无回复”**：上一个任务收尾的瞬间若正好发出新任务，新任务的回复可能凭空丢失、界面直接显示完成；现已根治

### 体验改进

- 新建分组、新建 Claude 模板不再弹出浏览器原生输入框（系统样式的那种小窗），改为自动命名后直接打开应用内编辑窗口，与 Codex 的体验一致
- 网页资源加载带版本号，版本更新后浏览器不再使用旧缓存

## v1.5.0

### 新功能

- **`/loop` 定期执行**：让 AI 按设定间隔自动执行任务（如 `/loop 10m 检查部署状态并汇报异常`），间隔从 1 秒到 24 小时；上一轮任务没跑完时自动跳过本轮、不会叠加执行；设置随会话保存，服务重启后自动恢复；`/loop off` 随时停止
- **Codex 支持 `/goal`**：建立并持续维护目标，Claude 与 Codex 双端用法一致

### 修复

- **断线时输入内容凭空消失**：连接闪断的几秒内发送消息，此前会被无声丢弃、界面假装"运行中"随后一切如常消失。现在断线期间内容保留在输入框、聊天区顶部亮起连接状态提示，重连成功后提示自动消失、可立即重发
- **长任务画面卡死十几分钟**：连接闪断会造成输出"黑洞"——任务实际在跑、界面却长时间无显示，任务结束时记录才一次性涌出。现在断线重连后界面会自动补齐缺失内容，实时恢复

### 体验改进

- **连接更稳**：服务端主动保活连接，失效连接秒级发现清理，从源头减少闪断
- **长会话自动压缩（三级保障）**：① 接近上下文上限时提前自动压缩，不打断任务 ② 万一超限，自动压缩并重放你刚才的消息，不再需要手动 `/compact` ③ 压缩过程在页面显示提示（含压缩前后占用变化）
- **任务完成不打断阅读**：回复完成后不再自动滚动到底部、不强制刷新当前会话
- **Codex 会话续接失败自愈**：历史会话因工具记录无法回放而报错时，自动重建上下文并重试本次请求
- **后台会话完成即时可见**：会话列表实时刷新完成状态

## v1.4.0

### 安全加固（5 大目标）

- **鉴权系统现代化**：密码改 scrypt 哈希（`N=16384 r=8 p=1`）+ 16 字节随机 salt；token 改 sha256 指纹存储（绝不落盘原始值），新增 24h 滑动续期 + 7 天绝对过期；改密走 `revokeAllTokens` 原子封装（先空 `tokens.json` → 再写 hash → 签新 token），任意点崩溃都不会出现「密码已改但旧 token 仍可用」
- **改密踢下线**：A 标签页改密后，B 标签页等所有其他已认证 WS 连接立即被关闭（前置 `_ccwebAuthed=false` 防 close race），旧 token 失效，旧 WS 重连时被踢回登录页
- **聊天内容 XSS 纵深防御**：marked 解析 → **DOMPurify sanitize**（fail-closed：未加载时降级 `<pre>escape</pre>`）→ decorateCodeBlocks 用 DOM API 注入 Copy/Preview 受信任 UI；兜底为统一 CSP 响应头（禁止 `unsafe-inline`、`object-src 'none'`、仅允许 cdnjs CDN）
- **客户端 IP 解析加固**：默认**完全不信任** `X-Forwarded-For`（防 XFF 伪造绕过 IP 封禁）；新增 `CC_WEB_TRUSTED_PROXIES` 环境变量，配置后启用「XFF 链 + socket，从右往左跳过可信代理」标准算法；非法 IP token 污染整条 XFF 链时整体丢弃回退 socket
- **HTTP `/api/*` 前置封禁**：被封 IP 调用 API 直接返回 403，不消耗 token 验证算力
- **长期健壮性**：所有 session / config 落盘改走 `atomicWriteJson`（tmp + rename），含密钥的 `dev.json` / `codex.json` / `notify.json` / `auth.json` / `tokens.json` 强制 `0600`；中断按钮改用 `kill(-pid)` 杀**整个进程组**，避免孙子进程变孤儿继续烧 token

### 体验改进

- **WS 重连不打断阅读**：前端 `hasInitialAuthCompleted` 区分「首次鉴权成功」与「重连鉴权成功」，重连不再触发会话列表/历史重载，保留用户当前滚动位置与正在浏览的旧消息

### 文档

- 新增 `docs/ARCHITECTURE.md` 「安全防御层」（8 层纵深防御表 + 兜底）与「前端渲染管线」（marked → DOMPurify → decorateCodeBlocks 流程图）
- 新增 `docs/RUNTIME.md` 「原子写」「中断进程组」「WebSocket 重连与改密踢下线」三节
- 新增 `docs/PROTOCOL.md` 「HTTP 响应头」「/api/* 前置封禁」「客户端 IP 解析」「鉴权握手细节」四节
- 新增 `docs/CONFIG.md` 「客户端 IP 解析（防 X-Forwarded-For 伪造）」整节
- 更新 `README.md` / `README.en.md`：Nginx 反代示例补 `X-Forwarded-For $remote_addr` 清洗行 + `CC_WEB_TRUSTED_PROXIES` 配置说明

### 测试

- `scripts/regression.js` 新增 7 项独立断言模块：改密原子失效集成、token 迁移单元、CSP + DOMPurify + 无内联 onclick、WS 重连不重渲染、原子写 + 进程组 kill + 旧 token 拒绝、XFF 纯函数 8 case、IP 封禁 trusted_proxies 场景

## v1.3.1

### 新增

- Codex 模型配置：支持通过配置动态管理可选模型
- 浏览器标签页：新增站点 favicon

### 修复

- 修复长时间运行服务中的内存泄漏风险
- 修复新建会话时本地目录输入与选择状态不同步的问题
- 修复 Claude 认证 token 处理异常的问题

## v1.3.0

### 新增

- 开发者配置：新增 SSH 主机管理（支持密钥/密码认证），新增 /ssh 命令便捷连接远程主机
- 开发者配置：新增 GitHub Token 与仓库管理，新增 /github 命令快速提交仓库
- 设置面板：统一 Claude 与 Codex API 配置到同一面板
- 设置面板：新增"本地配置"模板化机制，支持读取/快照/恢复本地 API 配置
- 新建会话：新增"本地任务/远程任务"选择，支持固定目录和 SSH 远程主机

## v1.2.12

### 修复

- 修复 Claude opus/sonnet 会话在切换自定义 API 模板后因模型名 `[1m]` 后缀不匹配导致 403 报错的问题
- 修复编辑模板模型名或删除模板后，已有会话的模型名无法正确重映射的问题

## v1.2.11

### 改进

- Claude 默认设置为 1M 上下文（opus / sonnet 自动使用 `[1m]` 模型，haiku 保持不变）

## v1.2.10

### 改进

- 实现与原生 claude code / codex cli 一致的 `/init` 功能

## v1.2.9

### 新功能

- **通知 AI 摘要** — 任务完成时调用 Claude API 生成摘要内容推送，支持正常完成/异常/上下文压缩等多种情况分类，摘要 API 凭证可独立配置或复用活跃 Claude 模板/Codex Profile，各渠道按字符限制自动截断，摘要失败时降级为原始信息
- **通知配置收进二级菜单** — Claude 和 Codex 设置面板中的通知区域改为 nav-card 入口，点击进入独立子页，与主题设置风格统一

## v1.2.8

### 新功能

- **Codex 双 Agent** — 新建会话时可选 Claude 或 Codex，共享后端内核，侧边栏按 Agent 隔离
- **图片上传** — 拖拽 / 粘贴 / 附件按钮上传图片，客户端自动压缩，单条消息最多 4 张
- **主题系统** — 新增 CoolVibe Light 等多套主题，设置中一键切换
- **Codex 本地历史导入** — 导入 `~/.codex/sessions/` 下的会话历史
- **隔离式回归脚本** — `npm run regression` 使用 mock CLI 在临时目录中校验主路径

### 改进

- 会话加载增加遮罩与热缓存，减少切换卡顿
- 移动端侧栏支持右滑唤起 / 左滑关闭
- 后端 spawn 与事件解析拆分为独立模块

### 修复

- 切后台再切回时运行中内容短暂消失
- 移动端附件按钮、新会话按钮比例失调

## v1.2.7

- 导入本地 CLI 会话（`~/.claude/projects/`），可续接历史对话
- 新建会话时指定工作目录
- 设置面板新增「检查更新」

## v1.2.6

- 工具调用超过 5 个时自动折叠
- 模板编辑弹窗支持拉取上游模型列表
- AskUserQuestion 选项预览区
- 自定义滚动条，会话历史分批渲染
- 修复配置文件写入竞争导致的随机 401
- 修复流式输出与工具调用 UI 共存时的覆盖问题
- 删除会话时同步清除本地 CLI 历史

## v1.2.3

- 模型配置系统：local / custom 两种模式，支持多 API 模板切换

## v1.2.2

- `/compact` 对齐 Claude Code 原生压缩策略
- 上下文超限时自动压缩并重放失败请求

## v1.2.1

- 修复 AskUserQuestion 交互选项不显示的问题
- 点击选项快捷填充到输入框

## v1.2

- 修复长代码块导致页面横向溢出
- 移动端回车改为换行，发送改为按钮触发

## v1.1

- Windows 环境兼容支持
