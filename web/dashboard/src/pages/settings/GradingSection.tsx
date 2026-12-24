import React, { useState } from "react";
import { RotateCcw, Save } from "lucide-react";
import { api, invalidateReads } from "../../api/client";
import { formatDate } from "../../lib/format";
import { VANTAGES } from "../../lib/grades";
import { useApp } from "../../state/AppContext";
import { invalidateNodeCaches } from "../../state/nodeListStore";
import type {
  GradingBand,
  GradingPolicyData,
  GradingPolicyResponse,
  Vantage,
} from "../../types/api";

const BAND_NAMES = { S: "优（S）", A: "良（A 起）", B: "中（B 起）" } as const;

function BandEditorTable({
  prefix,
  bands,
  onChange,
}: {
  prefix: "CN" | "OVERSEAS";
  bands: { S: GradingBand; A: GradingBand; B: GradingBand };
  onChange: (band: "S" | "A" | "B", field: keyof GradingBand, value: string) => void;
}) {
  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th scope="col">档位</th>
            <th scope="col">RTT 至多（ms）</th>
            <th scope="col">丢包至多（%）</th>
            <th scope="col">抖动至多（ms）</th>
            <th scope="col">晚高峰涨幅至多（%）</th>
          </tr>
        </thead>
        <tbody>
          {(["S", "A", "B"] as const).map((band) => (
            <tr key={band}>
              <th scope="row">{BAND_NAMES[band]}</th>
              <td data-label="RTT 至多（ms）">
                <input
                  className="input input-sm num-input"
                  type="number"
                  min={1}
                  step={1}
                  aria-label={`${prefix} ${band} RTT`}
                  value={bands[band].rtt_ms ?? ""}
                  onChange={(e) => onChange(band, "rtt_ms", e.target.value)}
                />
              </td>
              <td data-label="丢包至多（%）">
                <input
                  className="input input-sm num-input"
                  type="number"
                  min={0}
                  step="any"
                  aria-label={`${prefix} ${band} 丢包`}
                  value={bands[band].loss_pct ?? ""}
                  onChange={(e) => onChange(band, "loss_pct", e.target.value)}
                />
              </td>
              <td data-label="抖动至多（ms）">
                <input
                  className="input input-sm num-input"
                  type="number"
                  min={0}
                  step="any"
                  aria-label={`${prefix} ${band} 抖动`}
                  value={bands[band].jitter_ms ?? ""}
                  onChange={(e) => onChange(band, "jitter_ms", e.target.value)}
                />
              </td>
              <td data-label="晚高峰涨幅至多（%）">
                {band === "S" && prefix === "CN" ? (
                  <input
                    className="input input-sm num-input"
                    type="number"
                    min={0}
                    step="any"
                    aria-label="CN S 晚高峰涨幅"
                    value={bands[band].peak_rise_pct ?? ""}
                    onChange={(e) => onChange(band, "peak_rise_pct", e.target.value)}
                  />
                ) : (
                  <span className="faint">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function GradingSection({
  data,
  onSaved,
}: {
  data: GradingPolicyResponse;
  onSaved: () => void;
}) {
  const { toast, fail } = useApp();
  const [policy, setPolicy] = useState<GradingPolicyData>(() => structuredClone(data.policy));
  const [saving, setSaving] = useState(false);

  const updateBand = (
    region: "CN" | "OVERSEAS",
    band: "S" | "A" | "B",
    field: keyof GradingBand,
    raw: string,
  ) => {
    setPolicy((prev) => {
      const next = structuredClone(prev);
      const target = next.bands[region][band];
      if (raw === "" && (field === "jitter_ms" || field === "peak_rise_pct")) {
        delete target[field];
      } else {
        target[field] = Number(raw);
      }
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api("/grading-policy", {
        method: "PUT",
        body: { policy, expected_version: data.version },
      });
      invalidateNodeCaches();
      invalidateReads();
      toast("分级规则已保存，下一次测量运行时重新定档。", "ok");
      onSaved();
    } catch (err) {
      fail(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2>质量分级规则</h2>
        <span className="meta-pill">v{data.version}</span>
      </div>
      <p className="hint">
        更新于 {formatDate(data.updated_at)}。等级 = 接入档与稳定档中较差的一项；只使用实测数据，不判断线路类型。
      </p>

      <form className="stack" onSubmit={handleSubmit}>
        <div className="form-grid-3">
          <label className="field">
            <span className="field-label">默认视角</span>
            <select
              className="select"
              value={policy.default_vantage}
              onChange={(e) =>
                setPolicy((p) => ({ ...p, default_vantage: e.target.value as Vantage }))
              }
            >
              {VANTAGES.map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
            <span className="hint">节点页、总览和新订阅默认按它显示等级</span>
          </label>

          <label className="field">
            <span className="field-label">定档最少检测天数（7 天内）</span>
            <input
              className="input"
              type="number"
              min={1}
              max={7}
              value={policy.min_checked_days}
              onChange={(e) =>
                setPolicy((p) => ({ ...p, min_checked_days: Number(e.target.value) }))
              }
            />
          </label>

          <label className="field">
            <span className="field-label">每家运营商至少探针数</span>
            <input
              className="input"
              type="number"
              min={1}
              max={5}
              value={policy.min_probes}
              onChange={(e) => setPolicy((p) => ({ ...p, min_probes: Number(e.target.value) }))}
            />
            <span className="hint">不足时接入记为样本不足，最高 B</span>
          </label>

          <label className="field">
            <span className="field-label">稳定优（S）7 天可用率至少（%）</span>
            <input
              className="input"
              type="number"
              min={0}
              max={100}
              step="any"
              value={policy.stability_pct.S}
              onChange={(e) =>
                setPolicy((p) => ({
                  ...p,
                  stability_pct: { ...p.stability_pct, S: Number(e.target.value) },
                }))
              }
            />
          </label>

          <label className="field">
            <span className="field-label">稳定良（A）至少（%）</span>
            <input
              className="input"
              type="number"
              min={0}
              max={100}
              step="any"
              value={policy.stability_pct.A}
              onChange={(e) =>
                setPolicy((p) => ({
                  ...p,
                  stability_pct: { ...p.stability_pct, A: Number(e.target.value) },
                }))
              }
            />
          </label>

          <label className="field">
            <span className="field-label">稳定中（B）至少（%）</span>
            <input
              className="input"
              type="number"
              min={0}
              max={100}
              step="any"
              value={policy.stability_pct.B}
              onChange={(e) =>
                setPolicy((p) => ({
                  ...p,
                  stability_pct: { ...p.stability_pct, B: Number(e.target.value) },
                }))
              }
            />
          </label>
        </div>

        <div className="stack-sm">
          <h3>大陆三网接入（晚高峰中位数）</h3>
          <BandEditorTable
            prefix="CN"
            bands={policy.bands.CN}
            onChange={(band, field, val) => updateBand("CN", band, field, val)}
          />
        </div>

        <div className="stack-sm">
          <h3>香港 / 新加坡 / 英国接入（全天中位数）</h3>
          <BandEditorTable
            prefix="OVERSEAS"
            bands={policy.bands.OVERSEAS}
            onChange={(band, field, val) => updateBand("OVERSEAS", band, field, val)}
          />
        </div>

        <label className="check-label">
          <input
            type="checkbox"
            checked={policy.s_requires_clean_exit}
            onChange={(e) =>
              setPolicy((p) => ({ ...p, s_requires_clean_exit: e.target.checked }))
            }
          />
          <span>S 要求落地 IP 没有 ip-api 代理标记</span>
        </label>

        <div className="stack-sm divider-top">
          <h3>接入测量调度</h3>
          <label className="check-label">
            <input
              type="checkbox"
              checked={policy.probe_enabled}
              onChange={(e) => setPolicy((p) => ({ ...p, probe_enabled: e.target.checked }))}
            />
            <span>启用每小时的 Globalping 接入测量</span>
          </label>
          <div className="form-grid-3">
            <label className="field">
              <span className="field-label">晚高峰开始（北京时间）</span>
              <input
                className="input"
                type="time"
                value={policy.peak_start}
                onChange={(e) => setPolicy((p) => ({ ...p, peak_start: e.target.value }))}
              />
            </label>
            <label className="field">
              <span className="field-label">晚高峰结束</span>
              <input
                className="input"
                type="time"
                value={policy.peak_end}
                onChange={(e) => setPolicy((p) => ({ ...p, peak_end: e.target.value }))}
              />
            </label>
            <label className="field">
              <span className="field-label">覆盖范围</span>
              <select
                className="select"
                value={policy.coverage}
                onChange={(e) =>
                  setPolicy((p) => ({
                    ...p,
                    coverage: e.target.value as GradingPolicyData["coverage"],
                  }))
                }
              >
                <option value="ALL">全部可用节点</option>
                <option value="EXPORTS">只覆盖订阅方案里的节点</option>
              </select>
              <span className="hint">额度不够时选后者</span>
            </label>
          </div>
        </div>

        <p className="hint">
          Globalping token 存在 GitHub 仓库 Secret（GLOBALPING_TOKENS，多账户；兼容
          GLOBALPING_TOKEN），不能在这里填写或查看；两者均未配置时使用匿名额度。
        </p>

        <div className="row-end">
          <button
            type="button"
            className="btn btn-quiet"
            onClick={() => setPolicy(structuredClone(data.defaults))}
          >
            <RotateCcw size={14} /> 恢复默认值
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            <Save size={14} />
            {saving ? "保存中…" : "保存规则"}
          </button>
        </div>
      </form>
    </section>
  );
}
