# Nodema：给接管此目录的 agent

仓库对应已上线的应用，不要当作空项目重新搭建。用户当前的新指令优先于本文件和 docs。

## 开始前

1. 读 [用户决定与边界](docs/DECISIONS.md)、[架构与数据](docs/ARCHITECTURE.md)、[当前状态](docs/STATUS.md)。涉及线上时读 [部署与运维](docs/OPERATIONS.md)。
2. 运行 `git status --short` 和 `git log -5 --oneline`，保留用户未提交的修改。以代码和实际运行结果为准，文档可能过时。

## 必须遵守

- **推送到 `main` 等于改生产**：Actions 会用新代码并自动迁移数据库。推送、部署、改线上数据、花钱，每次都要用户单独同意。
- 严格免费；计算在 Actions，数据库主机只跑 PostgreSQL 和 Tunnel。
- 不做下载测速、网段扫描、IPLC/IEPL/CN2 判断、回程推断。只展示能指出测量来源的结论。
- 数据库明文是用户的选择。保留 HMAC 去重、登录和订阅鉴权，不更换生产密钥。
- 真实节点、订阅网址、token、数据库连接、密钥、备份和 MMDB 不进 Git、日志或聊天。禁止 `cat private/*.env`、`printenv`、命令行带密钥、`set -x`。
- 测试只用隔离的本机 PostgreSQL，绝不把线上连接填入 `TEST_DATABASE_URL`。
- 不编辑已在生产执行的迁移（版本见 STATUS）。改迁移版本时同步 `app/ops/readiness.py`、Worker 的 `SCHEMA_REVISION` 和测试。
- 改筛选、订阅格式、来源规则时，Python、Worker、SQL 三处要一致。

## 完成时

按改动范围运行检查，命令见 [README](README.md#测试)。上线后更新 STATUS 里的版本；规则或用户决定有变化时更新对应文档，不另写总结、计划或审计文档。
