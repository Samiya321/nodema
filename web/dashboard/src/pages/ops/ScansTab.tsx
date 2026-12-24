import { useState } from "react";
import { Play } from "lucide-react";
import { api, useApiQuery } from "../../api/client";
import { EmptyState, ErrorState, SkeletonBlock, StatusBadge } from "../../components/ui";
import { errorText } from "../../lib/errors";
import {
  KIND_LABEL,
  SCAN_KIND_LABEL,
  formatDate,
  formatDuration,
  formatNumber,
} from "../../lib/format";
import { scanHref } from "../../lib/router";
import { useApp } from "../../state/AppContext";
import type { ScanRunItem } from "../../types/api";

export function ScansTab() {
  const { toast, fail, refreshPipeline } = useApp();
  const { data: runs, error, loading, refetch } = useApiQuery<ScanRunItem[]>("/scans");
  const [retryingId, setRetryingId] = useState<string | null>(null);

  const handleRetry = async (run: ScanRunItem) => {
    setRetryingId(run.id);
    try {
      const res = await api<{ dispatched?: boolean }>(`/scans/${encodeURIComponent(run.id)}/retry`, {
        method: "POST",
      });
      toast(res.dispatched ? "已提交继续执行。" : "该批次已完成。", "ok");
      void refreshPipeline();
      refetch();
    } catch (err) {
      fail(err);
    } finally {
      setRetryingId(null);
    }
  };

  if (loading && !runs) {
    return (
      <section className="card">
        <SkeletonBlock lines={6} />
      </section>
    );
  }
  if (error && !runs) {
    return (
      <section className="card">
        <ErrorState message={errorText(error.code)} onRetry={refetch} />
      </section>
    );
  }

  const list = runs || [];
  const latestComplete = list.find((r) => r.kind === "DAILY" && r.status === "COMPLETED");

  return (
    <div className="stack">
      {latestComplete && (
        <p className="muted small">
          最近完整日检：{latestComplete.scan_date} · 完成于 {formatDate(latestComplete.finished_at)}
        </p>
      )}

      {list.length === 0 ? (
        <section className="card">
          <EmptyState
            title="还没有检测记录"
            hint="点击顶部“开始检测”选择范围启动一次检测。"
          />
        </section>
      ) : (
        <div className="table-card">
          <div className="table-wrap table-wrap-flush">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">日期</th>
                  <th scope="col">类型</th>
                  <th scope="col">范围</th>
                  <th scope="col">状态</th>
                  <th scope="col" className="num">
                    节点
                  </th>
                  <th scope="col">开始时间</th>
                  <th scope="col">耗时</th>
                  <th scope="col" className="num">
                    操作
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.map((r) => (
                  <tr key={r.id}>
                    <td data-label="日期">
                      <a href={scanHref(r.id)} className="row-title">
                        {r.scan_date}
                      </a>
                    </td>
                    <td data-label="类型">{SCAN_KIND_LABEL[r.kind] || r.kind}</td>
                    <td data-label="范围">{KIND_LABEL[r.scope] || "全部"}</td>
                    <td data-label="状态">
                      <StatusBadge status={r.status} />
                    </td>
                    <td className="num" data-label="节点">
                      {formatNumber(r.node_count)}
                    </td>
                    <td className="muted small" data-label="开始时间">
                      {formatDate(r.started_at)}
                    </td>
                    <td className="muted small" data-label="耗时">
                      {formatDuration(r.started_at, r.finished_at)}
                    </td>
                    <td className="num" data-label="操作">
                      {r.status !== "COMPLETED" && !r.archived_at ? (
                        <button
                          type="button"
                          className="btn btn-quiet btn-sm"
                          disabled={retryingId === r.id}
                          onClick={() => void handleRetry(r)}
                        >
                          <Play size={12} /> 继续执行
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
