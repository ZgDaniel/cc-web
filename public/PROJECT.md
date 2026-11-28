# public/ — 前端静态资源与单页应用

零构建原生前端，由 `server.js` 直接静态托管并施加严格 CSP（`script-src 'self' https://cdnjs.cloudflare.com`，禁止 `unsafe-inline`）。

## 文件清单

| 文件 | 职责 |
|---|---|
| `index.html` | 页面骨架与外部 CDN 依赖（`marked`、`DOMPurify`、`highlight.js`）；静态资源链接统一带 `?v=<version>` 防升级缓存 |
| `theme-init.js` | 首屏主题同步初始化脚本（独立外置以满足无 `unsafe-inline` 的 CSP 策略） |
| `app.js` | 前端主逻辑：WS 连接与 `wsBus` 事件总线、鉴权与重连、会话列表/分组/缓存（`attach_view`）、增量分块 Markdown 渲染（marked → DOMPurify fail-closed → `decorateCodeBlocks`）、斜杠命令、附件上传、三 Agent 设置与主题面板 |
| `style.css` | 全局布局与三套主题变量（`washi` / `coolvibe` / `editorial`）及移动端响应式样式 |
| `sw.js` | Service Worker，承接移动端后台任务完成通知与点击回焦 |
| `claude.png` | Claude 助手消息头像 |
| `codex.png` | Codex 助手消息头像 |
| `gemini.svg` | Antigravity (agy) 助手消息头像（Gemini 渐变星标 SVG） |
| `favicon.ico` / `favicon-512.png` | 浏览器标签页与桌面快捷方式图标 |

## 契约与红线

- **严禁在 `index.html` 写入内联 `<script>` 或事件属性（如 `onclick=`）**，否则会被 CSP 拦截并触发回归失败。
- **渲染防 XSS**：所有模型输出必须经过 `DOMPurify.sanitize`（未加载时降级为纯文本 `<pre>`），禁止把不可信文本直接拼接到 `innerHTML`。
- 修改 `public/app.js` 后至少执行 `node --check public/app.js && npm run regression`；发布新版本时同步更新 `index.html` 的 `?v=` 查询参数。
