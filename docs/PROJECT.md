# docs/ — 架构、协议与运维文档

项目内部设计文档与前后端契约真相源（面向开发者与维护者；终端用户安装/使用说明见根目录 `README.md` / `README.en.md`）。

## 文档索引

| 文档 | 覆盖范围 |
|---|---|
| [ARCHITECTURE.md](./ARCHITECTURE.md) | 系统拓扑、核心文件职责、三 Agent（Claude / Codex / Antigravity）适配差异、8 层安全纵深防御、前端渲染管线 |
| [PROTOCOL.md](./PROTOCOL.md) | WebSocket 双向消息类型清单、鉴权握手与失败原因码、HTTP 路由与安全响应头、附件双通道与斜杠命令契约 |
| [RUNTIME.md](./RUNTIME.md) | 会话持久化与字段默认值、detached 进程生命周期、`FileTailer`、多端观看广播、自动 `/compact`、`/goal` 与 `/loop` 调度 |
| [CONFIG.md](./CONFIG.md) | `config/` 各 JSON 文件 schema、环境变量一览、鉴权与 IP 封禁策略、通知 5 通道与 AI 摘要配置 |

## 维护约定

- 变更 WS 消息类型、Session 字段、安全策略或 Agent 启动参数时，必须同步更新对应文档，避免契约漂移。
- 文档中严禁出现真实令牌、密码、宿主机私网/公网 IP 或个人路径。
