import { useApiQuery } from "../../api/client";
import { BarColumn, EmptyState, ErrorState, SkeletonBlock } from "../../components/ui";
import { errorText } from "../../lib/errors";
import { formatDate, formatNumber } from "../../lib/format";
import type { ProbeStatus } from "../../types/api";

const PROBE_ERRORS: Record<string, string> = {
  NETWORK: "无法连接 Globalping",
  TIMEOUT: "测量超时",
  INVALID_RESPONSE: "返回异常",
};

export function ProbesTab() {
  const { data: status, error, loading, refetch } = useApiQuery<ProbeStatus>("/probe-status");

  if (loading && !status) {
    return (
      <section className="card">
        <SkeletonBlock lines={5} />
      </section>
    );
  }
  if (error || !status) {
    return (
      <section className="card">
        <ErrorState message={errorText(error?.code)} onRetry={refetch} />
      </section>
    );
  }

  const daily = status.daily || [];
  const runs = status.runs || [];
  const maxDailyTests = daily.reduce((m, d) => Math.max(m, d.tests || 0), 0);

  return (
    <div className="stack">
      <dl className="stat-strip">
        <div>
          <dt>今天已用测试</dt>
          <dd>{formatNumber(status.tests_today)}</dd>
        </div>
        <div>
          <dt>7 天测试</dt>
          <dd>{formatNumber(status.tests_7d)}</dd>
        </div>
        <div>
          <dt>已覆盖网段（7 天）</dt>
          <dd>{formatNumber(status.prefixes_graded)}</dd>
        </div>
        <div>
          <dt>三网晚高峰覆盖</dt>
          <dd>{formatNumber(status.prefixes_peak)}</dd>
        </div>
        <div>
          <dt>去程路由</dt>
          <dd>{formatNumber(status.traces)}</dd>
        </div>
      </dl>

      {daily.length > 0 && (
        <section className="card">
          <div className="card-head">
            <h2>每日测试量</h2>
            <span className="muted small">近 {daily.length} 天</span>
          </div>
          <div className="mini-bar-chart" role="list" aria-label="每日测试量">
            {daily.map((d) => (
              <div key={d.date} className="mini-bar-item" role="listitem">
                <span className="mini-bar-value">{formatNumber(d.tests)}</span>
                <div className="mini-bar-track">
                  <BarColumn
                    ratio={maxDailyTests > 0 ? d.tests / maxDailyTests : 0}
                    title={`${d.date} · ${formatNumber(d.tests)} 次测试`}
                  />
                </div>
                <span className="mini-bar-date">{d.date.slice(5)}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {runs.length === 0 ? (
        <section className="card">
          <EmptyState title="还没有接入测量" hint="部署后每小时自动运行一次。" />
        </section>
      ) : (
        <div className="table-card">
          <div className="table-wrap table-wrap-flush">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">开始时间</th>
                  <th scope="col">时段</th>
                  <th scope="col" className="num">
                    测量 / 测试
                  </th>
                  <th scope="col" className="num">
                    写入
                  </th>
                  <th scope="col" className="num">
                    失败
                  </th>
                  <th scope="col" className="num">
                    额度用尽
                  </th>
                  <th scope="col">问题</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r, idx) => (
                  <tr key={idx}>
                    <td data-label="开始时间">{formatDate(r.started_at)}</td>
                    <td data-label="时段">{r.peak ? "晚高峰（三网）" : "其他时段"}</td>
                    <td className="num" data-label="测量 / 测试">
                      {formatNumber(r.measurements)} / {formatNumber(r.tests)}
                    </td>
                    <td className="num" data-label="写入">
                      {formatNumber(r.stored)}
                    </td>
                    <td className="num" data-label="失败">
                      {formatNumber(r.failed)}
                    </td>
                    <td className="num" data-label="额度用尽">
                      {formatNumber(r.rate_limited)}
                    </td>
                    <td data-label="问题">
                      {r.error_code
                        ? PROBE_ERRORS[r.error_code] || r.error_code
                        : r.failed
                          ? "部分请求失败（见运行日志）"
                          : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <p className="hint">
        Globalping 免费额度按小时计算（账号 500 次、匿名 250 次）；每个探针执行一次测量算 1
        次测试。只记录计数，不记录目标。
      </p>
    </div>
  );
}
