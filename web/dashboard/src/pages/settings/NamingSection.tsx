import React, { useRef, useState } from "react";
import { RotateCcw, Save, Sparkles } from "lucide-react";
import { api } from "../../api/client";
import { useApp } from "../../state/AppContext";
import type { NamingRules } from "../../types/api";

const NAME_TOKENS: ReadonlyArray<[string, string]> = [
  ["{FLAG}", "落地国旗"],
  ["{ROUTE}", "入口->落地，相同时只写一个"],
  ["{OPERATOR}", "IP 归属|ASN，如 Greencloud|xTom；两者相同时只写一个"],
  ["{ASN}", "落地 ASN 简称"],
  ["{ORG}", "落地 IP 归属（org）简称，与 ASN 相同时为空"],
  ["{SEQ}", "落地服务器序号（01、02…），同一落地 IP 共用"],
  ["{VARIANT}", "同服务器多个节点时的协议后缀，如 “ VLESS”"],
  ["{IPTYPE}", "落地 IP 类型：家宽 / 机房 / 移动（ip-api 判断，未知时为空）"],
  ["{ENTRY_FLAG}", "入口国旗"],
  ["{ENTRY_COUNTRY}", "入口地区代码"],
  ["{EXIT_COUNTRY}", "落地地区代码"],
  ["{PROTOCOL}", "协议"],
  ["{SHORT_ID}", "节点编号"],
];

const DEFAULT_TEMPLATE = "{FLAG}{ROUTE}|{OPERATOR} {SEQ}{VARIANT}";

export function NamingSection({ rules }: { rules: NamingRules }) {
  const { toast, fail } = useApp();
  const [template, setTemplate] = useState(rules.template);
  const [preview, setPreview] = useState<Array<{ name: string }> | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const insertToken = (token: string) => {
    const el = inputRef.current;
    if (!el) {
      setTemplate((t) => t + token);
      return;
    }
    const start = el.selectionStart ?? template.length;
    const end = el.selectionEnd ?? template.length;
    const next = template.slice(0, start) + token + template.slice(end);
    setTemplate(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const handlePreview = async () => {
    setPreviewing(true);
    try {
      const names = await api<Array<{ name: string }>>("/naming-rules/preview", {
        method: "POST",
        body: { template },
      });
      setPreview(names);
    } catch (err) {
      fail(err);
    } finally {
      setPreviewing(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api("/naming-rules", { method: "PUT", body: { template } });
      toast("模板已保存，订阅会在下一次生成时使用新名称。", "ok");
    } catch (err) {
      fail(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2>节点命名</h2>
      </div>
      <p className="hint">
        之后可加入线路标注等字段；线路类型不会自动推断。例：🇯🇵JP|Greencloud|xTom 01 VLESS。
      </p>
      <form className="stack" onSubmit={handleSave}>
        <label className="field">
          <span className="field-label">命名模板</span>
          <input
            ref={inputRef}
            className="input mono"
            maxLength={200}
            spellCheck={false}
            value={template}
            onChange={(e) => setTemplate(e.target.value)}
          />
          <span className="hint">
            序号按落地服务器（落地 IP）在“落地国家 + 运营商”内递增并保持稳定；同一服务器的多个节点共用序号、用协议区分。
          </span>
        </label>

        <div className="token-chips">
          {NAME_TOKENS.map(([tok, desc]) => (
            <button
              key={tok}
              type="button"
              className="token-chip mono"
              title={desc}
              onClick={() => insertToken(tok)}
            >
              {tok}
            </button>
          ))}
        </div>

        <div className="row-wrap">
          <button
            type="button"
            className="btn"
            disabled={previewing}
            onClick={() => void handlePreview()}
          >
            <Sparkles size={14} />
            {previewing ? "预览中…" : "预览效果"}
          </button>
          <button
            type="button"
            className="btn btn-quiet"
            onClick={() => setTemplate(DEFAULT_TEMPLATE)}
          >
            <RotateCcw size={14} />
            恢复默认
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            <Save size={14} />
            {saving ? "保存中…" : "保存模板"}
          </button>
        </div>

        {preview && (
          <div className="preview-box">
            {preview.length === 0 ? (
              <p className="muted small">还没有节点可以预览。</p>
            ) : (
              <ul className="preview-list">
                {preview.map((n, i) => (
                  <li key={i}>{n.name}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </form>
    </section>
  );
}
