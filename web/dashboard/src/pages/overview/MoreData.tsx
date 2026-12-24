import {
  FlexSegment,
  GradeBadge,
  GradeDistribution,
  SkeletonBlock,
  StatusBadge,
} from "../../components/ui";
import { useApiQuery } from "../../api/client";
import { KIND_LABEL, SCAN_KIND_LABEL, formatAgo, formatNumber, type Tone } from "../../lib/format";
import { GRADES, VANTAGES, vantageName } from "../../lib/grades";
import { scanHref } from "../../lib/router";
import type {
  GroupSummary,
  OverviewCatalog,
  OverviewStatus,
  ProbeStatus,
  QualityGrade,
  Vantage,
} from "../../types/api";

function ScanActivity({ ops, failed }: { ops: OverviewStatus | undefined; failed: boolean }) {
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>检测动态</h2>
        <a href="#/ops" className="card-action">
          全部检测
        </a>
      </div>
      {ops ? (
        <div className="stack">
          {ops.latest_scan ? (
            <div className="scan-highlight">
              <div className="scan-highlight-top">
                <a href={scanHref(ops.latest_scan.id)} className="scan-highlight-title">
                  {ops.latest_scan.scan_date} · {SCAN_KIND_LABEL[ops.latest_scan.kind] || "检测"}
                </a>
                <StatusBadge status={ops.latest_scan.status} />
              </div>
              <p className="muted small">
                {formatNumber(ops.latest_scan.done)} / {formatNumber(ops.latest_scan.node_count)} 已完成 ·{" "}
                {ops.latest_scan.scope === "ALL" ? "全部" : KIND_LABEL[ops.latest_scan.scope]}
              </p>
            </div>
          ) : (
            <p className="muted">暂无检测批次。</p>
          )}

          {ops.daily_history.length > 0 && (
            <div className="stack-sm">
              <h3>最近 7 个日检批次</h3>
              <ol className="daily-history-grid">
                {ops.daily_history.map((run) => (
                  <li key={run.id}>
                    <a
                      href={scanHref(run.id)}
                      className="history-cell"
                      title={`${run.scan_date} · ${formatNumber(run.node_count)} 个节点`}
                    >
                      <span className="history-date">{run.scan_date.slice(5)}</span>
                      <StatusBadge status={run.status} />
                    </a>
                  </li>
                ))}
              </ol>
            </div>
          )}

          {ops.queued_scan_at && (
            <p className="callout callout-info">
              有检测请求正在排队 · {formatAgo(ops.queued_scan_at)}
            </p>
          )}
        </div>
      ) : failed ? (
        <p className="muted">检测记录随系统状态更新。</p>
      ) : (
        <SkeletonBlock lines={4} />
      )}
    </section>
  );
}

function GradeSpread({
  vantage,
  onVantage,
}: {
  vantage: Vantage | "";
  onVantage: (vantage: Vantage) => void;
}) {
  const probeQ = useApiQuery<ProbeStatus>(
    vantage ? `/probe-status?vantage=${encodeURIComponent(vantage)}` : "/probe-status",
  );
  const probe = probeQ.data;
  const activeVantage: Vantage = probe?.vantage || vantage || "CN";
  const gradeCounts = probe?.grades || {};
  const gradeTotal = Object.values(gradeCounts).reduce((a, b) => a + (b || 0), 0);

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>质量分布 · {vantageName(activeVantage)}</h2>
        <div className="segmented segmented-sm" role="group" aria-label="等级视角">
          {VANTAGES.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`seg-btn${activeVantage === key ? " is-active" : ""}`}
              aria-pressed={activeVantage === key}
              onClick={() => onVantage(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {probe ? (
        gradeTotal > 0 ? (
          <div className="stack">
            <GradeDistribution
              counts={gradeCounts}
              link={(g: QualityGrade) => `#/nodes?vantage=${activeVantage}&g=${g}`}
              fullWidth
              compact
            />
            <ul className="overview-grade-grid">
              {GRADES.map((g) => {
                const count = gradeCounts[g] || 0;
                const share = gradeTotal > 0 ? Math.round((count / gradeTotal) * 100) : 0;
                return (
                  <li key={g}>
                    <a
                      href={`#/nodes?vantage=${activeVantage}&g=${g}`}
                      className={`overview-grade-tile${count === 0 ? " is-zero" : ""}`}
                    >
                      <GradeBadge grade={g} vantage={activeVantage} withVantage={false} />
                      <strong className="overview-grade-num">{formatNumber(count)}</strong>
                      <span className="overview-grade-pct">{share}%</span>
                    </a>
                  </li>
                );
              })}
            </ul>
            <div className="overview-coverage-bar">
              <span className="hint">定档于 {formatAgo(probe.graded_at)}</span>
              {probe.coverage_total != null && (
                <div className="row-inline">
                  <span className="meta-pill">
                    可用 {formatNumber(probe.coverage_total)}
                  </span>
                  <span className="meta-pill">
                    有样本 {formatNumber(probe.coverage_measured)}
                  </span>
                  <span className="meta-pill">
                    端点确认 {formatNumber(probe.coverage_endpoint_verified)}
                  </span>
                  <span className="meta-pill">
                    CF 排除 {formatNumber(probe.coverage_excluded)}
                  </span>
                </div>
              )}
            </div>
          </div>
        ) : (
          <p className="muted">
            还没有定档。完成至少 3 天检测后出现等级；接入测量每小时运行一次。
          </p>
        )
      ) : probeQ.error ? (
        <p className="muted">暂时无法读取质量分布。</p>
      ) : (
        <SkeletonBlock lines={5} />
      )}
    </section>
  );
}

function GroupAssetCard({ groupKey, data }: { groupKey: "SELF_HOSTED" | "AIRPORT"; data?: GroupSummary }) {
  const statuses = data?.statuses || {};
  const up = (statuses.UP || 0) + (statuses.DEGRADED || 0);
  const archived = statuses.ARCHIVED || 0;
  const total = (data?.total || 0) - archived;
  const pctAvailable = total > 0 ? ((up / total) * 100).toFixed(1) + "%" : null;
  const rows: Array<[string, number, Tone, string]> = [
    ["可用", up, "ok", "AVAILABLE"],
    ["不可用", statuses.DOWN || 0, "bad", "DOWN"],
    ["未检测", statuses.UNKNOWN || 0, "mute", "UNKNOWN"],
    ["已过期", statuses.STALE || 0, "mute", "STALE"],
    ["不支持", statuses.UNSUPPORTED || 0, "mute", "UNSUPPORTED"],
    ...(archived > 0 ? [["已归档", archived, "mute", "ARCHIVED"] as [string, number, Tone, string]] : []),
  ];

  return (
    <section className="panel">
      <div className="panel-head">
        <div className="row-inline">
          <h2>{KIND_LABEL[groupKey]}节点</h2>
          {pctAvailable && <span className="meta-pill">可用率 {pctAvailable}</span>}
        </div>
        <a href={`#/nodes?node_group=${groupKey}&status=ALL`} className="card-action">
          查看全部
        </a>
      </div>
      <div className="big-stat">
        <span className="big-stat-num">{formatNumber(up)}</span>
        <span className="big-stat-of">/ {formatNumber(total)} 可用 · 检测资格 {formatNumber(data?.eligible || 0)}</span>
      </div>
      {total > 0 && (
        <div className="mini-stack-bar" aria-hidden="true">
          {up > 0 && <FlexSegment grow={up} className="bar-ok" />}
          {(statuses.DOWN || 0) > 0 && <FlexSegment grow={statuses.DOWN || 0} className="bar-bad" />}
          {Math.max(0, total - up - (statuses.DOWN || 0)) > 0 && (
            <FlexSegment grow={Math.max(0, total - up - (statuses.DOWN || 0))} className="bar-mute" />
          )}
        </div>
      )}
      <ul className="asset-mini-grid">
        {rows.map(([label, n, tone, status]) => (
          <li key={status}>
            <a href={`#/nodes?node_group=${groupKey}&status=${status}`} className="asset-mini-cell">
              <span className="asset-mini-label">
                <span className={`dot dot-${tone}`} aria-hidden="true" />
                <span>{label}</span>
              </span>
              <strong>{formatNumber(n)}</strong>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The second layer: measurements and history for when the numbers above raise a question. */
export function MoreData({
  ops,
  opsFailed,
  catalog,
  vantage,
  onVantage,
}: {
  ops: OverviewStatus | undefined;
  opsFailed: boolean;
  catalog: OverviewCatalog | undefined;
  vantage: Vantage | "";
  onVantage: (vantage: Vantage) => void;
}) {
  return (
    <div className="more-data">
      <ScanActivity ops={ops} failed={opsFailed} />
      <GradeSpread vantage={vantage} onVantage={onVantage} />
      {catalog && (
        <>
          <GroupAssetCard groupKey="SELF_HOSTED" data={catalog.groups?.SELF_HOSTED} />
          <GroupAssetCard groupKey="AIRPORT" data={catalog.groups?.AIRPORT} />
        </>
      )}
    </div>
  );
}
