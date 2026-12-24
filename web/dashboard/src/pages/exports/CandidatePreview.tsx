import { useEffect, useState } from "react";
import { ApiError, api } from "../../api/client";
import { errorText } from "../../lib/errors";
import { formatDate } from "../../lib/format";
import { nodeHref } from "../../lib/router";
import type { ExportFormat } from "../../types/api";

interface PreviewPage {
  count: number; at: string;
  items: Array<{id: string; short_id: string; position: number; previous?: boolean | null}>;
  comparison?: {version: number; added: number; removed: number} | null;
}

export function CandidatePreview({format, filters, profile}: {
  format: ExportFormat; filters: string; profile?: string;
}) {
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState<PreviewPage | null>(null);
  const [error, setError] = useState("");
  const size = 25;
  useEffect(() => {
    if (!open) return;
    let active = true;
    const params = new URLSearchParams({ offset: String(offset), limit: String(size) });
    if (profile) params.set("profile", profile);
    setResult(null);
    setError("");
    api<PreviewPage>(`/exports/preview/members?${params}`, {
      method: "POST", body: {format, filters: JSON.parse(filters)},
    }).then((page) => { if (active) setResult(page); }, (reason) => {
      if (active) setError(errorText(reason instanceof ApiError ? reason.code : "OPERATION_FAILED"));
    });
    return () => { active = false; };
  }, [open, offset, format, filters, profile]);
  return <div className="stack-xs">
    <button type="button" className="btn btn-sm" aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? "收起候选成员" : "预览候选成员"}</button>
    {open && (error ? <p role="alert">{error}</p> : !result ? <p role="status">正在读取候选成员…</p>
      : <><p className="small">{formatDate(result.at)} · 按当前筛选、排序和数量上限选出 {result.count} 个候选
        {result.comparison && ` · 与上次生成 v${result.comparison.version} 相比，新增 ${result.comparison.added}，移出 ${result.comparison.removed}`}</p>
        <ol start={offset+1}>{result.items.map((item) => <li key={item.id}><a href={nodeHref(item.id)} target="_blank" rel="noreferrer">{item.short_id}</a>
          {item.previous === false && " · 新增候选"}</li>)}</ol>
        {(offset > 0 || offset+size < result.count) && <div className="row-wrap">
          <button type="button" className="btn btn-sm" disabled={!offset} onClick={() => setOffset(offset-size)}>上一页</button>
          <button type="button" className="btn btn-sm" disabled={offset+size>=result.count} onClick={() => setOffset(offset+size)}>下一页</button>
        </div>}</>)}
  </div>;
}
