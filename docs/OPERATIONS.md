# 部署与运维

## 生产资源

| 服务 | 位置 |
| --- | --- |
| 管理页面 | Cloudflare Pages `nodema-dashboard`，https://nodema-dashboard.pages.dev |
| API | Worker `nodema-api`，https://nodema-api.simb.workers.dev |
| 回显 | Worker `nodema-echo`，https://nodema-echo.simb.workers.dev |
| 数据库 | 用户云主机上的 PostgreSQL 17，目录 `/root/nodema-postgres`，经 Hyperdrive + Workers VPC + Tunnel 连接 |
| 定时任务 | GitHub Actions，仓库 `Samiya321/nodema` 的 `main` |

本机 `private/` 保存连接和密钥，索引见 `private/README.md`。只通过程序按需读取，不打印、不 `source`、不放进命令行参数。

## 发布

**推送到 main 就会影响生产**：之后任何一次 Actions 都用新代码，并自动执行 `alembic upgrade head`。Worker 会核对数据库版本，不一致时页面显示未就绪。推送不会发布 Pages 和 Worker。

有数据库变更时按这个顺序，中间不要停：

1. 避开 02:30–07:30 的任务，确认没有正在运行的工作流。
2. 手动运行 `backup.yml`，再运行 `restore-drill.yml` 确认备份能恢复。
3. 推送 main，运行一次 `source-sync.yml` 完成迁移。
4. 马上发布 Worker，再发布 Pages：

```bash
(cd cloudflare/api-worker && npm ci && npm run predeploy && npx wrangler deploy --secrets-file ../../private/api-worker-secrets.json)
```

```bash
(cd web/dashboard && npm ci && npm run check && npm run build && npx wrangler pages deploy dist --project-name nodema-dashboard --branch main)
```

5. 检查 `/api/health` 返回 200、未登录访问返回 401、登录后各页面正常，再看下一次定时任务。

**回退**：没有数据库变更时，用新提交撤销并重新发布上一个 Worker/Pages 版本。有数据库变更时，旧 Worker 不认新版本，要么修好继续，要么恢复备份。不要编辑已在生产执行过的迁移文件。

## 配置

GitHub Secrets：

| 名称 | 用途 |
| --- | --- |
| `DATABASE_URL`、`MIGRATION_DATABASE_URL`、`BACKUP_DATABASE_URL` | 数据库连接，后两个可选 |
| `NODEMA_POSTGRES_SSH` | 连接数据库主机的 SSH 转发配置 |
| `FINGERPRINT_KEY_B64` | 节点去重密钥，**不能更换**，否则所有节点会重复 |
| `ENCRYPTION_KEY_B64` | 备份和 GeoIP 临时包的加密密钥，换掉后旧备份打不开 |
| `GLOBALPING_TOKENS` | 接入测量账号，逗号或换行分隔 |
| `PROBE_EXCLUDED_IPS` | 不对外测量的 IP |
| `MONITOR_TOKEN` | 巡检读取心跳接口 |
| `MAXMIND_ACCOUNT_ID`、`MAXMIND_LICENSE_KEY` | 可选，官方 GeoIP |

GitHub Variables：`ECHO_URL`、`ENCRYPTION_KEY_ID`、`NODEMA_DATABASE_VIA_SSH`，以及 `app/config.py` 里检测参数的同名大写变量（以工作流里引用的为准）。

Worker Secrets：`ADMIN_PASSWORD`（至少 7 位，输错会锁定）、`SESSION_KEY`（登录会话签名，长随机值，换掉只会让人重新登录）、`GITHUB_DISPATCH_TOKEN`（只需本仓库 Actions 写权限）、`MONITOR_TOKEN`。

## 手动运行

```bash
gh workflow run source-sync.yml --repo Samiya321/nodema --ref main
```

```bash
gh workflow run daily-check.yml --repo Samiya321/nodema --ref main -f scope=SELF_HOSTED
```

```bash
gh workflow run entry-probe.yml --repo Samiya321/nodema --ref main -f refresh_only=true
```

恢复未完成的批次：运行 `daily-check.yml` 并填 `run_id`。等级重算和检测都不要从本机对生产执行，跨洋连接太慢。

## 排查

| 现象 | 先看 |
| --- | --- |
| 点了同步没反应 | 仓库 Actions 页面有没有新运行；没有就检查 `GITHUB_DISPATCH_TOKEN` 是否过期 |
| 检测没完成 | `daily-check.yml` 日志里的 `scan_publication` 分阶段耗时；用同一 `run_id` 续跑 |
| 订阅返回 503 | “订阅”页里的状态和错误码；点右侧“⋯”里的“立即更新内容” |
| 页面打开慢或 503 | Worker 日志的 `api_request`，看路由、状态和耗时 |
| 接入测量停了 | “运维 → 接入测量”的最近时间；检查 Globalping token |
| 数据库连不上 | 主机上 `docker compose -f compose.yml -f tunnel.yml ps` 和 `curl -fsS http://127.0.0.1:20241/ready` |

`maintenance-watch.yml` 每小时检查网站、数据库、日检、测量、备份和主机容量，异常时在仓库开一个 Issue，恢复后自动关闭，并会补跑漏掉的日检、测量和备份。

## 备份与恢复

- 每天自动备份，加密后作为 Actions artifact 保留 7 天。只含每个节点最近一次的检测明细，其余数据完整。
- 每月 4 日自动把最新备份恢复到临时数据库验证。
- 恢复会清空目标库，先在隔离的 PostgreSQL 17 上演练：

```bash
uv run nodema restore --input-file <备份文件> --confirm-restore --docker-client
```

- 备份不含数据库角色，恢复后要重新授权 `nodema_api`。
- 密钥与备份分开保存。换机器时还需要 `private/` 以及 GitHub、Cloudflare、服务器的登录权限。

## 数据库主机

- 主机还有其他业务，只在 `/root/nodema-postgres` 内操作。
- `scripts/sample_postgres_host.sh` 由 systemd 每 5 分钟采样容量，保留 14 天。
- 磁盘低于 20%、内存低于 5%、证书少于 30 天或采样中断 30 分钟会告警。
- PostgreSQL 只监听本机，连接保持 `verify-full`；更换 CA 时要同时更新 Cloudflare VPC 和 `NODEMA_POSTGRES_SSH`。
