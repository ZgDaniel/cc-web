# v2.0.0 重大更新与迁移指南：升级至 CC-Web Dock

`cc-web` 的 `v2.0.0` 是一次面向全新一代架构的里程碑发布：继任项目 **[CC-Web Dock](https://github.com/ZgDaniel/cc-web-dock)** 现已在独立仓库正式开源。

- **新项目地址**：https://github.com/ZgDaniel/cc-web-dock
- **新项目文档入口**：https://github.com/ZgDaniel/cc-web-dock#readme
- **旧版状态**：`ZgDaniel/cc-web`（1.x）保持当前轻量单机版本并进入维护状态。

---

## 为什么采用独立仓库发布？

原 `cc-web` 1.x 采用单进程 Node.js + `detached` 子进程 + JSONL 文件轮询（`FileTailer`）的极简实现。这一设计适合快速上手，但也带来了几项在原架构上难以根治的固有局限：

1. **交互模型割裂**：每次对话以非交互子进程方式执行，难以与电脑本机终端实时双向并行，交互式权限审批与实时终端操作受限；
2. **传输层未实现零知识端到端加密**：服务端直接持有会话明文，跨公网远程协作场景下的隐私边界较弱；
3. **长驻资源与多端协同受限**：多会话并发时的内存回收、热/冷态切换以及跨设备分组/工作目录实时同步能力有限；
4. **前端渲染与多通道协同深度不足**：缺少原生级终端画布、虚拟键盘、行级 Diff、HTML/SVG 沙箱预览，以及全栈受控自动升级闭环。

为了彻底突破上述瓶颈，新一代 **CC-Web Dock** 采用了全新的四合一全栈一体化 Monorepo 架构（Shared / Agent / Hub / Web）与真实 POSIX PTY / tmux 宿主模型。由于运行时、存储结构与通信协议均已彻底重构，采用独立仓库发布可以避免覆盖破坏现有 `cc-web` 1.x 生产实例，并让新老版本清晰隔离、平滑过渡。

---

## 核心能力对比：cc-web 1.x vs CC-Web Dock

| 维度 | cc-web 1.x（原项目） | CC-Web Dock（新一代） |
|---|---|---|
| **核心地址** | `https://github.com/ZgDaniel/cc-web` | **[https://github.com/ZgDaniel/cc-web-dock](https://github.com/ZgDaniel/cc-web-dock)** |
| **底层架构与会话保活** | 单体 Node.js + detached 子进程 + 文件 tail，与本地终端割裂 | 真实 POSIX PTY / tmux 宿主 + 四合一全栈架构；电脑终端与手机/桌面浏览器双端实时并行，服务重启活跃对话不断线 |
| **传输安全** | Web 密码登录 + 反向代理 HTTPS | 零知识 Hub 中继 + **AES-256-GCM 端到端加密配对**，密钥不经过服务端 |
| **资源占用与多端同步** | 常规会话存储，缺热/冷状态按需休眠 | 热/冷会话一键休眠释放内存、发消息原位唤醒无损回填历史、跨设备分组与目录实时同步、并发内存护栏 |
| **工作台与内容渲染** | 基础浅色聊天界面 | 双栏工作台 + **4 套主题**、上下文窗口水位胶囊、代码语法高亮与行级 Diff、**HTML/SVG 沙箱实时预览**、Subagent 卡片 |
| **交互终端与权限审批** | 受限于非交互 CLI 输出解析 | 原生级权限审批卡片 + **Canvas 实时终端** + 三模虚拟键盘 |
| **多 API 渠道与 IM 协同** | 单向 Webhook 通知、固定模板配置 | 多 API 渠道管理与会话内原地切换、**飞书 / Telegram 网页可视化配置与双向绑定**、PWA 后台推送 |
| **版本更新与运维** | 仅检查远端版本号，需手工拉取重启 | 全栈「检查更新与自动升级」闭环：Agent 受控一键升级（含冒烟预检与失败自动回滚）+ 服务端一键原子更新脚本 |

---

## 新部署与迁移指引

> [!WARNING]
> **切勿在旧版 `cc-web` 目录内直接 `git pull` 或覆盖安装 `cc-web-dock`**。两者架构、依赖栈与运行时数据格式互不兼容，请在独立目录全新部署。

### 1. 新部署用户

直接前往新仓库按说明部署即可：

- 仓库主页：https://github.com/ZgDaniel/cc-web-dock
- 完整安装与部署文档：https://github.com/ZgDaniel/cc-web-dock#readme

### 2. 从 `cc-web` 1.x 平滑迁移

1. **保留现有实例不断服**：迁移期间无需立即停止正在运行的 `cc-web` 1.x 服务，避免影响当前工作流；
2. **独立目录部署 `CC-Web Dock`**：按照 https://github.com/ZgDaniel/cc-web-dock 的 README 在全新目录和独立端口部署 Hub / Agent / Web；
3. **本机 CLI 会话与代码目录无需搬迁**：原有本机工作目录以及 Claude Code / Antigravity 等 CLI 自身的历史会话文件保持原样，可直接在 `CC-Web Dock` 中接入使用；
4. **重新配置通道与通知**：在 `CC-Web Dock` 网页设置界面中录入你的多 API 渠道配置，并按需可视化配置飞书 / Telegram 绑定与 PWA 推送；
5. **完成切换**：确认新工作台与双端配对稳定运行后，即可按需停用旧版 `cc-web` 1.x，或将其保留作为应急轻量备用入口。

---

## Brief English Summary

`v2.0.0` marks the release of **CC-Web Dock** (`https://github.com/ZgDaniel/cc-web-dock`), the ground-up rewritten next-generation successor to `cc-web`.

- **Why a new repository**: `CC-Web Dock` replaces the single-process detached-subprocess model with a unified 4-in-1 full-stack architecture built on real POSIX PTY / tmux hosting, zero-knowledge Hub + AES-256-GCM end-to-end encryption, hot/cold session hibernation with lossless wake-up, cross-device sync, a dual-pane 4-theme workbench (syntax highlighting, line-level diff, sandboxed HTML/SVG preview, subagent cards, native permission approval, Canvas live terminal + 3-mode virtual keyboard), in-session API channel switching, Feishu/Telegram web setup & PWA push, and a controlled full-stack auto-upgrade loop with smoke tests and rollback.
- **How to upgrade**: Do **not** overwrite an existing `cc-web` 1.x directory in place. Perform a clean deployment in a separate directory following https://github.com/ZgDaniel/cc-web-dock#readme, then cut over once verified. `ZgDaniel/cc-web` 1.x remains in maintenance mode for users who specifically want the minimal legacy edition.
