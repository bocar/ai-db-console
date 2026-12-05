# ai-db-console
SQL 工作台和 AI 对话客户端。支持 MySQL、TiDB、PostgreSQL 和达梦 DM8，支持在服务器部署或安装到桌面。

## 启动服务器版

需要 Node.js 22 或 24。请先在运行环境中提供 `AI_DB_ADMIN_PASSWORD`，使用 AI 时同时提供 `DEEPSEEK_API_KEY`。

```sh
npm ci
npm run build:web
npm run build:server
npm start
```

浏览器打开 `http://127.0.0.1:8080`。新建连接后选择数据库或 Schema，点选对象查看 DDL。为连接启用 AI 后，可以用右侧对话生成 SQL 或继续修改草稿。用户执行变更 SQL 时需要二次确认，数据库按单条语句自动提交。

默认在 `data/connections.json` 保存连接参数和密码明文。可通过 `AI_DB_DATA_DIR` 指定目录，保护该目录的访问权限并随连接配置一起备份。启用 HTTPS 反向代理时，将 `AI_DB_PUBLIC_ORIGIN` 设置为浏览器访问的 HTTPS 源。

远程 MySQL 使用 `caching_sha2_password` 时可在连接设置中启用 TLS。若服务器使用私有 CA，在启动 Node.js 或桌面应用前通过 `NODE_EXTRA_CA_CERTS` 提供受信任的 CA 文件。

```sh
docker build -t ai-db-console .
docker run --rm -p 127.0.0.1:8080:8080 \
  -e AI_DB_ADMIN_PASSWORD -e DEEPSEEK_API_KEY \
  -v ai-db-console-data:/app/data ai-db-console
```

## 构建桌面安装包

```sh
npm ci
npm run package:desktop
```

分别在 macOS Apple Silicon 和 Windows x64 构建机执行。安装包输出到 `out/`，分别为 macOS DMG 和 Windows NSIS 安装程序。桌面版把连接配置保存在应用数据目录，通过系统凭据保护密码，从应用进程环境读取 `DEEPSEEK_API_KEY`。开发时用 `npm run build`、`npm run desktop` 从已设置变量的终端启动。

## 安装达梦驱动

DM8 适配会从应用数据目录的 `drivers/node_modules/dmdb` 加载驱动。部署方可以从达梦提供的渠道取得符合其许可的 `dmdb` 包，在该目录安装。服务器容器使用挂载到 `/app/data` 的卷，桌面使用应用的用户数据目录下的 `data`。连接测试会给出当前运行端实际的驱动安装目录。

```sh
npm install --prefix /absolute/path/to/application-data/drivers dmdb
```

## 工作台与性能

- 使用「＋」新建工作标签页，双击标题改名。最多打开 30 页，保留最近 3 个编辑器实例。切换标签页保留任务，更换同一页的连接或 Schema 会请求取消查询并清空待确认状态。已确认的变更继续在原目标执行。
- 启用恢复时，SQL 文本、标签页名称和连接引用保存在桌面用户目录的 `workspace.json` 或该站点的浏览器本地存储。SQL 字面量也会保存。关闭「恢复标签页」或点击「清除恢复记录」可删除已存的工作区内容。查询结果、AI 对话、连接密码与确认令牌不参与恢复。
- 编辑器输入前缀或点号，或按 Ctrl+Space，获取当前范围内的 Schema、表、视图、别名和列提示。补全使用本地上下文与目录，不调用模型。更改外部表结构后可在左侧手动刷新。
- 每次查询最多展示 500 行，结果上限 16 MiB，标签页合计 128 MiB。断线导致变更提交状态不明时先核实原库。取消请求到达数据库与否取决于驱动能力和权限，状态未知时请核查原库。
- 在运行端数据目录放置 `performance.json` 后重启生效。参考 [服务器配置示例](config/performance.example.json)。每配置默认最多 5 条物理连接，桌面全局 20、服务器 50。空闲回收、借用等待与执行超时依次为 300000、5000、30000 毫秒。元数据 LRU 容量默认桌面 128 MiB、服务器 256 MiB。DM8 在用户 SQL 执行后关闭该会话以隔离状态，目录会话可复用。
- 对已有连接的请求均需携带列表返回的版本。执行请求使用正文 `revision`，目录、测试、编辑、删除及对话使用 `X-Connection-Version`。版本冲突返回 409，刷新并核对目标后再操作。

复测说明见 [隔离验收](benchmarks/README.md)。

## 验证

```sh
npm run typecheck
npm test
npx playwright install chromium
npm run test:ui
npm run build
```

四库和桌面验收按 [首版需求](docs/requirements.md) 进行。

## 验收与复测

详见[工作台验收报告](docs/workbench-validation.md)和[隔离压测说明](benchmarks/README.md)。浏览对象时先取列和键，点击「查看索引和完整 DDL」后再读取定义。恢复标签页会校验连接目标，读取工作区失败时暂停自动保存，避免覆盖原文件。
