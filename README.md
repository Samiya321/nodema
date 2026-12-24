# Nodema

个人代理节点管理台：收集订阅，每天实测哪些节点能用、从国内连过去好不好，再生成固定的订阅链接给客户端用。

支持 Shadowsocks、Trojan、AnyTLS、Hysteria2、VMess、VLESS。线上由 Cloudflare Pages、Worker、PostgreSQL 和 GitHub Actions 组成，不需要常驻的应用服务器。

## 文档

- [架构与数据](docs/ARCHITECTURE.md)
- [部署与运维](docs/OPERATIONS.md)
- [节点等级](docs/NODE_GRADING.md)
- [协议与格式](docs/PROTOCOLS.md)
- [用户决定与边界](docs/DECISIONS.md)
- [当前状态](docs/STATUS.md)

## 在本机运行

需要 Python 3.12、[uv](https://docs.astral.sh/uv/)、Node.js 22 以上和 Docker。以下命令都在仓库根目录执行。

准备数据库和配置：

```bash
uv sync --frozen
cp .env.example .env
uv run nodema keys init
docker compose up -d --wait db
uv run alembic upgrade head
```

导入示例节点：

```bash
uv run nodema source create --name demo --type UPLOADED_FILE --input-file tests/fixtures/sample_clash.yaml
uv run nodema source sync-all
uv run nodema node list
```

启动 API。先把 `.env` 里的 `ADMIN_PASSWORD` 填进新建的 `.dev.vars`：

```bash
cp cloudflare/api-worker/.dev.vars.example cloudflare/api-worker/.dev.vars
npm --prefix cloudflare/api-worker ci
npm --prefix cloudflare/api-worker run dev
```

另开一个终端启动页面，打开它显示的地址，用 `ADMIN_PASSWORD` 登录：

```bash
npm --prefix web/dashboard ci
npm --prefix web/dashboard run dev:pages
```

本机页面里的“同步”和“检测”按钮需要 GitHub 调度令牌；没有令牌时用命令行：

```bash
uv run python scripts/install_mihomo.py
uv run nodema scan run-local
```

`scan run-local` 会真实连接已导入的节点，并且要先在 `.env` 填好 `ECHO_URL`。

## 测试

测试只用合成数据和本机数据库。

```bash
export TEST_DATABASE_URL=postgresql+psycopg://nodema:local_dev_only@127.0.0.1:55432/nodema_test
export TEST_PG_CONTAINER="$(docker compose ps -q db)"
uv run pytest -q
uv run ruff check .
npm --prefix cloudflare/api-worker test
npm --prefix web/dashboard run check
npm --prefix web/dashboard test
```

不要把线上数据库地址填进 `TEST_DATABASE_URL`。

## 目录

```text
app/                  Python：拉取、解析、检测、定级、生成订阅
alembic/              数据库迁移
cloudflare/           API Worker 和回显 Worker
web/dashboard/        管理页面
deploy/postgres/      数据库主机配置
scripts/              安装、巡检和本机验证脚本
tests/                测试
```
