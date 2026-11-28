# scripts/tests/ — 核心模块单元测试

基于 Node.js 内置 `node:test` 与 `node:assert/strict` 编写的轻量单元测试，针对 `lib/` 下纯逻辑与文件系统边界做毫秒级验证。

## 文件清单

| 文件 | 覆盖模块 |
|---|---|
| `modules.test.js` | `lib/client-ip.js`、`lib/auth.js`、`lib/config-store.js`、`lib/session-store.js`、`lib/context-usage.js`、`lib/agent-runtime.js`、`lib/codex-rollouts.js`、`lib/fs-utils.js` |

## 运行方式

```bash
npm run test:unit
```

新增 `lib/` 模块或修复核心边界 bug 时，优先在此补充独立单测，再纳入 `npm run regression`。
