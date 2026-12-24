# 架构与数据

```mermaid
flowchart LR
    Browser[浏览器] --> Pages[Cloudflare Pages]
    Client[订阅客户端] --> Pages
    Pages -->|服务绑定| API[TypeScript Worker]
    API -->|Hyperdrive + Tunnel| DB[(PostgreSQL 17)]
    API -->|workflow_dispatch| Actions[GitHub Actions / Python]
    Actions -->|SSH 转发| DB
    Actions --> Mihomo[Mihomo，只监听本机]
    Mihomo --> Node[被测节点] --> Echo[Echo Worker]
```

- **Worker**：登录、增删改查、派发任务、返回已经生成好的订阅文件。不解析订阅，也不转换格式。
- **Actions（Python）**：拉取和解析订阅、去重、检测、定级、命名、生成订阅、备份、归档。
- **数据库**：两端共用的规则（筛选、分页、命名、检测资格、订阅失效）写成 SQL 函数和触发器，避免两份实现不一致。

## 代码地图

| 位置 | 内容 |
| --- | --- |
| `app/cli/` | Actions 调用的命令行入口 |
| `app/ingestion/`、`app/parsers/` | 拉取、解析、去重、来源维护 |
| `app/checker/`、`app/scans/` | 单节点检测、检测批次与发布 |
| `app/probes/`、`app/nodes/grading.py` | Globalping 接入测量与等级 |
| `app/exports/` | 订阅生成与格式转换 |
| `app/nodes/` | 节点列表查询、定级、命名、落地 IP 资料 |
| `app/ops/` | 备份、用量、就绪检查、GeoIP 更新、来源诊断 |
| `app/database/`、`alembic/versions/` | 表模型与迁移 |
| `cloudflare/api-worker/` | 生产 API |
| `cloudflare/echo-worker/` | 返回调用者的 IP、国家、ASN |
| `web/dashboard/` | 前端（React + TypeScript + Vite）和 Pages 代理函数 |
| `scripts/` | Mihomo 安装、本机协议测试、巡检、主机采样 |
| `deploy/postgres/` | 数据库主机的 Compose 配置 |
| `tests/` | 单元测试和真实 PostgreSQL 集成测试，只用合成数据 |

## 主要的表

| 表 | 作用 |
| --- | --- |
| `sources`、`nodes`、`node_sources` | 来源、去重后的节点、两者的关联 |
| `scan_runs`、`scan_shards`、`scan_items`、`test_results` | 检测批次、分片、逐项进度、每次结果 |
| `node_current_status`、`node_daily_stats` | 节点当前状态、每天汇总 |
| `entry_probe_results`、`entry_route_traces`、`node_grades` | 接入测量、去程路由、等级 |
| `node_names`、`name_servers`、`naming_rules` | 名称、服务器序号、命名模板 |
| `export_artifacts`、`export_members`、`export_versions` | 订阅方案与当前文件、成员、历史摘要 |
| `usage_events`、`database_samples`、`action_runs` | 用量数字 |

节点身份是连接参数的 HMAC 指纹，名称和来源不参与，所以同一节点出现在多个订阅里只存一份、只测一次。

## 每天的流程（北京时间）

| 时间 | 任务 |
| --- | --- |
| 02:30 | `source-sync.yml`：拉取到期的来源 |
| 04:17 | `daily-check.yml`：检测、发布状态、重算等级、命名、生成订阅 |
| 07:30 | `archive.yml`：清理过期明细 |
| 白天 | `backup.yml`：加密备份 |
| 每小时 :30 | `entry-probe.yml`：接入测量；`maintenance-watch.yml`：巡检和补跑 |

以上除备份外由 Worker 定时器派发，因为 GitHub 自己的定时常晚几小时。

## 检测规则

- 只有经代理完成 HTTPS 回显并拿到公网出口 IP 才算可用。入口 TCP 通不算可用。
- 普通失败重试一次才判不可用。Echo、数据库或 Runner 出问题记为环境错误，不会把整批节点判死。
- 自上次成功后已有 7 天检测失败的节点，以及检测程序不支持的节点，改为每周固定一天检测，漏测的下次补上（`nodema_check_due`）。恢复可用后回到每天。手动检测不受限制，手动选中不超过 50 个时完整重测。
- 批次按分片执行，分片有租约，中断后可续跑。整批完成才发布失败结果，已确认可用的先发布。
- 累计天数记在节点上，清理旧明细不会让它减少。
- 共用账号且从未检测过的节点视为归档：数据保留，默认不出现在列表和总数里，在状态筛选里选“已归档”可以找回。

## 来源

- 支持网址、单个节点链接、文件和文本。格式见 [PROTOCOLS.md](PROTOCOLS.md)。
- Sub-Store 的 `/api/subs` 会拆成独立的子来源；之后 Sub-Store 失效，子来源仍独立同步。
- 有 `subscription-userinfo` 响应头的来源识别为机场，并读取流量和到期时间。
- 同步失败或只成功一部分时保留原有节点关联，完整成功才标记“上游已移除”。
- 拉取时逐跳检查地址，拒绝内网、本机和云元数据地址。

## 命名

默认模板 `{FLAG}{ROUTE}|{OPERATOR} {SEQ}{VARIANT}`，例如 `🇸🇬HK->SG|Webbing 01`。

- `FLAG` 落地国旗；`ROUTE` 入口到落地，相同只写一个，入口未知写 `?`；`OPERATOR` 落地 IP 归属和 ASN 简称；`SEQ` 同组内稳定的序号；`VARIANT` 同服务器多个协议时的后缀。
- 序号按落地 IP 分配，节点失效不重排。
- 入口与出口是同一个 IP 时统一用落地国家，不因地理库不一致产生假的跨国箭头。

## 订阅

- 保存方案后由 Actions 生成文件，链接固定，默认长期有效。客户端下载只读取现成文件。
- “自动精选”挑等级 B 以上、近 7 天可用率至少 80%、累计可用过 3 天的节点，每台服务器一个、每个地区限几个、限总数；规则在 `web/dashboard/src/pages/exports/curated.ts`。
- 检测结果、等级或名称变化时，旧文件继续提供，新文件生成后再替换。
- 没有节点符合条件，或 30 小时内没有完成过自动检测且节点少了一半以上时，不覆盖旧文件，上一份从生成起最多再用 7 天，之后返回 503。
- 节点被停用、连接参数改变、机场失效，或方案改动后，旧文件立即停止提供，等待重新生成，期间返回 503。
- 生成时读取数据库的一致快照；发布前再核对方案和数据版本，旧任务不能覆盖新方案。
- 上限：20 个方案、共 64 MiB、单个文件 10 MiB。可用 `nodema export budgets` 调整。
