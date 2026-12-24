import { ArrowLeft } from "lucide-react";
import { useApiQuery } from "../../api/client";
import { CopyPageLinkButton, ErrorState, SkeletonBlock, StatusBadge } from "../../components/ui";
import { errorText } from "../../lib/errors";
import { KIND_LABEL, SCAN_KIND_LABEL, formatNumber } from "../../lib/format";
import { scanHref } from "../../lib/router";
import type { ScanRunItem } from "../../types/api";

export function ScanDetailView({ scanId }: { scanId: string }) {
  const { data: run, error, loading, refetch } = useApiQuery<ScanRunItem>(
    `/scans/${encodeURIComponent(scanId)}`,
    { cached: false, keepPrevious: false },
  );

  if (loading) {
    return (
      <div className="page">
        <a href="#/ops" className="back-link">
          <ArrowLeft size={15} /> 返回检测记录
        </a>
        <section className="card">
          <SkeletonBlock lines={5} />
        </section>
      </div>
    );
  }

  if (error || !run) {
    return (
      <div className="page">
        <a href="#/ops" className="back-link">
          <ArrowLeft size={15} /> 返回检测记录
        </a>
        <section className="card">
          <ErrorState message={errorText(error?.code)} onRetry={refetch} />
        </section>
      </div>
    );
  }

  const completed = run.items?.DONE || 0;

  return (
    <div className="page">
      <a href="#/ops" className="back-link">
        <ArrowLeft size={15} />
        <span>返回检测记录</span>
      </a>

      <header className="page-header">
        <div>
          <h1 className="page-title">
            {run.scan_date} {SCAN_KIND_LABEL[run.kind] || run.kind}检测
          </h1>
        </div>
        <CopyPageLinkButton href={scanHref(scanId)} />
      </header>

      <section className="card">
        <dl className="kv-list">
          <dt>范围</dt>
          <dd>{KIND_LABEL[run.scope] || "全部"}</dd>
          <dt>状态</dt>
          <dd>
            <StatusBadge status={run.status} />
          </dd>
          <dt>完成 / 待完成</dt>
          <dd>
            {formatNumber(completed)} / {formatNumber(Math.max(0, run.node_count - completed))}
          </dd>
          <dt>问题</dt>
          <dd>
            {run.error_summary?.incomplete_shards?.length
              ? `未完成分片 ${run.error_summary.incomplete_shards.join("、")}`
              : "—"}
          </dd>
        </dl>
      </section>

      <div className="table-card">
        <div className="table-wrap table-wrap-flush">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">分片</th>
                <th scope="col">状态</th>
                <th scope="col" className="num">
                  完成 / 计划
                </th>
                <th scope="col" className="num">
                  失败
                </th>
                <th scope="col">原因</th>
              </tr>
            </thead>
            <tbody>
              {(run.shards || []).map((s) => (
                <tr key={s.shard_no}>
                  <td data-label="分片">#{s.shard_no}</td>
                  <td data-label="状态">
                    <StatusBadge status={s.status} />
                  </td>
                  <td className="num" data-label="完成 / 计划">
                    {formatNumber(s.completed_count)} / {formatNumber(s.planned_count)}
                  </td>
                  <td className="num" data-label="失败">
                    {formatNumber(s.failed_count)}
                  </td>
                  <td data-label="原因">
                    {s.error_summary?.code ? errorText(s.error_summary.code) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <p className="hint">
        未完成的批次里，已确认可用的节点会先发布；失败结果要等批次完整后才发布，避免环境故障把节点误判为不可用。
      </p>
    </div>
  );
}
