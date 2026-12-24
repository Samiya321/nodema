import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { ApiError, api } from "../../api/client";
import { Modal } from "../../components/ui";
import { errorText } from "../../lib/errors";
import {
  ADVANCED_FILTERS,
  BOOL_KEYS,
  EXPORT_BASIC_KEYS,
  EXPORT_FILTER_KEYS,
  EXPORT_SORTS,
  PERCENT_KEYS,
  PROTOCOLS,
} from "../../lib/filters";
import { formatNumber, percentToRatio, ratioToPercent } from "../../lib/format";
import { BUCKET_TEXT, VANTAGES } from "../../lib/grades";
import { sourceHref } from "../../lib/router";
import { useApp } from "../../state/AppContext";
import type {
  ExportFilterSpec,
  ExportFormat,
  ExportProfile,
  ProviderItem,
  QualityBucket,
  Vantage,
} from "../../types/api";
import { FORMATS } from "./formats";
import { CandidatePreview } from "./CandidatePreview";
import { CURATED_DEFAULTS, CURATED_RULES, isCurated } from "./curated";

export function ExportFormModal({
  providers,
  profile,
  fallbackVantage,
  seed,
  onClose,
  onSaved,
}: {
  providers: ProviderItem[];
  profile: ExportProfile | null;
  fallbackVantage: Vantage;
  seed: ExportFilterSpec;
  onClose: () => void;
  onSaved: (result: ExportProfile) => void;
}) {
  const { fail } = useApp();
  const startCurated = profile ? isCurated(profile.filter_spec) : Object.keys(seed).length === 0;
  const initialSpec = useMemo<ExportFilterSpec>(
    () => profile?.filter_spec || (startCurated ? { ...CURATED_RULES, ...CURATED_DEFAULTS } : seed),
    [profile, seed, startCurated],
  );
  const [curated, setCurated] = useState(startCurated);

  const [name, setName] = useState(profile?.name || "我的订阅");
  const [format, setFormat] = useState<ExportFormat>(profile?.format || "mihomo");
  const [expiry, setExpiry] = useState(profile?.expires_at ? "keep" : "");
  const [nodeGroup, setNodeGroup] = useState<string>(initialSpec.node_group || "");
  const [providerId, setProviderId] = useState<string>(initialSpec.provider_id || "");
  const [exitCountry, setExitCountry] = useState<string>(initialSpec.exit_country || "");
  const [protocol, setProtocol] = useState<string>(initialSpec.protocol || "");
  const [q, setQ] = useState<string>(initialSpec.q || "");
  const [vantage, setVantage] = useState<Vantage>(initialSpec.vantage || fallbackVantage);
  const [minGrade, setMinGrade] = useState<string>(initialSpec.min_quality_grade || "");
  const [buckets, setBuckets] = useState<Set<QualityBucket>>(
    () => new Set(initialSpec.quality_buckets || []),
  );
  const [sourceId, setSourceId] = useState<string>(initialSpec.source_id || "");
  const [bestPerServer, setBestPerServer] = useState<boolean>(Boolean(initialSpec.best_per_server));
  const [sort, setSort] = useState<string>(initialSpec.sort || "quality_grade:asc");
  const [limit, setLimit] = useState<string>(
    initialSpec.limit && initialSpec.limit < 100000 ? String(initialSpec.limit) : "",
  );
  const [perCountry, setPerCountry] = useState<string>(
    initialSpec.max_per_country ? String(initialSpec.max_per_country) : "",
  );
  const [enabledFilter, setEnabledFilter] = useState<string>(
    initialSpec.enabled == null ? "" : String(initialSpec.enabled),
  );

  // Advanced filter string state
  const extraAdvSpecs = useMemo(
    () => ADVANCED_FILTERS.filter((s) => !(EXPORT_BASIC_KEYS as readonly string[]).includes(s.key)),
    [],
  );

  const [advValues, setAdvValues] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const s of extraAdvSpecs) {
      const val = initialSpec[s.key];
      if (val === undefined || val === null) out[s.key] = "";
      else if (typeof val === "boolean") out[s.key] = String(val);
      else if (PERCENT_KEYS.has(s.key)) out[s.key] = ratioToPercent(val as number);
      else if (Array.isArray(val)) out[s.key] = val.join(",");
      else out[s.key] = String(val);
    }
    return out;
  });

  const hasInitialAdv = extraAdvSpecs.some((s) => Object.hasOwn(initialSpec, s.key));

  // Build API filter payload cleanly
  const buildFilters = useCallback((): ExportFilterSpec => {
    if (curated) {
      return {
        ...CURATED_RULES,
        max_per_country: Number(perCountry) || CURATED_DEFAULTS.max_per_country,
        limit: Number(limit) || CURATED_DEFAULTS.limit,
        vantage,
        ...(nodeGroup ? { node_group: nodeGroup as "SELF_HOSTED" | "AIRPORT" } : {}),
      };
    }
    // Preserve unknown keys from older API clients when editing
    const preserved: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(initialSpec)) {
      if (
        !EXPORT_FILTER_KEYS.includes(k) &&
        !["quality_buckets", "sort", "limit", "max_per_country"].includes(k)
      ) {
        preserved[k] = v;
      }
    }
    const f: ExportFilterSpec = { ...preserved };
    if (nodeGroup) f.node_group = nodeGroup as "SELF_HOSTED" | "AIRPORT";
    if (providerId) f.provider_id = providerId;
    if (exitCountry.trim()) f.exit_country = exitCountry.trim();
    if (protocol) f.protocol = protocol;
    if (q.trim()) f.q = q.trim();
    if (vantage) f.vantage = vantage;
    if (minGrade) f.min_quality_grade = minGrade as ExportFilterSpec["min_quality_grade"];
    if (buckets.size > 0) f.quality_buckets = [...buckets];
    if (sourceId) f.source_id = sourceId;
    if (bestPerServer) f.best_per_server = true;
    if (enabledFilter === "true" || enabledFilter === "false") {
      f.enabled = enabledFilter === "true";
    }
    for (const s of extraAdvSpecs) {
      const raw = (advValues[s.key] || "").trim();
      if (!raw) continue;
      if (PERCENT_KEYS.has(s.key)) f[s.key] = percentToRatio(raw);
      else if (BOOL_KEYS.has(s.key)) f[s.key] = raw === "true";
      else f[s.key] = raw;
    }
    f.sort = sort;
    if (limit.trim()) f.limit = Number(limit);
    if (perCountry.trim()) f.max_per_country = Number(perCountry);
    return f;
  }, [
    curated,
    perCountry,
    initialSpec,
    nodeGroup,
    providerId,
    exitCountry,
    protocol,
    q,
    vantage,
    minGrade,
    buckets,
    sourceId,
    bestPerServer,
    enabledFilter,
    extraAdvSpecs,
    advValues,
    sort,
    limit,
  ]);

  // Auto-debounced preview so user always sees live matching count and can submit in ONE click!
  const [previewText, setPreviewText] = useState("正在估算节点数…");
  const [previewBusy, setPreviewBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const previewSeqRef = useRef(0);

  const runPreview = useCallback(async () => {
    const seq = ++previewSeqRef.current;
    setPreviewBusy(true);
    setPreviewText("正在估算节点数…");
    try {
      const res = await api<{ count: number }>("/exports/preview", {
        method: "POST",
        body: { format, filters: buildFilters() },
      });
      if (seq !== previewSeqRef.current) return;
      setPreviewText(`预计符合条件 ${formatNumber(res.count)} 个节点`);
    } catch (err) {
      if (seq !== previewSeqRef.current) return;
      setPreviewText(errorText(err instanceof ApiError ? err.code : "OPERATION_FAILED"));
    } finally {
      if (seq === previewSeqRef.current) setPreviewBusy(false);
    }
  }, [format, buildFilters]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void runPreview();
    }, 380);
    return () => window.clearTimeout(timer);
  }, [runPreview]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        name: name.trim(),
        format,
        filters: buildFilters(),
      };
      if (expiry !== "keep") body.expires_in_hours = expiry ? Number(expiry) : null;
      if (profile) body.expected_revision = profile.request_revision;
      const result = await api<ExportProfile>(
        profile ? `/exports/${encodeURIComponent(profile.id)}` : "/exports",
        { method: profile ? "PATCH" : "POST", body },
      );
      onSaved(result);
    } catch (err) {
      fail(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={profile ? "编辑订阅方案" : "新建订阅方案"} wide onClose={onClose}>
      <form className="stack" onSubmit={handleSubmit}>
        <div className="stack-xs">
          <div className="segmented" role="group" aria-label="选节点的方式">
            {([[true, "自动精选（推荐）"], [false, "自己定条件"]] as const).map(([value, label]) => (
              <button
                key={label}
                type="button"
                className={`seg-btn ${curated === value ? "is-active" : ""}`}
                aria-pressed={curated === value}
                onClick={() => setCurated(value)}
              >
                {label}
              </button>
            ))}
          </div>
          {curated && (
            <p className="hint">
              每天挑等级 B 以上、近 7 天可用率至少 80%、累计可用过 3 天的节点；同一台服务器只留最好的一个，每个地区留前几名。
            </p>
          )}
        </div>
        <div className="form-grid-3">
          <label className="field">
            <span className="field-label">方案名称</span>
            <input
              className="input"
              required
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">格式</span>
            <select
              className="select"
              value={format}
              onChange={(e) => setFormat(e.target.value as ExportFormat)}
            >
              {FORMATS.map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">链接有效期</span>
            <select className="select" value={expiry} onChange={(e) => setExpiry(e.target.value)}>
              {profile?.expires_at && <option value="keep">保持现有到期时间</option>}
              <option value="">长期有效（可撤销）</option>
              <option value="24">24 小时</option>
              <option value="168">7 天</option>
              <option value="720">30 天</option>
            </select>
          </label>

          <label className="field">
            <span className="field-label">节点类别</span>
            <select
              className="select"
              value={nodeGroup}
              onChange={(e) => setNodeGroup(e.target.value)}
            >
              <option value="">自建与机场</option>
              <option value="SELF_HOSTED">仅自建</option>
              <option value="AIRPORT">仅机场</option>
            </select>
          </label>

          {!curated && (
            <>
          <label className="field">
            <span className="field-label">机场</span>
            <select
              className="select"
              value={providerId}
              onChange={(e) => setProviderId(e.target.value)}
            >
              <option value="">全部机场</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span className="field-label">落地地区</span>
            <input
              className="input"
              placeholder="如 SG"
              value={exitCountry}
              onChange={(e) => setExitCountry(e.target.value)}
            />
          </label>

          <label className="field">
            <span className="field-label">协议</span>
            <select
              className="select"
              value={protocol}
              onChange={(e) => setProtocol(e.target.value)}
            >
              <option value="">全部</option>
              {PROTOCOLS.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span className="field-label">搜索匹配</span>
            <input
              className="input"
              placeholder="名称、编号或主机"
              autoComplete="off"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </label>
            </>
          )}

          <label className="field">
            <span className="field-label">等级视角</span>
            <select
              className="select"
              value={vantage}
              onChange={(e) => setVantage(e.target.value as Vantage)}
            >
              {VANTAGES.map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </label>

          {!curated && (
            <>
          <label className="field">
            <span className="field-label">等级至少</span>
            <select
              className="select"
              value={minGrade}
              onChange={(e) => setMinGrade(e.target.value)}
            >
              <option value="">不限</option>
              <option value="S">S</option>
              <option value="A">A 及以上</option>
              <option value="B">B 及以上</option>
              <option value="C">C 及以上</option>
            </select>
          </label>

          <label className="field">
            <span className="field-label">排序</span>
            <select className="select" value={sort} onChange={(e) => setSort(e.target.value)}>
              {!EXPORT_SORTS.some(([value]) => value === sort) && <option value={sort}>已保存的排序（{sort}）</option>}
              {EXPORT_SORTS.map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </label>
            </>
          )}

          <label className="field">
            <span className="field-label">每个地区最多</span>
            <input
              className="input"
              type="number"
              min={1}
              max={100}
              required={curated}
              placeholder="留空不限"
              value={perCountry}
              onChange={(e) => setPerCountry(e.target.value)}
            />
          </label>

          <label className="field">
            <span className="field-label">总共最多</span>
            <input
              className="input"
              type="number"
              min={1}
              max={100000}
              required={curated}
              placeholder="留空不限"
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
            />
          </label>
        </div>

        {!curated && (
          <>
        <fieldset className="check-box-group">
          <legend>指定等级（留空不限）</legend>
          <div className="check-row-wrap">
            {(Object.entries(BUCKET_TEXT) as Array<[QualityBucket, string]>).map(([key, label]) => (
              <label key={key} className="check-label">
                <input
                  type="checkbox"
                  checked={buckets.has(key)}
                  onChange={(e) => {
                    setBuckets((prev) => {
                      const next = new Set(prev);
                      if (e.target.checked) next.add(key);
                      else next.delete(key);
                      return next;
                    });
                  }}
                />
                <span>{label}</span>
              </label>
            ))}
          </div>
        </fieldset>

        {sourceId && (
          <div className="callout callout-info row-between">
            <a href={sourceHref(sourceId)} onClick={onClose}>
              已限定特定上游来源（点此查看）
            </a>
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={() => setSourceId("")}
            >
              取消来源限定
            </button>
          </div>
        )}

        <label className="check-label">
          <input
            type="checkbox"
            checked={bestPerServer}
            onChange={(e) => setBestPerServer(e.target.checked)}
          />
          <span>每台落地服务器只保留等级最好的一个节点</span>
        </label>

        <details className="nested-details" open={hasInitialAdv}>
          <summary>更多筛选条件</summary>
          <div className="form-grid-3">
            <label className="field">
              <span className="field-label">启用状态</span>
              <select
                className="select"
                value={enabledFilter}
                onChange={(e) => setEnabledFilter(e.target.value)}
              >
                <option value="">不限</option>
                <option value="true">已启用</option>
                <option value="false">已停用</option>
              </select>
            </label>
            {extraAdvSpecs.map((spec) => (
              <label key={spec.key} className="field">
                <span className="field-label">{spec.label}</span>
                {spec.kind === "select" ? (
                  <select
                    className="select"
                    value={advValues[spec.key] || ""}
                    onChange={(e) =>
                      setAdvValues((prev) => ({ ...prev, [spec.key]: e.target.value }))
                    }
                  >
                    {spec.options?.map(([v, text]) => (
                      <option key={v} value={v}>
                        {text}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="input"
                    type={spec.kind === "number" ? "number" : "text"}
                    min={spec.kind === "number" ? 0 : undefined}
                    step={spec.kind === "number" ? "any" : undefined}
                    value={advValues[spec.key] || ""}
                    onChange={(e) =>
                      setAdvValues((prev) => ({ ...prev, [spec.key]: e.target.value }))
                    }
                  />
                )}
              </label>
            ))}
          </div>
        </details>
          </>
        )}

        <p className="hint">
          订阅包含参与检测、最近检测正常的节点。估算按当前数据，生成时可能跳过格式不兼容的节点。
        </p>

        <CandidatePreview key={JSON.stringify([format, buildFilters()])} format={format}
          filters={JSON.stringify(buildFilters())} profile={profile?.id} />
        <div className="export-form-footer">
          <div className="preview-pill" role="status">
            <span>{previewText}</span>
            <button
              type="button"
              className="btn-icon"
              aria-label="刷新估算"
              disabled={previewBusy}
              onClick={() => void runPreview()}
            >
              <RefreshCw size={13} className={previewBusy ? "spin" : undefined} />
            </button>
          </div>
          <div className="row-wrap">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? "保存中…" : profile ? "保存修改" : "创建订阅"}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
