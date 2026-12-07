# CC-Web

Claude Code / Codex / Antigravity(agy) 轻量级 Web 远程工具 — 在浏览器中与本机 CLI Agent 交互。

![Node.js](https://img.shields.io/badge/Node.js-22+-339933?logo=node.js&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-blue)

[English README](./README.en.md) | [v2.0.0 升级指南](./UPGRADE.md) | [更新日志](./CHANGELOG.md)

> [!IMPORTANT]
> **v2.0.0 重大升级公告：全新一代继任项目 [CC-Web Dock](https://github.com/ZgDaniel/cc-web-dock) 已正式发布！**
>
> `v2.0.0` 重大更新已作为全新一代项目 **[CC-Web Dock](https://github.com/ZgDaniel/cc-web-dock)**（`https://github.com/ZgDaniel/cc-web-dock`）独立发布，彻底解决了原 `cc-web` 1.x 的架构固有缺陷，使用体验大幅提升：
>
> - **会话保活与双端实时并行**：基于真实 POSIX PTY / tmux 宿主与四合一全栈架构，电脑终端与手机/桌面浏览器双端实时并行，服务重启活跃对话不断线；
> - **端到端加密安全传输**：零知识 Hub 中继 + AES-256-GCM 端到端加密配对，密钥不经过服务端；
> - **热/冷会话与跨设备同步**：一键休眠释放内存、发消息原位唤醒无损回填历史、跨设备分组与目录实时同步、并发内存护栏；
> - **全面升级的交互与终端体验**：双栏工作台 + 4 套主题、上下文窗口水位胶囊、代码高亮与行级 Diff、HTML/SVG 沙箱实时预览、Subagent 卡片、原生级权限审批卡片与 Canvas 实时终端 + 三模虚拟键盘；
> - **多通道协同与全栈自动升级**：多 API 渠道管理与会话内原地切换、飞书 / Telegram 网页可视化配置与绑定、PWA 后台推送，以及全栈检查更新与受控自动升级闭环（含冒烟预检、失败自动回滚与原子更新脚本）。
>
> **强烈推荐新部署用户与老用户升级直接前往 [ZgDaniel/cc-web-dock](https://github.com/ZgDaniel/cc-web-dock) 全新部署或迁移**（由于底层架构重写，不建议直接在旧版 `cc-web` 目录原地覆盖升级，详见 [UPGRADE.md](./UPGRADE.md)）。原 `cc-web` 1.x 将保持当前轻量独立版本进入维护状态。

Vibe产物，readme比较絮叨，建议直接丢给CC，拷打一番就好。

## 一键部署：claude

**推荐使用新一代 [CC-Web Dock](https://github.com/ZgDaniel/cc-web-dock)（v2.0.0 重构继任版，体验全面升级）：**
```
https://github.com/ZgDaniel/cc-web-dock 给我装！
```

> 如明确需要保留旧版 `cc-web` 1.x 单机轻量版，仍可参考下方历史入口：
```
https://github.com/ZgDaniel/cc-web 给我装！
```


<p align="center">
  <img src="https://github.com/user-attachments/assets/ae974fcd-b6a7-4bdf-8553-bfcf2e7038a4" alt="截图1" width="30%" />
  <img src="https://github.com/user-attachments/assets/eb0291c1-2b38-4379-9a07-8eecc6c87d8f" alt="截图2" width="30%" />
  <img src="https://github.com/user-attachments/assets/09cec007-a949-44cf-9f2a-88c1eda60082" alt="截图3" width="30%" />
</p>


## 功能特性

- **超轻量** — 后端性能占用少，前端通过 web 访问
- **多会话管理** — 创建、切换、重命名、删除会话，删除时同步清除本地 Claude 历史记录
- **本地历史导入** — Claude 可导入 `~/.claude/projects/` 会话；Codex 可导入 `~/.codex/sessions/` rollout 历史
- **后台任务** — 关闭浏览器后 Claude 进程继续运行，完成后推送通知，支持 PushPlus / Telegram / Server酱 / 飞书机器人 / QQ（Qmsg）
- **多 API 切换** — 可配置多个 API 方案，一键切换，即时生效
- **三 Agent 支持** — Claude / Codex / Antigravity(agy) 并列可选；Antigravity 走 Gemini 原生协议，API 配置独立（`config/agy.json`，设置面板可视化编辑，首次自动从模板初始化）
- **开发者配置** — 可保存主机SSH信息、github token，实现快速管理远程主机、管理github仓库

## 前提条件

- **Node.js** >= 18
- **Claude Code CLI** 或 **Codex CLI** 已安装并配置
  ```bash
  npm install -g @anthropic-ai/claude-code
  npm install -g @openai/codex
  ```
- **Antigravity CLI**（可选，需要用 agy Agent 时安装）
  ```bash
  npm i -g @google-antigravity/cli
  ```

## 快速开始

### Linux / macOS

```bash
git clone https://github.com/ZgDaniel/cc-web.git
cd cc-web
npm install
cp .env.example .env    # 可选，不设密码则首次启动自动生成
npm start
```

### Windows

```cmd
git clone https://github.com/ZgDaniel/cc-web.git
cd cc-web
npm install
copy .env.example .env  & REM 可选
```
然后双击 `start.bat`，或在终端运行 `node server.js`。

---

启动后访问 `http://localhost:8002`，输入密码即可使用。

## 配置

### 环境变量 (.env)

| 变量 | 必填 | 默认值 | 说明 |
|------|:---:|--------|------|
| `CC_WEB_PASSWORD` | 否 | 自动生成 | Web 登录密码（首次启动自动迁移到 `config/auth.json`） |
| `PORT` | 否 | `8002` | 服务监听端口 |
| `CLAUDE_PATH` | 否 | `claude` | Claude CLI 可执行文件路径 |
| `CODEX_PATH` | 否 | `codex` | Codex CLI 可执行文件路径 |
| `AGY_PATH` | 否 | `~/.local/bin/agy` | Antigravity CLI 可执行文件路径 |
| `CC_WEB_CONFIG_DIR` | 否 | `./config` | 配置目录覆写（主要供隔离测试使用） |
| `CC_WEB_SESSIONS_DIR` | 否 | `./sessions` | 会话目录覆写（主要供隔离测试使用） |
| `CC_WEB_LOGS_DIR` | 否 | `./logs` | 日志目录覆写（主要供隔离测试使用） |
| `PUSHPLUS_TOKEN` | 否 | - | PushPlus Token（首次启动自动迁移到通知配置） |

### 通知配置

点击侧边栏底部的 **⚙ 设置按钮**，在 Web UI 中可视化配置推送通知：

| 通知方式 | 所需配置 | 获取方式 |
|---------|---------|---------|
| **PushPlus**（微信推送） | Token | [pushplus.plus](https://www.pushplus.plus/) 注册获取 |
| **Telegram** | Bot Token + Chat ID | [@BotFather](https://t.me/BotFather) 创建机器人 |
| **Server酱** | SendKey | [sct.ftqq.com](https://sct.ftqq.com/) 注册获取 |
| **飞书机器人** | Webhook URL | 飞书群 → 设置 → 群机器人 → 添加自定义机器人 |
| **QQ（Qmsg）** | Qmsg Key | [qmsg.zendee.cn](https://qmsg.zendee.cn/) 登录后获取，需添加接收 QQ 号 |

配置保存在 `config/notify.json`，Token 在 UI 中脱敏显示（仅显示前4后4位）。

### 密码管理

密码存储在 `config/auth.json`，支持自动生成与 Web UI 修改：

- **首次启动**（无 `.env` 密码、无 `auth.json`）：自动生成 12 位随机密码，打印到控制台，首次登录强制修改
- **从 `.env` 迁移**：如已在 `.env` 设置 `CC_WEB_PASSWORD`，启动时自动迁移到 `auth.json`，无需改密
- **Web UI 修改**：设置面板 → 修改密码（需输入当前密码）
- **密码要求**：≥ 8 位，包含大写/小写/数字/特殊字符中的至少 2 种
- **改密后**：所有已登录会话失效，需重新认证

## 项目结构

```
cc-web/
├── server.js              # Node.js 后端（HTTP + WebSocket + 进程管理 + 通知）
├── lib/
│   ├── agent-runtime.js    # Claude / Codex / Antigravity 运行时适配层
│   ├── auth.js             # scrypt 密码哈希与 token 指纹持久化
│   ├── client-ip.js        # 客户端 IP 解析（防 XFF 伪造）
│   ├── codex-rollouts.js   # Codex rollout 历史解析
│   ├── config-store.js     # 配置文件缓存、0600 原子写与脱敏合并
│   ├── context-usage.js    # 三端上下文窗口水位估算与窗口解析
│   ├── fs-utils.js         # 原子写与路径安全工具
│   └── session-store.js    # 会话元数据内存索引
├── public/
│   ├── index.html          # 页面结构
│   ├── theme-init.js       # 首屏主题同步初始化（CSP 合规外置）
│   ├── app.js              # 前端逻辑（WebSocket 通信、UI 交互）
│   ├── style.css           # 样式（三套浅色主题）
│   ├── sw.js               # Service Worker（移动端推送通知）
│   └── claude.png / codex.png / gemini.svg  # 三端助手头像
├── config/
│   ├── codex.json          # Codex 独立配置（运行时生成）
│   ├── agy.json            # Antigravity 专属 API 配置（运行时生成，首次自动初始化）
│   ├── notify.json         # 通知渠道配置（运行时生成）
│   └── auth.json           # 密码配置（运行时生成）
├── sessions/               # 对话历史 JSON 文件（运行时生成）
├── logs/                   # 进程生命周期日志（运行时生成）
├── scripts/
│   ├── regression.js       # 隔离式端到端回归脚本
│   ├── mocks/              # 回归用 mock CLI（Claude / Codex / Antigravity）
│   └── tests/              # 核心模块单元测试（node --test）
├── .env.example            # 环境变量模板
├── start.bat               # Windows 一键启动脚本
├── .gitignore
├── package.json
└── README.md
```

## 架构设计

### 进程模型

```
浏览器 ←WebSocket→ Node.js (server.js) ←文件I/O→ Claude / Codex / Antigravity CLI (detached)
```

- 每条用户消息会根据当前会话 Agent，spawn Claude、Codex 或 Antigravity 子进程
- 进程使用 `detached: true` + `proc.unref()`，独立于 Node.js 生命周期
- stdin/stdout/stderr 通过文件传递（`sessions/{id}-run/`），不使用 pipe
- PID 持久化到文件，服务重启后自动恢复（`recoverProcesses()`）
- 使用 `FileTailer` 实时监听输出文件变化，流式推送给前端
- 三个 Agent 的 spawn spec 与事件解析由 `lib/agent-runtime.js` 统一管理

### 后台任务流程

1. 用户发送消息 → spawn Claude 进程
2. 用户关闭浏览器 → 进程继续运行（detached）
3. 进程完成 → PID 监控检测到退出
4. 发送推送通知（PushPlus/Telegram/...）
5. 用户重新打开 → 自动同步完成的回复

### 进程日志

日志文件 `logs/process.log`（JSONL 格式，自动轮转 2MB），记录完整的进程生命周期：

| 事件 | 说明 |
|------|------|
| `process_spawn` | 进程创建（PID、模式、模型） |
| `process_complete` | 进程完成（退出码、耗时、费用） |
| `ws_connect` / `ws_disconnect` | 客户端连接/断开 |
| `ws_resume_attach` | 客户端重连并挂载到运行中的进程 |
| `recovery_alive` / `recovery_dead` | 服务重启时恢复进程 |
| `heartbeat` | 每 60 秒活跃进程状态快照 |

查看日志：
```bash
tail -f logs/process.log | jq .
```

## 生产部署

### systemd 服务

创建 `/etc/systemd/system/cc-web.service`：

```ini
[Unit]
Description=CC-Web - Claude Code Web Chat UI
After=network.target

[Service]
Type=simple
User=your-user
WorkingDirectory=/path/to/cc-web
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=5
# 重要：只杀 Node.js 进程，不杀 Claude 子进程
KillMode=process

[Install]
WantedBy=multi-user.target
```

> **`KillMode=process` 非常重要**：确保 systemd 重启服务时只杀 Node.js 进程，Claude 子进程继续运行，服务恢复后自动重新挂载。

```bash
sudo systemctl enable cc-web
sudo systemctl start cc-web
```

### Nginx 反向代理

```nginx
server {
    listen 443 ssl;
    server_name your-domain.com;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8002;
        proxy_http_version 1.1;

        # WebSocket 支持
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;

        # 关键：清洗客户端伪造的 XFF（覆盖而不是 append）
        # 否则攻击者可向 XFF 链注入伪造项绕过 IP 封禁
        proxy_set_header X-Forwarded-For $remote_addr;

        # 长连接超时（Claude 任务可能运行较久）
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

**反代后必须配置可信代理**：cc-web 默认完全不信任 `X-Forwarded-For`，直接使用 socket 真实远端地址（防 XFF 伪造绕过 IP 封禁）。通过 Nginx 反代后，所有请求对 cc-web 来说都来自 `127.0.0.1`，需要在 `.env` 或 systemd unit 中告诉 cc-web 信任 Nginx：

```bash
CC_WEB_TRUSTED_PROXIES="127.0.0.1,::1"
```

配置后，当 socket 远端在可信列表内时，cc-web 才会从 XFF 链「从右往左跳过可信代理，取第一个非可信 IP」作为真实客户端 IP（用于 IP 封禁计数）。详见 [docs/CONFIG.md "客户端 IP 解析"](./docs/CONFIG.md#客户端-ip-解析防-x-forwarded-for-伪造)。

### Windows 部署

适用于在个人电脑上运行 CC-Web，通过手机远程控制 Claude Code。

**启动方式**：双击 `start.bat`，或在终端运行：
```cmd
cd cc-web
npm install
node server.js
```

**局域网访问**（手机和电脑在同一 WiFi）：
- 出于安全考虑，CC-Web 默认只监听 `127.0.0.1`，推荐通过 Nginx 等反向代理、Tailscale 或 Cloudflare Tunnel 暴露访问入口，并配合防火墙限制来源。
- 确需在局域网内使用，可将服务监听地址从 `127.0.0.1` 改为 `0.0.0.0`（例如增加 `HOST=0.0.0.0` 配置并让启动代码读取该变量），再通过 `http://电脑局域网IP:8002` 访问。

**远程访问**（外出时用手机控制家里电脑）：
- 推荐使用 [Tailscale](https://tailscale.com/) — 电脑和手机各安装一个，自动组网，免费够用
- 或使用 [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)（需域名）


## 更新记录

查看 [CHANGELOG.md](./CHANGELOG.md)

## 致谢

- 本项目得到 [@carroxaitech](https://github.com/carroxaitech)、[@YoungHong1992](https://github.com/YoungHong1992)的悉心指导，得到[@123aliez](https://github.com/123aliez)的算力支持，[@lytxsy](https://github.com/lytxsy)的深度测试，受益良多
- 项目亦得到[linux.do](https://linux.do)启发
