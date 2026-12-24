import React, { useState } from "react";
import { ChevronDown } from "lucide-react";
import { GradeBadge } from "../../components/ui";
import { formatDate, formatMs } from "../../lib/format";
import {
  ACCESS_EVIDENCE_LABEL,
  BAND_LABEL,
  VANTAGES,
  gradeEvidenceText,
  vantageName,
} from "../../lib/grades";
import { AccessMeasurements } from "./AccessMeasurements";
import type { NodeAccessData, NodeDetail, Vantage } from "../../types/api";
import { lossText } from "./WeekTimeline";

export function FoldSection({
  title,
  summary,
  defaultOpen = false,
  onOpen,
  children,
}: {
  title: string;
  summary?: string | null;
  defaultOpen?: boolean;
  onOpen?: () => void;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && onOpen) onOpen();
  };

  return (
    <section className={`card fold-card${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="fold-trigger"
        aria-expanded={open}
        onClick={toggle}
      >
        <div className="fold-title-group">
          <h2>{title}</h2>
          {summary && <span className="meta-pill">{summary}</span>}
        </div>
        <ChevronDown
          size={16}
          className={`fold-chevron${open ? " is-open" : ""}`}
          aria-hidden="true"
        />
      </button>
      {open && <div className="fold-body stack">{children}</div>}
    </section>
  );
}

export function AccessContent({
  node,
  access,
  vantage,
}: {
  node: NodeDetail;
  access: NodeAccessData;
  vantage: Vantage;
}) {
  const grades = access.grades || {};
  const chosen = grades[vantage];
  const ambiguous = (access.entry_candidates?.length || 0) > 1;
  const why = (v: Vantage) => {
    if (ambiguous) return "多个候选，未确认入口";
    if (access.icmp_only) return "UDP 入口 · 暂无参考样本";
    if (access.cloudflare) return "Cloudflare 入口：共用 CF 类结果";
    if (!access.target) return "无 IPv4 入口，未测";
    return v.startsWith("CN-") ? "等待晚高峰测量" : "等待测量";
  };

  return (
    <div className="stack">
      <div className="stack-xs">
        {node.quality_grade ? (
          <>
            <div className="row-wrap">
              <GradeBadge grade={node.quality_grade} vantage={vantage} />
              {vantage === "CN" && chosen?.grade !== "D" && chosen?.limiting_vantage && (
                <span className="muted small">短板 · {vantageName(chosen.limiting_vantage)}</span>
              )}
              <span className="tag">
                {gradeEvidenceText({...node, failed_vantages: chosen?.evidence?.failed_vantages ?? node.failed_vantages}, vantage)}
              </span>
            </div>
            {chosen?.reasons && chosen.reasons.length > 0 && (
              <ul className="reason-list">
                {chosen.reasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <p className="muted">
            {node.exit_asn === 13335 ? "CF 落地 · 不分级" : "当前暂无等级"}
          </p>
        )}
      </div>

      {ambiguous && <p className="callout">解析得到 {access.entry_candidates?.length} 个候选地址。实际使用的入口待确认。候选为 {access.entry_candidates?.join("、")}。</p>}
      {chosen && <p className="muted small">{chosen.evidence
        ? `策略 v${chosen.evidence.policy_version ?? "未知"} · 接入窗口（起点不含）${formatDate(chosen.evidence.window_start)} 至 ${formatDate(chosen.evidence.window_end)} · 日检 ${chosen.evidence.daily_from} 至 ${chosen.evidence.daily_to}（北京时间）`
        : "此历史等级未记录精确取样窗口及策略版本。"}
      </p>}
      {chosen?.evidence?.observation_id && chosen.evidence.observation_id !== access.observation_id &&
        <p className="callout">该等级基于上一次发布的入口观测，最新入口需等待重算。</p>}
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">视角</th>
              <th scope="col">等级</th>
              <th scope="col">样本范围</th>
              <th scope="col" className="num">
                RTT（晚高峰/中位）
              </th>
              <th scope="col" className="num">
                空闲 RTT
              </th>
              <th scope="col" className="num">
                丢包
              </th>
              <th scope="col" className="num">
                抖动
              </th>
              <th scope="col" className="num">
                性能样本（来源）
              </th>
              <th scope="col">同端点失败证据</th>
              <th scope="col">接入 / 稳定</th>
              <th scope="col">去程经过</th>
            </tr>
          </thead>
          <tbody>
            {VANTAGES.map(([v, name]) => {
              const g = grades[v];
              const trace = v.startsWith("CN-") ? access.traces?.[v] : undefined;
              return (
                <tr key={v} className={v === vantage ? "is-picked" : undefined}>
                  <td data-label="视角">
                    {v === vantage ? <strong>{name}</strong> : name}
                  </td>
                  <td data-label="等级">
                    {g ? <GradeBadge grade={g.grade} vantage={v} withVantage={false} /> : "—"}
                  </td>
                  <td data-label="样本范围">
                    {(g?.access_evidence && ACCESS_EVIDENCE_LABEL[g.access_evidence]) || "—"}
                    {g?.evidence?.direct_success_sources != null && <div className="muted small">
                      {v === "CN" ? "短板视角" : "此视角"}定档时段有 {g.evidence.direct_success_sources} 个端点成功来源
                    </div>}
                  </td>
                  <td className="num" data-label="RTT">
                    {g?.unreachable ? (
                      <span className="bad-text strong">入口重复失败</span>
                    ) : g?.peak_rtt_ms != null ? (
                      formatMs(g.peak_rtt_ms)
                    ) : (
                      <span className="muted small">{why(v)}</span>
                    )}
                  </td>
                  <td className="num" data-label="空闲 RTT">
                    {formatMs(g?.idle_rtt_ms)}
                  </td>
                  <td className="num" data-label="丢包">
                    {lossText(g?.loss)}
                  </td>
                  <td className="num" data-label="抖动">
                    {formatMs(g?.jitter_ms)}
                  </td>
                  <td className="num" data-label="样本">
                    {g ? `${g.samples}（${g.probes}）` : "—"}
                  </td>
                  <td data-label="同端点失败证据">
                    {v === "CN" && g?.evidence?.failed_vantages?.length
                      ? g.evidence.failed_vantages.map(vantageName).join("、")
                      : g?.evidence?.failure_count
                      ? <><span>{g.evidence.failure_count} 条 · {g.evidence.failure_sources} 个来源 · {g.evidence.failure_hours} 个小时桶</span>
                        <div className="muted small">首次 {formatDate(g.evidence.first_failure_at)} · 末次 {formatDate(g.evidence.last_failure_at)}</div>
                        <div className="muted small">本窗最近成功 {g.evidence.last_success_at ? formatDate(g.evidence.last_success_at) : "无记录"}</div></>
                      : g?.unreachable ? "旧等级未留存计数" : "—"}
                  </td>
                  <td data-label="接入/稳定">
                    {g
                      ? `${(g.access_band && BAND_LABEL[g.access_band]) || "未测"} / ${(g.stability_band && BAND_LABEL[g.stability_band]) || "不足"}`
                      : "—"}
                  </td>
                  <td data-label="去程经过">
                    {trace ? (
                      <span
                        className="mono small"
                        title={`测于 ${formatDate(trace.measured_at)}`}
                      >
                        {trace.hop_asns.map((x) => "AS" + x).join(" → ") || "未识别 ASN"}
                        <span className="muted small"> · {trace.reached ? "到达测量目标" : "仅中间跳点"} · 前缀 {access.prefix} · {formatDate(trace.measured_at)}</span>
                      </span>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <p className="hint">
        接入数据来自 Globalping 社区探针。大陆以北京时间晚高峰的 TCP
        样本定档，海外使用全天样本。入口范围见表，去程显示实测 ASN。稳定性来自美国 Runner 日检。
      </p>

      <AccessMeasurements key={access.observation_id || node.id} nodeId={node.id} access={access} vantage={vantage} />
    </div>
  );
}
