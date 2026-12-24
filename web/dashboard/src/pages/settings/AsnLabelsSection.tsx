import { useMemo, useState } from "react";
import { api } from "../../api/client";
import { SearchField } from "../../components/ui";
import { formatNumber } from "../../lib/format";
import { useApp } from "../../state/AppContext";
import type { AsnLabelsResponse } from "../../types/api";

export function AsnLabelsSection({
  data,
  onUpdated,
}: {
  data: AsnLabelsResponse;
  onUpdated: () => void;
}) {
  const { toast, fail } = useApp();
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(20);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [savingAsn, setSavingAsn] = useState<number | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase().replace(/^as/, "");
    return data.observed.filter(
      (o) => !q || `${o.asn} ${o.organization || ""} ${o.label || ""}`.toLowerCase().includes(q),
    );
  }, [data.observed, search]);

  const handleSave = async (asn: number, value: string) => {
    setSavingAsn(asn);
    try {
      if (value.trim()) {
        await api(`/asn-labels/${asn}`, { method: "PUT", body: { label: value } });
      } else {
        await api(`/asn-labels/${asn}`, { method: "DELETE" });
      }
      toast("已更新，节点名称随之刷新。", "ok");
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[asn];
        return next;
      });
      onUpdated();
    } catch (err) {
      fail(err);
    } finally {
      setSavingAsn(null);
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2>落地 ASN 简称</h2>
      </div>
      <p className="hint">
        自动从运营商名称提取简称（如 WEBBING HONG KONG LIMITED → Webbing）。不满意可以在这里改，留空恢复自动。按节点数排列。
      </p>

      <SearchField
        value={search}
        onCommit={(v) => setSearch(v)}
        placeholder="搜索 ASN、运营商或简称…"
        ariaLabel="搜索 ASN"
        delay={120}
      />

      {filtered.length === 0 ? (
        <p className="muted small">没有匹配的 ASN</p>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">ASN</th>
                <th scope="col">运营商名称</th>
                <th scope="col" className="num">
                  节点
                </th>
                <th scope="col">自定义简称</th>
                <th scope="col" className="num">
                  操作
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.slice(0, limit).map((o) => {
                const baseline = o.overridden ? o.label : "";
                const currentVal = Object.hasOwn(drafts, o.asn) ? drafts[o.asn] : baseline;
                const dirty = currentVal !== baseline;
                return (
                  <tr key={o.asn}>
                    <td className="mono" data-label="ASN">
                      AS{o.asn}
                    </td>
                    <td data-label="运营商名称">
                      {o.organization || <span className="muted">未知</span>}
                    </td>
                    <td className="num" data-label="节点">
                      {formatNumber(o.nodes)}
                    </td>
                    <td data-label="简称">
                      <input
                        className="input input-sm"
                        aria-label={`AS${o.asn} 简称`}
                        placeholder={o.label}
                        value={currentVal}
                        onChange={(e) =>
                          setDrafts((prev) => ({ ...prev, [o.asn]: e.target.value }))
                        }
                      />
                    </td>
                    <td className="num" data-label="操作">
                      <button
                        type="button"
                        className={dirty ? "btn btn-primary btn-sm" : "btn btn-quiet btn-sm"}
                        disabled={!dirty || savingAsn === o.asn}
                        onClick={() => void handleSave(o.asn, currentVal)}
                      >
                        {savingAsn === o.asn ? "保存中…" : "保存"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {filtered.length > limit && (
        <div>
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            onClick={() => setLimit(Infinity)}
          >
            显示全部 {formatNumber(filtered.length)} 个 ASN
          </button>
        </div>
      )}
    </section>
  );
}
