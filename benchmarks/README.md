# 隔离验收

以下命令从仓库根目录运行。只使用新建的本机临时数据库和临时桌面用户目录。应用测试连接使用独立环境变量。测试结束清理对应容器和临时目录。

## PostgreSQL 负载

需要本机 PostgreSQL 15，端口默认 44110，用户与库名均为 postgres，通过 PGPASSWORD 提供口令。创建大量表时建议将 max_locks_per_transaction 设为 512。fixtures.sql 在全新数据库运行一次。

```sh
psql -h 127.0.0.1 -p 44110 -U postgres -v ON_ERROR_STOP=1 -f benchmarks/fixtures.sql
node --expose-gc --import tsx benchmarks/load.mjs
```

启动时检查 100 个相同请求的合并、10000 张表的去重分页、末页搜索和千列 DDL。预热 20 次后记录 200 次目录内存命中延迟，单位为毫秒。持续负载默认 1800 秒，每批并发 3 个 SELECT 和 2 个目录请求，间隔 250 毫秒。每分钟采集堆、RSS 和连接统计。测试把空闲回收改为 5 秒，结束后等待两个回收周期。可用 SOAK_SECONDS 缩短冒烟测试。

## 四库驱动

`node --import tsx benchmarks/drivers.mjs` 在本机回环地址创建唯一命名的临时验收表并执行增删改查，禁止指向业务数据目录。可用 ENGINE 选择其中一种。脚本要求以下一次性容器配置。

| ENGINE | 端口 | 库或 Schema | 认证 |
|---|---:|---|---|
| postgresql | 44110 | postgres / bench | PGPASSWORD |
| mysql | 44111 | bench | MYSQL_TEST_PASSWORD |
| tidb | 44112 | test | 本地临时容器的默认认证 |
| dm8 | 44113 | SYSDBA | DM_TEST_PASSWORD，AI_DB_DATA_DIR 下另装驱动 |

## 工作台

构建后用独立用户目录运行 Electron，在应用中连接上面的 PostgreSQL 并选择 bench。脚本会操作标签页和 SQL 文本。需要 Playwright，可用 PLAYWRIGHT_PATH 指向本机已安装的 playwright 包。

```sh
npm run build
node_modules/.bin/electron . --user-data-dir="$(mktemp -d)" --remote-debugging-port=43871
# 另一终端
node benchmarks/workspace.mjs
```

脚本创建至 30 个标签页，预热 20 次后各采样 200 次。切换测到编辑器与列表就绪后下一帧；列表测提交至候选可见；补全测 Ctrl+Space 键盘事件至首个目标字段可见且可命中。使用前台窗口，避免后台帧率限制。CDP_PORT 与 SAMPLES 可覆盖默认值。

## 服务器 HTTP

在 macOS Docker Desktop 上将临时应用容器的 8080 端口发布到 127.0.0.1 的 44114。确保容器能通过 host.docker.internal 访问上述一次性 PostgreSQL。以环境变量提供 AI_DB_ADMIN_PASSWORD 和 PGPASSWORD，执行以下命令。

```sh
docker build -t ai-db-console:workbench .
docker run --rm -d --name aidb-bench-web -p 127.0.0.1:44114:8080 -e AI_DB_ADMIN_PASSWORD ai-db-console:workbench
node benchmarks/server.mjs
docker stop aidb-bench-web
```

脚本校验未登录访问、管理员登录、连接测试、查询结果，并在结束时删除临时连接。首个冷请求单列，每项预热 20 次后采样 200 次，单位为毫秒。连接口令仅用于本机一次性测试。

PostgreSQL 驱动回归还检查 2 万行 RETURNING 的影响行数与 500 行显示上限，以及 5000 层 JSON。负载脚本在独立进程统计匹配 PostgreSQL 目录的驱动调用次数和每批采样的 RSS 峰值。计数不包含协议消息、事务清理和连接握手。
