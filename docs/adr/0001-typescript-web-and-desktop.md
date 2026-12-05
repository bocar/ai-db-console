# 服务器和桌面版共用 TypeScript 后端

项目需要支持服务器部署和桌面安装，并连接 MySQL、TiDB、PostgreSQL 和达梦 DM8。工作台采用 Vue 3、TypeScript 和 Monaco，后端采用 Node.js、TypeScript 和 Fastify。服务器版在容器中运行该后端，桌面版通过 Electron 的 Node.js 子进程启动同一后端，使两种部署共用数据库适配、Agent 编排和 SQL 执行逻辑。

## 目录

| 路径 | 职责 |
| --- | --- |
| `apps/web/` | 数据库对象树、SQL 工作台和对话 |
| `apps/server/` | 连接配置、元数据、SQL 执行、Agent 和认证 |
| `apps/server/src/db/` | 数据库驱动、元数据和 SQL 方言适配 |
| `apps/desktop/` | Electron 窗口、后端进程管理和安装包 |
| `packages/contracts/` | 前后端共用的请求和响应定义 |
| `config/` | 连接配置示例 |

DeepSeek V4.1 Flash 通过后端调用，模型 ID 为 `deepseek-flash`。Agent 读取数据库结构并生成 SQL 草稿，实际执行由工作台交给独立的 SQL 服务处理。
