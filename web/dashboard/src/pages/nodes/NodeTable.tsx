import { useEffect, useRef } from "react";
import { QrCode } from "lucide-react";
import { GradeBadge, RouteChip, StatusBadge } from "../../components/ui";
import { NODE_COLUMNS, type NodeSortKey, type SortDir } from "../../lib/filters";
import {
  IP_TYPE_LABEL,
  classificationLabel,
  formatAgo,
  formatMs,
  operatorOf,
} from "../../lib/format";
import { gradeEvidenceText, isAvailableStatus, isCarrierVantage, vantageName } from "../../lib/grades";
import { nodeHref } from "../../lib/router";
import type { NodeListItem, Vantage } from "../../types/api";
import { nodeRowId } from "./useSteadyRow";

/** Narrower windows have no room for a list beside a node, so they open the full page. Same width in pages.css. */
const SPLIT_MIN_WIDTH = 1121;

const UDP_LABEL: Record<string, string> = {
  SUCCESS: "通",
  FAILED: "不通",
  NOT_SUPPORTED: "仅 TCP",
};

function IndeterminateCheckbox({
  checked,
  indeterminate,
  ariaLabel,
  onChange,
}: {
  checked: boolean;
  indeterminate: boolean;
  ariaLabel: string;
  onChange: (checked: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}

function GradeCell({ node, vantage }: { node: NodeListItem; vantage: Vantage }) {
  if (node.quality_grade) {
    const limiting =
      vantage === "CN" && node.quality_grade !== "D" && node.limiting_vantage
        ? `${vantageName(node.limiting_vantage)}短板`
        : null;
    const caption = [gradeEvidenceText(node, vantage), limiting,
      node.stability_band && `稳定 ${node.stability_band}`].filter(Boolean).join(" · ");
    return (
      <div className="grade-cell">
        <div className="grade-cell-main">
          <GradeBadge grade={node.quality_grade} vantage={vantage} withVantage={false} />
          {node.status === "DEGRADED" && <StatusBadge status={node.status} />}
        </div>
        {caption && <span className="grade-cell-caption">{caption}</span>}
      </div>
    );
  }
  if (isAvailableStatus(node.status)) {
    return (
      <span
        className="ungraded-pill"
        title={node.exit_asn === 13335 ? "落地是 Cloudflare：不测、不分级" : "下次计算等级时补上"}
      >
        {node.exit_asn === 13335 ? "CF 落地" : "未分级"}
      </span>
    );
  }
  return <StatusBadge status={node.status} />;
}

function LatencyCell({ node }: { node: NodeListItem }) {
  if (!node.quality_grade) return <span className="faint">—</span>;
  if (node.unreachable) return <span className="bad-text strong">入口重复失败</span>;
  if (node.peak_rtt_ms == null) {
    return (
      <span
        className="faint"
        title={node.icmp_only ? "UDP 入口，按同网段测" : "还没有测量样本"}
      >
        未测
      </span>
    );
  }
  return (
    <div className="rtt-cell">
      <strong>{formatMs(node.peak_rtt_ms)}</strong>
      {node.peak_loss != null && (
        <span className={node.peak_loss > 0.03 ? "rtt-loss bad-text" : "rtt-loss"}>
          丢 {(node.peak_loss * 100).toFixed(1)}%
        </span>
      )}
    </div>
  );
}

function UdpCell({ node }: { node: NodeListItem }) {
  if (!node.udp || node.udp === "NOT_RUN") {
    return (
      <span
        className="faint"
        title={isAvailableStatus(node.status) ? "下次每日检测后显示" : "节点当前不可用"}
      >
        —
      </span>
    );
  }
  const title =
    node.udp === "SUCCESS"
      ? `UDP 往返约 ${node.udp_ms} ms（STUN/DNS 经节点转发）`
      : node.udp === "FAILED"
        ? "多次重试仍收不到 UDP 回包"
        : "节点配置声明只走 TCP";
  return (
    <span className={`udp-pill udp-${node.udp}`} title={title}>
      <span className="udp-dot" aria-hidden="true" />
      <span>{UDP_LABEL[node.udp] || node.udp}</span>
    </span>
  );
}

export function NodeTable({
  nodes,
  vantage,
  sortKey,
  sortDir,
  onSort,
  selectedIds,
  onToggleIds,
  onShare,
  onNavigateDetail,
  hideOperator = false,
  selectAllLabel = "选择本页节点",
  wrapClassName = "table-wrap nodes-table-wrap",
  pickedId = null,
  onPick,
}: {
  nodes: NodeListItem[];
  vantage: Vantage;
  sortKey: NodeSortKey;
  sortDir: SortDir;
  onSort: (key: NodeSortKey) => void;
  selectedIds: Set<string>;
  onToggleIds: (ids: string[], checked: boolean) => void;
  onShare: (node: NodeListItem) => void;
  onNavigateDetail: (node: NodeListItem) => void;
  hideOperator?: boolean;
  selectAllLabel?: string;
  wrapClassName?: string;
  /** With a node open beside the table, only the columns needed for comparing stay. */
  pickedId?: string | null;
  onPick?: (id: string) => void;
}) {
  const narrow = Boolean(pickedId);
  const rowIds = nodes.map((n) => n.id);
  const pickedCount = rowIds.filter((id) => selectedIds.has(id)).length;
  const allChecked = rowIds.length > 0 && pickedCount === rowIds.length;
  const someChecked = pickedCount > 0 && pickedCount < rowIds.length;

  const sortHeader = (key: NodeSortKey, extraClass = "") => {
    const baseLabel = NODE_COLUMNS[key].label;
    const title =
      key === "rtt"
        ? vantage === "CN"
          ? "三网短板 RTT"
          : isCarrierVantage(vantage)
            ? `${vantageName(vantage)}晚高峰`
            : `${vantageName(vantage)}延迟`
        : key === "grade"
          ? `等级 · ${vantageName(vantage)}`
          : baseLabel;
    const active = sortKey === key;
    return (
      <th
        scope="col"
        className={extraClass || undefined}
        aria-sort={active ? (sortDir === "asc" ? "ascending" : "descending") : undefined}
      >
        <button
          type="button"
          className={`sort-btn${active ? " is-active" : ""}`}
          onClick={() => onSort(key)}
        >
          <span>{title}</span>
          <span className="sort-mark" aria-hidden="true">
            {active ? (sortDir === "asc" ? "↑" : "↓") : "↕"}
          </span>
        </button>
      </th>
    );
  };

  return (
    <div className={wrapClassName}>
      <table className="data-table nodes-table">
        <thead>
          <tr>
            <th className="col-pick">
              <IndeterminateCheckbox
                checked={allChecked}
                indeterminate={someChecked}
                ariaLabel={selectAllLabel}
                onChange={(checked) => onToggleIds(rowIds, checked)}
              />
            </th>
            {sortHeader("name")}
            {sortHeader("grade")}
            {sortHeader("rtt", "num")}
            {!narrow && sortHeader("udp")}
            {sortHeader("avail")}
            {!narrow && sortHeader("route")}
            {!hideOperator && !narrow && sortHeader("operator", "col-operator")}
            {!narrow && sortHeader("http", "num")}
            {!narrow && sortHeader("checked", "num")}
          </tr>
        </thead>
        <tbody>
          {nodes.map((n) => {
            const picked = selectedIds.has(n.id);
            const flags = n.identity_flags || 0;
            const ipType = n.exit_ip_type
              ? IP_TYPE_LABEL[n.exit_ip_type] + (n.exit_ip_proxy ? "·代理标记" : "")
              : "";
            const baseMeta = [n.short_id, n.protocol, classificationLabel(n), ipType].filter(Boolean);
            const flagBadges: Array<{ text: string; tone: "info" | "warn" | "mute" }> = [];
            if ((n.server_node_count || 0) > 1) {
              flagBadges.push({ text: `同 IP ×${n.server_node_count}`, tone: "info" });
            }
            if (flags & 6) flagBadges.push({ text: "归属有分歧", tone: "warn" });
            if (flags & 8) flagBadges.push({ text: "历史落地", tone: "warn" });
            if (!n.enabled) flagBadges.push({ text: "已停用", tone: "mute" });
            if (!n.present_source_count) flagBadges.push({ text: "上游已移除", tone: "mute" });

            const asn = n.exit_asn ? `AS${n.exit_asn}` : "";
            const opName = operatorOf(n);
            const availRatio = n.checked_7d ? (n.avail_7d || 0) / n.checked_7d : null;
            const availClass =
              availRatio == null
                ? ""
                : availRatio >= 1
                  ? " is-full"
                  : availRatio < 0.7
                    ? " is-low"
                    : "";

            return (
              <tr
                key={n.id}
                id={nodeRowId(n.id)}
                className={
                  `${!n.enabled ? "is-dim " : ""}${picked ? "is-picked " : ""}${pickedId === n.id ? "is-open" : ""}`.trim() ||
                  undefined
                }
              >
                <td className="col-pick">
                  <input
                    type="checkbox"
                    checked={picked}
                    aria-label={`选择 ${n.name}`}
                    onChange={(e) => onToggleIds([n.id], e.target.checked)}
                  />
                </td>
                <td className="col-node-name" data-label="节点">
                  <div className="node-row-head">
                    <a
                      href={nodeHref(n.id, vantage)}
                      className="node-link"
                      aria-current={pickedId === n.id || undefined}
                      onClick={(e) => {
                        const newTab = e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;
                        if (onPick && !newTab && window.innerWidth >= SPLIT_MIN_WIDTH) {
                          e.preventDefault();
                          onPick(n.id);
                        } else {
                          onNavigateDetail(n);
                        }
                      }}
                    >
                      <span className="node-title" title={n.name}>
                        {n.name}
                      </span>
                      <span className="node-meta">
                        <span className="node-meta-inline">{baseMeta.join(" · ")}</span>
                        {flagBadges.map((b, idx) => (
                          <span key={idx} className={`flag-chip flag-${b.tone}`}>
                            {b.text}
                          </span>
                        ))}
                      </span>
                    </a>
                    <button
                      type="button"
                      className="btn-icon node-qr-btn"
                      aria-label={`二维码 · ${n.name}`}
                      title="二维码 / 分享"
                      onClick={() => onShare(n)}
                    >
                      <QrCode size={15} />
                    </button>
                  </div>
                </td>
                <td data-label="等级">
                  <GradeCell node={n} vantage={vantage} />
                </td>
                <td
                  className="num"
                  data-label={
                    vantage === "CN" ? "短板入口 RTT" : isCarrierVantage(vantage) ? "晚高峰" : "延迟"
                  }
                >
                  <LatencyCell node={n} />
                </td>
                {!narrow && (
                  <td data-label="UDP">
                    <UdpCell node={n} />
                  </td>
                )}
                <td data-label="7 天可用">
                  {n.checked_7d ? (
                    <span
                      className={`avail-pill${availClass}`}
                      title={`7 天内检测 ${n.checked_7d} 天，${n.avail_7d} 天可用`}
                    >
                      {n.avail_7d}/{n.checked_7d} 天
                    </span>
                  ) : (
                    <span className="faint">—</span>
                  )}
                </td>
                {!narrow && (
                  <>
                    <td
                      data-label="入口 / 落地"
                      title="IP 数据库归属，不代表已验证的物理中转路线"
                    >
                      <RouteChip entry={n.entry_country} exit={n.exit_country} withFlags />
                    </td>
                    {!hideOperator && (
                      <td className="col-operator" data-label="落地运营商">
                        {!n.exit_asn ? (
                          <span className="faint">—</span>
                        ) : !opName || opName === asn ? (
                          <span className="op-name mono">{asn}</span>
                        ) : (
                          <div className="op-cell">
                            <span className="op-name" title={opName}>
                              {opName}
                            </span>
                            <span className="op-asn mono">{asn}</span>
                          </div>
                        )}
                      </td>
                    )}
                    <td className="num" data-label="本次 HTTP">
                      {n.last_checked_at ? <details>
                        <summary aria-label="查看检测耗时">{formatMs(n.current_http_ms)}</summary>
                        <div>整个尝试 {formatMs(n.attempt_ms)}</div>
                        {n.success_http_at ? <div>最近成功 {formatMs(n.success_http_ms)} · {formatAgo(n.success_http_at)}</div>
                          : n.current_http_ms == null && n.retained_http_ms != null && <div>历史留存 {formatMs(n.retained_http_ms)} · 时间未知</div>}
                      </details> : "—"}
                    </td>
                    <td className="num muted" data-label="最近检测">
                      {formatAgo(n.last_checked_at)}
                    </td>
                  </>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
