# lib/ — 后端核心模块

无构建、零额外依赖（仅用 Node.js 标准库）的后端功能子模块，全部采用工厂函数或纯函数导出，由根目录 `server.js` 装配调用，并可由 `scripts/tests/modules.test.js` 独立单测。

## 模块清单

| 文件 | 职责 | 关键导出 |
|---|---|---|
| `agent-runtime.js` | Claude / Codex / Antigravity(agy) 三端适配器：构造 CLI spawn 参数、归一化流式事件、识别上下文超限与友好错误格式化 | `createAgentRuntime` / `splitCodexModelSpec` / `AGENT_DESCRIPTORS` |
| `auth.js` | 鉴权存储工厂：scrypt 密码哈希、token sha256 指纹与 24h 滑动 / 7d 绝对过期、改密原子撤销 | `createAuthStore` |
| `client-ip.js` | 防 XFF 伪造的客户端 IP 解析（默认不信任 XFF，可信代理 CIDR 从右往左跳过） | `createClientIpResolver` |
| `codex-rollouts.js` | Codex rollout JSONL 头部快扫（64KB）与完整对话历史解析 | `createCodexRolloutStore` |
| `config-store.js` | 五套配置文件统一 mtime 缓存、0600 原子写、密钥脱敏与改名往返合并 | `createJsonConfigStore` / `maskSecret` / `mergeMaskedSecret` / `findMatchingNamedEntry` |
| `context-usage.js` | 64KB 反向尾扫三端真实上下文水位与窗口大小解析（支持配置 mtime 热更新） | `estimateClaudeContextUsage` / `estimateCodexContextUsage` / `resolveClaudeContextWindow` / `resolveCodexContextWindow` / `resolveAntigravityContextWindow` / `shouldPreemptiveCompact` |
| `fs-utils.js` | 共享文件安全工具：tmp + 可选 fsync + rename 原子写、目录越界防前缀绕过校验、JSONL 递归扫描 | `atomicWriteFile` / `isPathInsideDir` / `walkJsonlFiles` |
| `session-store.js` | 轻量会话元数据内存索引（启动构建、写穿同步、避免列表/分组/导入全量扫描磁盘） | `createSessionIndex` |

## 约束与验证

- 禁止引入外部 npm 依赖，禁止反向 require `server.js`（外部状态一律通过工厂 deps 注入）。
- 涉及 `agent-runtime.js` 的 Codex `plan + resume` 顺序（`-s read-only` 必须在 `resume` 前）与安全相关改动后，必须执行 `npm run regression`。
- 模块单测入口：`npm run test:unit`（`scripts/tests/modules.test.js`）。
