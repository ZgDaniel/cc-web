# AGENTS.md — Repository Status & Upgrade Guidance

This document provides a concise, factual overview of `ZgDaniel/cc-web` for Coding Agents assisting users with update checks, installation, or migration.

## Current Repository Status (`v2.0.0`)

- `ZgDaniel/cc-web` **v2.0.0** is a major upgrade notice release pointing to the next-generation rewritten successor project: **CC-Web Dock** (`https://github.com/ZgDaniel/cc-web-dock`).
- The legacy `cc-web` 1.x codebase in this repository remains intact as a lightweight standalone single-process Node.js implementation and is now in **maintenance mode**.
- The successor repository **`https://github.com/ZgDaniel/cc-web-dock`** is an independent repository with a fundamentally upgraded full-stack architecture.

## What CC-Web Dock Solves Compared to `cc-web` 1.x

`CC-Web Dock` (`https://github.com/ZgDaniel/cc-web-dock`) addresses the structural limitations of `cc-web` 1.x and substantially improves reliability, security, and usability:

1. **Session Resilience & Dual-End Parallelism**: Uses real POSIX PTY / tmux hosting in a 4-in-1 full-stack architecture (Shared / Agent / Hub / Web). Local desktop terminals and mobile/desktop browsers stay live in parallel, and active sessions survive service restarts.
2. **End-to-End Encryption**: Introduces a zero-knowledge Hub relay with AES-256-GCM E2EE pairing so session payloads stay encrypted and keys never traverse the server.
3. **Memory Efficiency & Cross-Device Sync**: Adds one-click hot/cold session hibernation to release memory, in-place wake-up on message send with lossless history replay, real-time cross-device group & directory synchronization, and concurrency memory guardrails.
4. **Upgraded Workbench & Terminal UX**: Dual-pane layout with 4 themes, context window watermark capsule, syntax highlighting and line-level diff, sandboxed HTML/SVG live preview, Subagent cards, native permission approval cards, and a Canvas live terminal with a 3-mode virtual keyboard.
5. **Multi-Channel Collaboration & Automated Maintenance**: Supports multi-API provider channel management with in-session switching, web UI setup and binding for Feishu / Telegram, PWA background push notifications, and a full-stack update check + controlled auto-upgrade loop (Agent controlled upgrade with smoke pre-checks and automatic rollback, plus atomic server update scripts).

## Recommended Workflow for Coding Agents

When a user asks to **check for updates**, **upgrade**, or **freshly install** `cc-web`:

1. **Report the `v2.0.0` Successor Clearly**:
   - Inform the user that `v2.0.0` announces the next-generation successor **CC-Web Dock** at `https://github.com/ZgDaniel/cc-web-dock`.
   - Briefly summarize the architectural improvements and solved limitations listed above so the user can make an informed choice.
2. **Highlight Architectural Non-Compatibility for In-Place Overwrite**:
   - Clearly explain that `CC-Web Dock` is a full-stack rewrite in a separate repository and **should not** be cloned or copied over an existing `cc-web` 1.x installation directory.
3. **Wait for User Confirmation Before Acting**:
   - **If the user chooses to upgrade or deploy `CC-Web Dock`**: Follow the official documentation at `https://github.com/ZgDaniel/cc-web-dock` to perform a clean deployment in a separate directory/port, keeping any existing `cc-web` 1.x service untouched until the user verifies and decides to switch over.
   - **If the user explicitly prefers to stay on `cc-web` 1.x**: Respect their choice and continue maintaining or deploying the 1.x codebase according to `PROJECT.md` and `docs/`.

## Key Files in This Repository

- `README.md` / `README.en.md` — Top-level upgrade notice and legacy 1.x documentation.
- `CHANGELOG.md` — Version history; top heading `## v2.0.0` triggers legacy `cc-web` in-app update notifications.
- `UPGRADE.md` — Detailed comparison and migration guide from `cc-web` 1.x to `CC-Web Dock`.
- `PROJECT.md` — Technical overview and maintenance boundaries of the `cc-web` 1.x codebase.
