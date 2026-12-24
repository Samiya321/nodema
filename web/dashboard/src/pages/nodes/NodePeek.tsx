import type { ReactNode } from "react";
import { Play, Power, QrCode, X } from "lucide-react";
import { useApiQuery } from "../../api/client";
import { ErrorState, GradeBadge, RouteChip, SkeletonBlock, StatusBadge } from "../../components/ui";
import { errorText } from "../../lib/errors";
import {
  IP_TYPE_LABEL,
  classificationLabel,
  countryName,
  formatAgo,
  formatMs,
  formatPercent,
} from "../../lib/format";
import { gradeEvidenceText, vantageName } from "../../lib/grades";
import { exportHref, nodeHref } from "../../lib/router";
import { useApp } from "../../state/AppContext";
import type { NodeDetail, NodeListItem, Vantage } from "../../types/api";
import { WeekTimeline } from "./WeekTimeline";
import { useNodeToggle } from "./useNodeToggle";

const UDP_TEXT: Record<string, string> = {
  SUCCESS: "通",
  FAILED: "不通",
  NOT_SUPPORTED: "仅 TCP",
};

function gradeFact(node: NodeDetail, vantage: Vantage): ReactNode {
  if (!node.quality_grade) return node.exit_asn === 13335 ? "落地是 Cloudflare，不分级" : "暂无";
  const weakest =
    vantage === "CN" && node.quality_grade !== "D" && node.limiting_vantage
      ? `，${vantageName(node.limiting_vantage)}最弱`
      : "";
  return (
    <>
      <GradeBadge grade={node.quality_grade} vantage={vantage} withVantage={false} />
      <span className="muted small">
        {gradeEvidenceText(node, vantage)}
        {weakest}
      </span>
    </>
  );
}

function latencyFact(row: NodeListItem | undefined): string {
  if (!row?.quality_grade) return "—";
  if (row.unreachable) return "入口重复失败";
  if (row.peak_rtt_ms == null) return "未测";
  return row.peak_loss == null
    ? formatMs(row.peak_rtt_ms)
    : `${formatMs(row.peak_rtt_ms)}，丢包 ${formatPercent(row.peak_loss)}`;
}

function exitFact(node: NodeDetail): string {
  const place = [node.exit_country && countryName(node.exit_country), node.exit_ip_city]
    .filter(Boolean)
    .join(" ");
  const type = node.exit_ip_type ? IP_TYPE_LABEL[node.exit_ip_type] : null;
  return [place, node.exit_asn_org || node.exit_isp, type].filter(Boolean).join("，") || "未知";
}

function PeekBody({
  node,
  row,
  onFullDetail,
  refetch,
}: {
  node: NodeDetail;
  row: NodeListItem | undefined;
  onFullDetail: () => void;
  refetch: () => void;
}) {
  const { testNodes, openShareNode } = useApp();
  const { toggling, toggle } = useNodeToggle(node, refetch);
  const vantage: Vantage = node.vantage || "CN";
  const udp = (node.udp_state && UDP_TEXT[node.udp_state]) || "未测";
  const facts: Array<[string, ReactNode]> = [
    [`等级（${vantageName(vantage)}）`, gradeFact(node, vantage)],
    ["延迟", latencyFact(row)],
    ["近 7 天可用", node.checked_7d ? `${node.avail_7d ?? 0}/${node.checked_7d} 天` : "—"],
    ["UDP", node.udp_state === "SUCCESS" && node.udp_ms != null ? `${udp}，${formatMs(node.udp_ms)}` : udp],
    ["网页耗时", formatMs(node.published_observation?.http_duration_ms)],
    ["落地", exitFact(node)],
    ["归属", classificationLabel(node)],
    ["最近检测", formatAgo(node.last_checked_at)],
    [
      "所在订阅",
      node.exports?.length ? (
        <span className="peek-links">
          {node.exports.map((ex) => (
            <a key={ex.id} href={exportHref(ex.id)}>
              {ex.name}
            </a>
          ))}
        </span>
      ) : (
        "没有"
      ),
    ],
  ];

  return (
    <>
      <div className="row-wrap">
        <StatusBadge status={node.status} />
        {!node.enabled && <StatusBadge label="已停用" tone="mute" />}
        <RouteChip entry={node.entry_country} exit={node.exit_country} withFlags />
        <span className="muted small">{node.protocol}</span>
      </div>
      <div className="row-wrap">
        <button type="button" className="btn btn-primary" onClick={() => openShareNode(node)}>
          <QrCode size={14} /> 扫码
        </button>
        <button
          type="button"
          className="btn"
          disabled={node.eligible === false}
          onClick={() => void testNodes([node.id])}
        >
          <Play size={14} /> 检测
        </button>
        <button type="button" className="btn" disabled={toggling} onClick={() => void toggle()}>
          <Power size={14} /> {node.enabled ? "停用" : "启用"}
        </button>
      </div>
      <dl className="peek-facts">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <WeekTimeline days={node.observations?.days} />
      <a href={nodeHref(node.id, vantage)} className="peek-more" onClick={onFullDetail}>
        完整详情：测量明细、来源和检测历史
      </a>
    </>
  );
}

/** The selected node beside the list. The full page stays one click away. */
export function NodePeek({
  id,
  vantage,
  row,
  onClose,
  onFullDetail,
}: {
  id: string;
  vantage: Vantage;
  row: NodeListItem | undefined;
  onClose: () => void;
  onFullDetail: () => void;
}) {
  const { data, error, refetch } = useApiQuery<NodeDetail>(
    `/nodes/${encodeURIComponent(id)}?vantage=${encodeURIComponent(vantage)}`,
    { cached: false, keepPrevious: false },
  );
  return (
    <aside className="card node-peek" aria-label="节点详情">
      <div className="peek-head">
        <h2>{data?.name || row?.name || "节点详情"}</h2>
        <button type="button" className="btn-icon" aria-label="关闭节点详情" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      {data ? (
        <PeekBody node={data} row={row} onFullDetail={onFullDetail} refetch={refetch} />
      ) : error ? (
        <ErrorState message={errorText(error.code)} onRetry={refetch} />
      ) : (
        <SkeletonBlock lines={8} />
      )}
    </aside>
  );
}
