import React, { useState } from "react";
import { ApiError, api } from "../../api/client";
import { errorText } from "../../lib/errors";
import { useApp } from "../../state/AppContext";
import type { BulkSourceResult } from "../../types/api";

const IMPORT_CHUNK = 100;

export function ImportSection({ onImported }: { onImported: () => void }) {
  const { syncSources, fail } = useApp();
  const [mode, setMode] = useState<"links" | "text">("links");
  const [urls, setUrls] = useState("");
  const [prefix, setPrefix] = useState("订阅");
  const [textName, setTextName] = useState("");
  const [textPayload, setTextPayload] = useState("");
  const [textKind, setTextKind] = useState("SELF_HOSTED");
  const [submitting, setSubmitting] = useState(false);
  const [progressText, setProgressText] = useState("");
  const [bulkReport, setBulkReport] = useState<{
    result: BulkSourceResult;
    stoppedError?: string;
  } | null>(null);
  const [textSavedId, setTextSavedId] = useState<string | null>(null);

  const submitLinks = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setBulkReport(null);
    setTextSavedId(null);

    const raw = urls.split("\n");
    const parts: Array<{ urls: string; start_line: number }> = [];
    let start = 0;
    let count = 0;
    raw.forEach((line, i) => {
      if (line.trim()) count += 1;
      if (count === IMPORT_CHUNK || i === raw.length - 1) {
        parts.push({ urls: raw.slice(start, i + 1).join("\n"), start_line: start + 1 });
        start = i + 1;
        count = 0;
      }
    });

    const agg: BulkSourceResult = { created: 0, duplicates: 0, invalid: 0, items: [] };
    let stoppedError: string | undefined;
    let savedLines = 0;
    try {
      for (const [idx, part] of parts.entries()) {
        if (!part.urls.trim()) continue;
        if (parts.length > 1) setProgressText(`保存中 ${idx + 1}/${parts.length}…`);
        const saved = await api<BulkSourceResult>("/sources/bulk", {
          method: "POST",
          body: { urls: part.urls, start_line: part.start_line, name_prefix: prefix },
        });
        agg.created += saved.created;
        agg.duplicates += saved.duplicates;
        agg.invalid += saved.invalid;
        agg.items.push(...saved.items);
        savedLines = part.start_line - 1 + part.urls.split("\n").length;
      }
    } catch (err) {
      stoppedError = errorText(err instanceof ApiError ? err.code : "OPERATION_FAILED");
    } finally {
      setSubmitting(false);
      setProgressText("");
    }

    setBulkReport({ result: agg, stoppedError });
    if (stoppedError) setUrls(raw.slice(savedLines).join("\n"));
    else if (agg.created > 0) setUrls("");
    if (agg.created > 0) onImported();
  };

  const submitRawText = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setBulkReport(null);
    setTextSavedId(null);
    try {
      const saved = await api<{ id: string }>("/sources", {
        method: "POST",
        body: { name: textName, payload: textPayload, kind: textKind, type: "RAW_TEXT" },
      });
      setTextSavedId(saved.id);
      setTextName("");
      setTextPayload("");
      onImported();
    } catch (err) {
      fail(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="card import-card">
      <div className="card-head">
        <h2>添加来源</h2>
        <div className="segmented segmented-sm" role="tablist" aria-label="导入方式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "links"}
            className={`seg-btn${mode === "links" ? " is-active" : ""}`}
            onClick={() => setMode("links")}
          >
            订阅链接 / Sub-Store API
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "text"}
            className={`seg-btn${mode === "text" ? " is-active" : ""}`}
            onClick={() => setMode("text")}
          >
            节点文本
          </button>
        </div>
      </div>

      {mode === "links" ? (
        <form className="stack" onSubmit={submitLinks}>
          <label className="field">
            <span className="field-label">订阅链接或 Sub-Store API（每行一个，数量不限）</span>
            <textarea
              className="textarea mono"
              rows={5}
              required
              placeholder={"https://example.com/sub?token=…\nhttps://substore.example.com/api/subs"}
              value={urls}
              onChange={(e) => setUrls(e.target.value)}
            />
            <span className="hint">
              保存后不会立即拉取；准备好后点击顶部“同步来源”。带流量信息的订阅会自动识别为机场。
            </span>
          </label>
          <div className="row-end-bar">
            <label className="field field-inline-sm">
              <span className="field-label">名称前缀</span>
              <input
                className="input"
                maxLength={60}
                value={prefix}
                onChange={(e) => setPrefix(e.target.value)}
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {progressText || (submitting ? "保存中…" : "保存链接")}
            </button>
          </div>
        </form>
      ) : (
        <form className="stack" onSubmit={submitRawText}>
          <div className="form-grid-2">
            <label className="field">
              <span className="field-label">名称</span>
              <input
                className="input"
                required
                maxLength={80}
                placeholder="例如：我的自建节点"
                value={textName}
                onChange={(e) => setTextName(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">类别</span>
              <select
                className="select"
                value={textKind}
                onChange={(e) => setTextKind(e.target.value)}
              >
                <option value="SELF_HOSTED">自建</option>
                <option value="AUTO">自动识别</option>
                <option value="AIRPORT">机场</option>
              </select>
            </label>
          </div>
          <label className="field">
            <span className="field-label">节点内容</span>
            <textarea
              className="textarea mono"
              rows={6}
              required
              placeholder="vless://…、trojan://… 每行一个，或粘贴 Clash / sing-box 配置"
              value={textPayload}
              onChange={(e) => setTextPayload(e.target.value)}
            />
            <span className="hint">适合自建节点。内容以明文保存在你的数据库中。</span>
          </label>
          <div className="row-end">
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? "保存中…" : "保存节点"}
            </button>
          </div>
        </form>
      )}

      {bulkReport && (
        <div className="stack-sm" aria-live="polite">
          {bulkReport.stoppedError && (
            <div className="callout callout-bad">
              保存到一半出错（{bulkReport.stoppedError}），之前的部分已保存，没保存的行还在输入框里，可直接重新提交。
            </div>
          )}
          <div className="callout callout-info row-between">
            <span>
              新增 <strong>{bulkReport.result.created}</strong> 个，已存在{" "}
              {bulkReport.result.duplicates} 个，无效 {bulkReport.result.invalid} 个。
            </span>
            {bulkReport.result.created > 0 && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() =>
                  void syncSources(
                    bulkReport.result.items
                      .filter((i) => i.status === "CREATED" && i.id)
                      .map((i) => i.id as string),
                  )
                }
              >
                立即同步这些来源
              </button>
            )}
          </div>
          {bulkReport.result.invalid > 0 && (
            <ul className="reason-list bad-text">
              {bulkReport.result.items
                .filter((i) => i.status === "INVALID")
                .map((i) => (
                  <li key={i.line}>
                    第 {i.line} 行：{errorText(i.error_code)}
                  </li>
                ))}
            </ul>
          )}
        </div>
      )}

      {textSavedId && (
        <div className="callout callout-info row-between" aria-live="polite">
          <span>节点文本已保存。</span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void syncSources([textSavedId])}
          >
            立即同步并解析
          </button>
        </div>
      )}
    </section>
  );
}
