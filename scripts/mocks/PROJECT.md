# scripts/mocks/ — 回归测试用 Mock CLI

模拟宿主机上的三大 Agent CLI 行为，通过环境变量 `CLAUDE_PATH` / `CODEX_PATH` / `AGY_PATH` 注入给隔离测试服务端，使回归测试离线、确定且无真实 API 消耗。

## 文件清单

| 文件 | 模拟目标 | 覆盖场景 |
|---|---|---|
| `mock-claude.js` | Claude Code CLI | `stream-json` 输出、多步工具调用、子代理 sidechain、`result.modelUsage` 1M 窗口、`--settings` 隔离、`/compact` 边界事件、上下文超限自动重试、`/goal`、图片 `stream-json` stdin |
| `mock-codex.js` | Codex CLI | `exec --json` / `resume`、rollout JSONL 写入（`last_token_usage` + `model_context_window`）、`-s read-only` 顺序校验、`/compact`、上下文超限自动重试、`/init` |
| `mock-agy.js` | Antigravity (`agy`) CLI | Gemini 环境变量与 `--settings` 校验、流式 `step_update` 工具与防归零水位、`checkpoint` 压缩、图片 `--add-dir`、exit 0 + stderr 错误陷阱、`/init` |

## 约束

- 所有 mock 文件需保留可执行权限（`chmod +x`）和 `#!/usr/bin/env node` shebang。
- 仅用于 `scripts/regression.js`，生产运行时不会加载。
