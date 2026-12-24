import { useMemo, useState } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import { useApiQuery } from "../api/client";
import { formatDate, formatNumber } from "../lib/format";
import type { PageName } from "../lib/router";
import type {
  ExportProfile,
  OverviewAttention,
  OverviewCatalog,
  OverviewRecovery,
  OverviewStatus,
  Vantage,
} from "../types/api";
import { MoreData } from "./overview/MoreData";
import { NodeFinder } from "./overview/NodeFinder";
import { SubscriptionsPanel } from "./overview/SubscriptionsPanel";
import { TodoPanel } from "./overview/TodoPanel";
import { systemChecks } from "./overview/health";
import { todoItems } from "./overview/todo";

const RETIRED = new Set(["REVOKED", "EXPIRED"]);

export function OverviewPage({
  params,
  go,
}: {
  params: URLSearchParams;
  go: (name: PageName, params?: Record<string, string>) => void;
}) {
  const vantage = (params.get("vantage") as Vantage | null) || "";
  const [moreOpen, setMoreOpen] = useState(Boolean(vantage));
  const statusQ = useApiQuery<OverviewStatus>("/overview/status");
  const recoveryQ = useApiQuery<OverviewRecovery>("/overview/recovery", { maxAge: 60000 });
  const attentionQ = useApiQuery<OverviewAttention>("/overview/attention");
  const catalogQ = useApiQuery<OverviewCatalog>("/overview/catalog");
  const exportsQ = useApiQuery<ExportProfile[]>("/exports");

  const ops = statusQ.data;
  const profiles = useMemo(
    () => exportsQ.data?.filter((p) => !RETIRED.has(p.status)),
    [exportsQ.data],
  );
  const checks = ops ? systemChecks(ops, recoveryQ.data, Boolean(recoveryQ.error)) : [];
  const subtitle = ops
    ? `状态更新于 ${formatDate(ops.observed_at)}`
    : statusQ.error
      ? "系统状态暂时无法读取"
      : "正在检查系统状态…";

  return (
    <div className="page">
      <header className="page-header">
        <h1 className="page-title">总览</h1>
        <div className="page-actions">
          <span className="page-subtitle" role="status">
            {subtitle}
          </span>
          <button type="button" className="btn" disabled={statusQ.refreshing} onClick={statusQ.refetch}>
            <RefreshCw size={14} className={statusQ.refreshing ? "spin" : undefined} />
            刷新
          </button>
        </div>
      </header>

      <div className="home-grid">
        <div className="home-main">
          <SubscriptionsPanel profiles={profiles} failed={Boolean(exportsQ.error)} />
          <NodeFinder catalog={catalogQ.data} failed={Boolean(catalogQ.error)} />
        </div>
        <TodoPanel
          items={todoItems(profiles ?? [], checks, attentionQ.data)}
          checks={checks}
          attention={attentionQ.data}
          pending={ops?.sources.pending ?? 0}
          loading={statusQ.loading || attentionQ.loading || exportsQ.loading}
          failed={Boolean(statusQ.error || attentionQ.error || exportsQ.error)}
        />
      </div>

      <div className="more-toggle">
        <button
          type="button"
          className="btn btn-quiet"
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen((open) => !open)}
        >
          <ChevronDown size={15} className={moreOpen ? "is-flipped" : undefined} />
          {moreOpen ? "收起详细数据" : "详细数据"}
        </button>
        <span className="muted small">检测记录、等级分布、自建和机场统计</span>
        {ops && (
          <a href="#/sources" className="muted-link small">
            来源 {formatNumber(ops.sources.total)} 个（{formatNumber(ops.sources.roots)} 个直接添加，
            {formatNumber(ops.sources.children)} 个由 Sub-Store 带来）
          </a>
        )}
      </div>
      {moreOpen && (
        <MoreData
          ops={ops}
          opsFailed={Boolean(statusQ.error)}
          catalog={catalogQ.data}
          vantage={vantage}
          onVantage={(key) => go("overview", { vantage: key })}
        />
      )}
    </div>
  );
}
