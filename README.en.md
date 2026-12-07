# CC-Web

A lightweight browser interface for Claude Code, Codex, and Antigravity (agy), designed to keep each agent close to its native CLI workflow while sharing the same web shell.

![Node.js](https://img.shields.io/badge/Node.js-22+-339933?logo=node.js&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-blue)

[中文 README](./README.md) | [v2.0.0 Upgrade Guide](./UPGRADE.md) | [Changelog](./CHANGELOG.md)

> [!IMPORTANT]
> **v2.0.0 Major Upgrade Notice: Meet the Next-Generation Successor — [CC-Web Dock](https://github.com/ZgDaniel/cc-web-dock)!**
>
> The `v2.0.0` major evolution has been released as an independent, ground-up rewritten repository: **[CC-Web Dock](https://github.com/ZgDaniel/cc-web-dock)** (`https://github.com/ZgDaniel/cc-web-dock`). It resolves the inherent architectural limitations of `cc-web` 1.x and delivers a substantially upgraded experience:
>
> - **Resilient Sessions & True Dual-End Parallelism**: Real POSIX PTY / tmux hosting in a unified 4-in-1 full-stack architecture lets desktop terminals and mobile/desktop browsers run in parallel, keeping active conversations alive across service restarts.
> - **End-to-End Encrypted Transport**: Zero-knowledge Hub relay with AES-256-GCM E2EE pairing — encryption keys never pass through the relay server.
> - **Hot/Cold Hibernation & Cross-Device Sync**: One-click session hibernation to reclaim memory, instant in-place wake-up with lossless history replay, real-time cross-device groups & directories sync, and concurrency memory guardrails.
> - **Upgraded Workbench & Live Terminal**: Dual-pane workbench with 4 themes, context window watermark capsule, syntax highlighting & line-level diff, sandboxed HTML/SVG live preview, Subagent cards, native permission approval cards, and a Canvas live terminal with a 3-mode virtual keyboard.
> - **Multi-Channel Collaboration & Automated Updates**: Multi-provider API channel management with in-session switching, web UI setup for Feishu / Telegram & PWA push notifications, plus a full-stack update check and controlled auto-upgrade loop (with smoke pre-checks, automatic rollback, and atomic server update scripts).
>
> **Both new deployments and existing `cc-web` users are strongly recommended to deploy or migrate via [ZgDaniel/cc-web-dock](https://github.com/ZgDaniel/cc-web-dock).** Because `v2.0.0` is an architectural rewrite, do not overwrite an existing `cc-web` 1.x directory in place (see [UPGRADE.md](./UPGRADE.md)). This `cc-web` 1.x repository remains available in maintenance mode for users who specifically prefer the lightweight single-process legacy edition.

## Screenshots

<p align="center">
  <img src="https://github.com/user-attachments/assets/ae974fcd-b6a7-4bdf-8553-bfcf2e7038a4" alt="Screenshot 1" width="30%" />
  <img src="https://github.com/user-attachments/assets/eb0291c1-2b38-4379-9a07-8eecc6c87d8f" alt="Screenshot 2" width="30%" />
  <img src="https://github.com/user-attachments/assets/09cec007-a949-44cf-9f2a-88c1eda60082" alt="Screenshot 3" width="30%" />
</p>

## Features

- **Lightweight runtime**: low backend overhead, browser-based control panel.
- **Multi-agent sessions**: create Claude, Codex, or Antigravity (agy) sessions on the same backend core.
- **Antigravity (agy) support**: Gemini-native protocol with fully independent API config (`config/agy.json`, editable in the settings panel, auto-initialized from the first Gemini template on first use).
- **Agent-isolated views**: switching agents only shows that agent's sessions, recent state, settings, and import entry points.
- **Agent-specific settings**: Claude keeps template-based model config; Codex has its own path, default model, mode, and search settings.
- **Multi-session management**: create, switch, rename, and delete sessions; deleting a session also removes the local Claude history record.
- **Local history import**: import Claude history from `~/.claude/projects/` and Codex rollout history from `~/.codex/sessions/`.
- **Session resume**: context continuity via `--resume`; you can also reattach via SSH + `tmux attach -t claude` when needed.
- **Background task support**: Claude processes continue after browser disconnect and notify you on completion.
- **Multi-channel notifications**: PushPlus / Telegram / ServerChan / Feishu bot / QQ (Qmsg), configurable in Web UI.
- **Process persistence**: detached subprocess + PID files; running tasks survive service restarts.
- **Multi-API switching**: configure multiple API profiles and switch between them instantly from the UI.
- **Developer config**: save SSH host info (key/password auth) and GitHub tokens for quick remote host management and repository operations via `/ssh` and `/github` commands.
- **Password-based auth**: initial password generation, forced first-login reset, and password change in Web UI.

## Requirements

- **Node.js** >= 18
- **Claude Code CLI** and/or **Codex CLI** installed and configured

```bash
npm install -g @anthropic-ai/claude-code
npm install -g @openai/codex
```

- **Antigravity CLI** (optional, only if you use the agy agent)

```bash
npm i -g @google-antigravity/cli
```

## Quick Start

### Linux / macOS

```bash
git clone https://github.com/ZgDaniel/cc-web.git
cd cc-web
npm install
cp .env.example .env    # optional; if omitted, an initial password is auto-generated
npm start
```

### Windows

```cmd
git clone https://github.com/ZgDaniel/cc-web.git
cd cc-web
npm install
copy .env.example .env  & REM optional
```

Then run `start.bat`, or start manually with `node server.js`.

After startup, open `http://localhost:8002` and sign in with your password.

## Configuration

### Environment Variables (.env)

| Variable | Required | Default | Description |
|------|:---:|--------|------|
| `CC_WEB_PASSWORD` | No | Auto-generated | Web login password (migrated into `config/auth.json` on first start) |
| `PORT` | No | `8002` | Service port |
| `CLAUDE_PATH` | No | `claude` | Executable path to Claude CLI |
| `CODEX_PATH` | No | `codex` | Executable path to Codex CLI |
| `AGY_PATH` | No | `~/.local/bin/agy` | Executable path to Antigravity CLI |
| `PUSHPLUS_TOKEN` | No | - | PushPlus token (migrated into notification config on first start) |

### Notification Configuration

Open the **Settings (⚙)** button in the sidebar to configure notifications in Web UI.

| Channel | Required Fields | How to Get |
|---------|---------|---------|
| **PushPlus** | Token | Register at [pushplus.plus](https://www.pushplus.plus/) |
| **Telegram** | Bot Token + Chat ID | Create bot via [@BotFather](https://t.me/BotFather) |
| **ServerChan** | SendKey | Register at [sct.ftqq.com](https://sct.ftqq.com/) |
| **Feishu Bot** | Webhook URL | Feishu group → Settings → Group Bot |
| **QQ (Qmsg)** | Qmsg Key | Obtain from [qmsg.zendee.cn](https://qmsg.zendee.cn/) |

Settings are stored in `config/notify.json`. Tokens are masked in UI display.

### Password Management

Passwords are stored in `config/auth.json` and support generation + UI updates:

- **First startup** (no password in `.env` and no `auth.json`): auto-generates a random 12-character password, prints it to console, and requires password reset on first login.
- **Migration from `.env`**: if `CC_WEB_PASSWORD` is already set, it is migrated to `auth.json` automatically at startup.
- **Change password in UI**: Settings panel → Change Password (requires current password).
- **Password policy**: at least 8 characters, with at least 2 of these categories: uppercase, lowercase, number, special character.
- **After password change**: all existing logged-in sessions are invalidated.

## Project Structure

```text
cc-web/
├── server.js              # Node.js backend (HTTP + WebSocket + process management + notifications)
├── lib/
│   ├── agent-runtime.js    # Claude / Codex / Antigravity runtime adapter
│   ├── auth.js             # scrypt password hashing & token digest persistence
│   ├── client-ip.js        # Client IP resolution (anti-XFF spoofing)
│   ├── codex-rollouts.js   # Codex rollout history parser
│   ├── config-store.js     # Config mtime cache, 0600 atomic write & secret masking
│   ├── context-usage.js    # Context window watermark estimation & window resolver
│   ├── fs-utils.js         # Atomic file writes & path containment helpers
│   └── session-store.js    # In-memory session metadata index
├── public/
│   ├── index.html          # UI structure
│   ├── theme-init.js       # CSP-compliant initial theme script
│   ├── app.js              # Frontend logic (WebSocket, UI interactions)
│   ├── style.css           # Styles
│   ├── sw.js               # Service Worker (mobile notifications)
│   └── claude.png / codex.png / gemini.svg  # Agent avatars
├── config/
│   ├── codex.json          # Codex isolated config (generated at runtime)
│   ├── agy.json            # Antigravity API config (generated at runtime, auto-initialized)
│   ├── notify.json         # Notification channel config (generated at runtime)
│   └── auth.json           # Auth config (generated at runtime)
├── sessions/               # Chat history JSON files (generated at runtime)
├── logs/                   # Process lifecycle logs (generated at runtime)
├── scripts/
│   ├── regression.js       # Isolated end-to-end regression suite
│   ├── mocks/              # Mock CLIs for regression testing
│   └── tests/              # Unit tests for core modules (node --test)
├── .env.example            # Environment variable template
├── start.bat               # Windows startup script
├── .gitignore
├── package.json
└── README.md
```

## Architecture

### Process Model

```text
Browser ←WebSocket→ Node.js (server.js) ←file I/O→ Claude / Codex / Antigravity CLI (detached)
```

- Each user message spawns a Claude, Codex, or Antigravity subprocess depending on the session agent.
- Subprocesses use `detached: true` + `proc.unref()` and run independently from Node.js lifecycle.
- stdin/stdout/stderr are bridged via files in `sessions/{id}-run/`.
- PID is persisted to disk and recovered after service restart (`recoverProcesses()`).
- `FileTailer` streams file updates to frontend in real time.

### Background Task Flow

1. User sends a message → spawn Claude subprocess.
2. User closes browser → subprocess keeps running.
3. Process completes → PID monitor detects exit.
4. Completion notification is sent.
5. User reconnects → completed response is synced.

### Process Logs

`logs/process.log` uses JSONL format with automatic 2MB rotation.

| Event | Description |
|------|------|
| `process_spawn` | Process created (PID, mode, model) |
| `process_complete` | Process finished (exit code, duration, cost) |
| `ws_connect` / `ws_disconnect` | Client connected/disconnected |
| `ws_resume_attach` | Client reconnected to running process |
| `recovery_alive` / `recovery_dead` | Process recovery during service restart |
| `heartbeat` | Active process snapshot every 60 seconds |

View logs:

```bash
tail -f logs/process.log | jq .
```

## Production Deployment

### systemd Service

Create `/etc/systemd/system/cc-web.service`:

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
# Important: only stop Node.js process, not Claude child processes
KillMode=process

[Install]
WantedBy=multi-user.target
```

`KillMode=process` is important. It ensures systemd restart only stops Node.js, while Claude subprocesses continue and are reattached after recovery.

```bash
sudo systemctl enable cc-web
sudo systemctl start cc-web
```

### Nginx Reverse Proxy

```nginx
server {
    listen 443 ssl;
    server_name your-domain.com;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8002;
        proxy_http_version 1.1;

        # WebSocket support
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;

        # Critical: scrub client-forged XFF (overwrite, not append)
        # Otherwise attackers can inject forged entries into the XFF chain
        proxy_set_header X-Forwarded-For $remote_addr;

        # Long-running tasks may take time
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

**Behind a reverse proxy, you must declare the proxy as trusted.** CC-Web defaults to ignoring `X-Forwarded-For` entirely and uses the raw socket remote address (this prevents XFF spoofing from bypassing IP bans). Once you put Nginx in front, every request appears to come from `127.0.0.1`. You need to tell CC-Web to trust the proxy via `.env` or your systemd unit:

```bash
CC_WEB_TRUSTED_PROXIES="127.0.0.1,::1"
```

When the socket remote is on the trusted list, CC-Web walks the XFF chain from right to left, skips trusted proxies, and picks the first untrusted IP as the real client (used for IP-ban counters). See [docs/CONFIG.md](./docs/CONFIG.md) for details.

### Windows Deployment

Use this mode when running CC-Web on a personal PC and controlling Claude / Codex from mobile.

Start with `start.bat`, or run manually:

```cmd
cd cc-web
npm install
node server.js
```

**LAN access** (same Wi-Fi):
- For security, CC-Web listens on `127.0.0.1` by default. Prefer exposing it through a reverse proxy such as Nginx, or through Tailscale / Cloudflare Tunnel, with firewall rules limiting who can connect.
- If LAN access is required, change the bind address from `127.0.0.1` to `0.0.0.0` (for example, add `HOST=0.0.0.0` and make the startup code read it), then open `http://<your-lan-ip>:8002`.

**Remote access**:
- Recommended: [Tailscale](https://tailscale.com/) for secure private networking.
- Alternative: [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) (requires domain setup).

## Release Notes

- **v1.3.0**
  - **Developer settings**: SSH host management (key/password auth) with `/ssh` command; GitHub token & repo management with `/github` command
  - **Unified settings panel**: Claude and Codex API configs now in one panel
  - **Local config templates**: read/snapshot/restore local API config with "本地配置" template
  - **New session redesign**: local/remote task selection, pinned directories, SSH remote host connection

- **v1.2.10**
  - Implemented `/init` behavior aligned with native Claude Code and Codex CLI

- **v1.2.8**
  - **Dual-agent (Codex)**: create Claude or Codex sessions on the same backend; agent-isolated sidebar, settings, and import
  - **Image upload**: drag, paste, or attach images in both Claude and Codex sessions; client-side WebP compression, 7-day server cache, up to 4 images per message
  - **Session loading**: loading overlay, hot session cache (4 slots, strong/weak hit), fix for streaming content disappearing on tab switch
  - **Theme system**: full theme engine with CoolVibe Light, washi, and editorial variants; theme picker moved to sub-page
  - **Mobile UX**: swipe-to-open/close sidebar, running-state badge replaces cwd label, button sizing fixes
  - **Backend refactor**: spawn spec + event parsing extracted to `lib/agent-runtime.js`; isolated regression script `npm run regression`

- **v1.2.2**
  - Aligned context compression with Claude Code native behavior: `/compact` is now actually sent to CLI instead of doing a local pseudo-reset.
  - Added automatic overflow recovery: when `Request too large (max 20MB)` occurs, CC-Web runs `/compact` and replays the failed prompt automatically.
  - Added retry guard: if context is still too large after compacting, CC-Web stops auto-retry and asks for a narrower prompt range.
- **v1.2.1**
  - Fixed missing `AskUserQuestion` options in Web UI by preserving structured tool input in backend and rendering question/option cards on frontend.
  - Added option-to-input shortcut: click an option to append it into the input box for quick confirmation.
- **v1.2**
  - Fixed layout overflow caused by long code blocks in messages. The page no longer stretches horizontally; code blocks scroll within the block.
  - Improved mobile input behavior: Enter inserts newline by default, and sending is done via the send button.
- **v1.1**
  - Added compatibility improvements for Claude Code CLI on Windows.

## Notes

- Claude support is still the more mature path, while Codex now supports isolated sessions, resume, import, background execution, and local cleanup.
