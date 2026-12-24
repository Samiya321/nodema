import { useState } from "react";
import { useApiQuery } from "../../api/client";
import { EmptyState, ErrorState, SkeletonBlock, StatusBadge } from "../../components/ui";
import { errorText } from "../../lib/errors";
import { formatBytes, formatDate, formatNumber, formatPercent } from "../../lib/format";
import { type PageName } from "../../lib/router";
import type { OverviewStatus, ProbeStatus, UsageResponse } from "../../types/api";

const USAGE_KINDS: Record<string, string> = {
  CHECK: "检测",
  SOURCE: "来源同步",
  SUBSCRIPTION: "订阅下载",
  JOB: "任务采样",
};

const WORKFLOW_NAMES: Record<string, string> = {
  "daily-check": "检测节点",
  "source-sync": "同步来源",
  "export-build": "生成订阅",
  backup: "数据库备份",
  "entry-probe": "接入测量",
  archive: "历史归档",
};

const CONCLUSIONS: Record<string, string> = {
  success: "SUCCESS",
  failure: "FAILED",
  cancelled: "CANCELLED",
  timed_out: "FAILED",
};

export function UsageTab({
  params,
  go,
}: {
  params: URLSearchParams;
  go: (name: PageName, params?: Record<string, string>) => void;
}) {
  const days = params.get("days") || "30";
  const usageQ = useApiQuery<UsageResponse>(`/usage?days=${encodeURIComponent(days)}`, {
    cached: false,
  });
  const probeQ = useApiQuery<ProbeStatus>("/probe-status");
  const opsQ = useApiQuery<OverviewStatus>("/overview/status");

  const [showAllActions, setShowAllActions] = useState(false);
  const [showAllRecent, setShowAllRecent] = useState(false);

  if (usageQ.loading && !usageQ.data) {
    return (
      <section className="card">
        <SkeletonBlock lines={6} />
      </section>
    );
  }
  if (usageQ.error || !usageQ.data) {
    return (
      <section className="card">
        <ErrorState message={errorText(usageQ.error?.code)} onRetry={usageQ.refetch} />
      </section>
    );
  }

  const data = usageQ.data;
  const probe = probeQ.data;
  const ops = opsQ.data;
  const dbSamples = data.database_samples || [];
  const actionRuns = data.action_runs || [];
  const recentRuns = data.recent || [];
  const dailyRows = data.daily || [];
  const latest = dbSamples[0];
  const visibleActions = showAllActions ? actionRuns : actionRuns.slice(0, 10);
  const visibleRecent = showAllRecent ? recentRuns : recentRuns.slice(0, 10);

  return (
    <div className="stack">
      <div className="section-bar">
        <p className="muted small">按 UTC 日期汇总运行指标、数据库容量与备份状态</p>
        <select
          className="select"
          aria-label="用量时间范围"
          value={days}
          onChange={(e) => go("ops", { tab: "usage", days: e.target.value })}
        >
          <option value="7">近 7 天</option>
          <option value="30">近 30 天</option>
          <option value="90">近 90 天</option>
          <option value="365">近 365 天</option>
        </select>
      </div>

      {/* Key Metrics */}
      <dl className="stat-strip">
        <div>
          <dt>Actions 分钟</dt>
          <dd>{formatNumber(Math.round(Number(data.runner_minutes)))}</dd>
        </div>
        <div title="检测尝试次数，包含复测和预检">
          <dt>节点检测</dt>
          <dd>{formatNumber(data.health.attempts)}</dd>
        </div>
        <div>
          <dt>平均每次</dt>
          <dd>
            {data.health.mean_check_ms == null
              ? "—"
              : (data.health.mean_check_ms / 1000).toFixed(1) + " 秒"}
          </dd>
        </div>
        <div>
          <dt>超时占比</dt>
          <dd>{formatPercent(data.health.timeout_ratio)}</dd>
        </div>
        <div>
          <dt>任务失败率</dt>
          <dd>{formatPercent(data.executions.failure_ratio)}</dd>
        </div>
        <div
          title={`入口连不上 ${formatNumber(data.totals.preflight_skips)} 次，旧规则下暂停复查 ${formatNumber(data.totals.cooldown_skips)} 次`}
        >
          <dt>跳过</dt>
          <dd>
            {formatNumber(Number(data.totals.preflight_skips) + Number(data.totals.cooldown_skips))}
          </dd>
        </div>
        {probe && (
          <div
            title={`Globalping 近 7 天测试次数；今天 ${formatNumber(probe.tests_today)} 次，存储 ${formatBytes(probe.storage_bytes)}`}
          >
            <dt>接入测量</dt>
            <dd>{formatNumber(probe.tests_7d)}</dd>
          </div>
        )}
      </dl>

      <div className="stack-xs">
        <p className="hint">
          各阶段超时 · DNS {formatNumber(data.health.dns_timeouts)} · 入口 TCP{" "}
          {formatNumber(data.health.tcp_timeouts)} · 代理 HTTPS{" "}
          {formatNumber(data.health.https_timeouts)} · UDP{" "}
          {formatNumber(data.health.udp_timeouts)}。一次检测可命中多个阶段。
        </p>
        <p className="hint">
          按 UTC 日期统计。字节数为应用层载荷，不是运营商流量账单；Actions 分钟来自已完成的 Job
          时长，不等同于计费分钟。
        </p>
      </div>

      {/* Database & Backup Card */}
      <section className="card">
        <div className="card-head">
          <h2>数据库与备份</h2>
          {latest && <span className="muted tiny">采样于 {formatDate(latest.taken_at)}</span>}
        </div>
        <dl className="kv-list">
          <dt>数据库体积</dt>
          <dd>
            {latest ? (
              <>
                项目数据 <strong>{formatBytes(latest.table_bytes)}</strong> · 数据库共{" "}
                <strong>{formatBytes(latest.database_bytes)}</strong> · 窗口内增长{" "}
                {formatBytes(data.database_growth_bytes)}
              </>
            ) : (
              <span className="muted">还没有容量采样。</span>
            )}
          </dd>
          {ops?.host && (
            <>
              <dt>主机资源</dt>
              <dd>
                剩余磁盘 {formatBytes(ops.host.disk_free)} / {formatBytes(ops.host.disk_total)} ·
                可用内存 {formatBytes(ops.host.mem_available)} · 证书有效至{" "}
                {formatDate(ops.host.tls_expires_at)}
              </dd>
            </>
          )}
          {ops?.capacity_24h?.samples ? (
            <>
              <dt>过去 24 小时</dt>
              <dd>
                {ops.capacity_24h.samples} 次采样 · 连接峰值 {ops.capacity_24h.connections_peak} ·
                数据库峰值 {formatBytes(ops.capacity_24h.db_peak_bytes)}
              </dd>
            </>
          ) : null}
          {ops?.last_daily_capacity?.samples ? (
            <>
              <dt>{ops.last_daily_capacity.scan_date} 日检</dt>
              <dd>
                {ops.last_daily_capacity.samples} 次采样 · 连接峰值{" "}
                {ops.last_daily_capacity.connections_peak} · 最低可用内存{" "}
                {formatBytes(ops.last_daily_capacity.mem_min_bytes)}
              </dd>
            </>
          ) : (
            <>
              <dt>日检容量</dt>
              <dd className="muted">等待采集下一次完整日检期间的容量。</dd>
            </>
          )}
          <dt>加密备份</dt>
          <dd className={data.latest_backup?.expired ? "bad-text" : undefined}>
            {data.latest_backup ? (
              <>
                最近 {formatDate(data.latest_backup.created_at)} ·{" "}
                {data.latest_backup.expired
                  ? "已过期"
                  : `有效至 ${formatDate(data.latest_backup.expires_at)}`}
              </>
            ) : (
              <span className="muted">暂时无法确认加密备份产物。</span>
            )}
          </dd>
        </dl>
      </section>

      {/* Actions Runs */}
      <section className="stack-sm">
        <h2>Actions 执行</h2>
        {actionRuns.length === 0 ? (
          <div className="card">
            <EmptyState title="还没有 Actions 记录" />
          </div>
        ) : (
          <div className="table-card">
            <div className="table-wrap table-wrap-flush">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">工作流</th>
                    <th scope="col">结果</th>
                    <th scope="col">开始时间</th>
                    <th scope="col" className="num">
                      分钟
                    </th>
                    <th scope="col" className="num">
                      Job / 失败
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visibleActions.map((r, idx) => (
                    <tr key={idx}>
                      <td data-label="工作流">{WORKFLOW_NAMES[r.workflow] || r.workflow}</td>
                      <td data-label="结果">
                        <StatusBadge status={CONCLUSIONS[r.conclusion] || r.conclusion} />
                      </td>
                      <td className="muted small" data-label="开始时间">
                        {formatDate(r.started_at)}
                      </td>
                      <td className="num" data-label="分钟">
                        {(r.runner_ms / 60000).toFixed(1)}
                      </td>
                      <td className="num" data-label="Job / 失败">
                        {r.job_count} / {r.failed_jobs}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!showAllActions && actionRuns.length > 10 && (
              <button
                type="button"
                className="btn-more-rows"
                onClick={() => setShowAllActions(true)}
              >
                显示全部 {actionRuns.length} 条
              </button>
            )}
          </div>
        )}
      </section>

      {/* Recent Executions */}
      <section className="stack-sm">
        <h2>最近执行</h2>
        {recentRuns.length === 0 ? (
          <div className="card">
            <EmptyState title="暂无记录" />
          </div>
        ) : (
          <div className="table-card">
            <div className="table-wrap table-wrap-flush">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">类型</th>
                    <th scope="col">开始时间</th>
                    <th scope="col">结果</th>
                    <th scope="col" className="num">
                      检测 / 超时
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visibleRecent.map((r, idx) => (
                    <tr key={idx}>
                      <td data-label="类型">{USAGE_KINDS[r.kind] || r.kind}</td>
                      <td className="muted small" data-label="开始时间">
                        {formatDate(r.started_at)}
                      </td>
                      <td data-label="结果">
                        <StatusBadge status={r.outcome} />
                      </td>
                      <td className="num" data-label="检测 / 超时">
                        {formatNumber(r.check_count)} / {formatNumber(r.timeout_checks)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!showAllRecent && recentRuns.length > 10 && (
              <button
                type="button"
                className="btn-more-rows"
                onClick={() => setShowAllRecent(true)}
              >
                显示全部 {recentRuns.length} 条
              </button>
            )}
          </div>
        )}
      </section>

      {/* Daily Summary */}
      <section className="stack-sm">
        <h2>每日明细</h2>
        {dailyRows.length === 0 ? (
          <div className="card">
            <EmptyState title="暂无每日明细" />
          </div>
        ) : (
          <div className="table-card">
            <div className="table-wrap table-wrap-flush">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">日期</th>
                    <th scope="col" className="num">
                      检测
                    </th>
                    <th scope="col" className="num">
                      回显请求 / 失败
                    </th>
                    <th scope="col" className="num">
                      来源请求
                    </th>
                    <th scope="col" className="num">
                      订阅下载
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {dailyRows.map((d) => (
                    <tr key={d.day}>
                      <td className="mono" data-label="日期">
                        {d.day}
                      </td>
                      <td className="num" data-label="检测">
                        {formatNumber(d.check_count)}
                      </td>
                      <td className="num" data-label="回显请求 / 失败">
                        {formatNumber(d.echo_requests)} / {formatNumber(d.echo_failures)}
                      </td>
                      <td className="num" data-label="来源请求">
                        {formatNumber(d.source_requests)}（{formatBytes(d.source_response_bytes)}）
                      </td>
                      <td className="num" data-label="订阅下载">
                        {formatNumber(d.subscription_downloads)}（
                        {formatBytes(d.subscription_bytes)}）
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

    </div>
  );
}
