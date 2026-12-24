import { useState } from "react";
import { useApiQuery } from "../../api/client";
import { ErrorState } from "../../components/ui";
import { errorText } from "../../lib/errors";
import { formatDate, formatMs } from "../../lib/format";
import { vantageName } from "../../lib/grades";
import type { AccessMeasurement, NodeAccessData, Vantage } from "../../types/api";

function MeasurementTable({ rows, target }: { rows: AccessMeasurement[]; target?: string | null }) {
  return <div className="table-wrap"><table className="data-table">
    <thead><tr>{["测量时间", "视角", "范围", "探针来源", "收到 / 发送", "平均 RTT", "测量记录"].map(
      (title) => <th scope="col" key={title}>{title}</th>
    )}</tr></thead>
    <tbody>{rows.map((row) => <tr key={row.id}>
      <td data-label="测量时间">{formatDate(row.measured_at)}</td>
      <td data-label="视角">{row.purpose === "REACH" ? "大陆可达检查" : vantageName(row.vantage)}{row.peak && " · 晚高峰"}</td>
      <td data-label="范围">{row.target === target ? "本入口" : "参考入口"} · {row.protocol}</td>
      <td data-label="探针来源">{[row.probe_city, row.probe_asn && `AS${row.probe_asn}`].filter(Boolean).join(" · ") || "未知"}</td>
      <td data-label="收到 / 发送">{row.received} / {row.sent}</td>
      <td data-label="平均 RTT">{formatMs(row.rtt_avg)}</td>
      <td data-label="测量记录">{row.measurement_id ? <a
        href={`https://api.globalping.io/v1/measurements/${encodeURIComponent(row.measurement_id)}`}
        target="_blank" rel="noreferrer">查看结果 #{row.id}</a> : `#${row.id}`}</td>
    </tr>)}</tbody>
  </table></div>;
}

type Cursor = NonNullable<NodeAccessData["next_cursor"]>;

export function AccessMeasurements({ nodeId, access, vantage }: { nodeId: string; access: NodeAccessData; vantage: Vantage }) {
  const [section, setSection] = useState<"endpoint" | "prefix">("endpoint");
  const [cursors, setCursors] = useState<Cursor[]>([]);
  const cursor = cursors.at(-1);
  const params = new URLSearchParams({ section });
  if (cursor) {
    params.set("before_at", cursor.at);
    params.set("before_id", cursor.id);
  }
  const firstPage = section === "endpoint" && !cursor;
  const query = useApiQuery<NodeAccessData>(firstPage ? null : `/nodes/${encodeURIComponent(nodeId)}/access?${params}`, {keepPrevious: false});
  const page = firstPage ? access : query.data;
  const changed = page && page.observation_id !== access.observation_id;
  const grade = access.grades?.[vantage];
  const carriers = grade?.evidence?.failed_vantages;
  const scopes = carriers?.length ? carriers : [vantage];
  const ids = new Set(scopes.flatMap((view) => access.grades?.[view]?.evidence?.witness_ids || []));
  const witnesses = (access.witnesses || []).filter((row) => ids.has(row.id));
  if (!access.target && !witnesses.length) return null;
  return <div className="stack">
    {ids.size > 0 && <div>
      <h3>{vantageName(vantage)}定档样本摘录</h3>
      {witnesses.length > 0 && <MeasurementTable rows={witnesses} target={grade?.evidence?.target} />}
      {witnesses.length < ids.size && <p className="muted small">{ids.size - witnesses.length} 条原始样本已超出保留范围。</p>}
    </div>}
    {access.target && <details className="nested-details"><summary>浏览保留的接入测量</summary>
      <div className="row-wrap">{(["endpoint", "prefix"] as const).map((value) => <button
        type="button" className="btn btn-sm" key={value} aria-pressed={section === value}
        onClick={() => { setSection(value); setCursors([]); }}>
        {value === "endpoint" ? "本入口" : "同前缀其他入口"}
      </button>)}</div>
      {!firstPage && query.error ? <ErrorState message={errorText(query.error.code)} onRetry={query.refetch} />
        : changed ? <p className="muted">入口观测已更新，请重新打开详情查看新一轮结果。</p>
        : !page || page.section !== section ? <p className="muted">读取测量中…</p>
        : page.measurements?.length ? <MeasurementTable rows={page.measurements} target={page.target} />
        : <p className="muted">此范围暂无保留记录。</p>}
      <div className="row-wrap">
        <button type="button" className="btn btn-sm" disabled={!cursor}
          onClick={() => setCursors((old) => old.slice(0,-1))}>上一页</button>
        <span>第 {cursors.length + 1} 页</span>
        <button type="button" className="btn btn-sm" disabled={!page?.next_cursor || changed || page.section !== section || (!firstPage && query.loading)}
          onClick={() => { if (page?.next_cursor) setCursors([...cursors, page.next_cursor]); }}>下一页</button>
      </div>
    </details>}
  </div>;
}
