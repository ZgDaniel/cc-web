# scripts/ — 自动化验证脚本

提供零外部测试框架的完整自动化回归体系：每次运行均在系统临时目录启动隔离的 `server.js` 实例，绝不读写线上 `config/`、`sessions/`、`logs/`。

## 目录结构

| 路径 | 职责 |
|---|---|
| `regression.js` | 端到端隔离回归主脚本，覆盖鉴权/改密、三端 Agent 全链路、上下文水位、多端广播与 `attach_view`、心跳与断线补齐、XSS/CSP 防御、IP 解析与封禁、会话分组、原子写与进程组中断等 10 大模块 |
| `mocks/` | 回归专用 mock CLI 二进制集合（详见 [mocks/PROJECT.md](./mocks/PROJECT.md)） |
| `tests/` | Node 原生 `node --test` 核心模块单元测试集合（详见 [tests/PROJECT.md](./tests/PROJECT.md)） |

## 运行方式

```bash
npm run test:unit     # 仅运行 scripts/tests/*.test.js（秒级）
npm run regression    # 完整验证：模块单测 + 端到端隔离回归
```

> 运行环境需宿主机已安装 `sqlite3`（用于验证 Codex 本地 SQLite 清理逻辑）。
