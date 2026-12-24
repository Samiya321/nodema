import React, { useState } from "react";
import { Save } from "lucide-react";
import { api } from "../../api/client";
import { useApp } from "../../state/AppContext";
import type { AppSettings } from "../../types/api";

export function ScheduleSection({ settings }: { settings: AppSettings }) {
  const { toast, fail } = useApp();
  const [enabled, setEnabled] = useState(String(settings.daily_scan_enabled));
  const [scope, setScope] = useState(settings.daily_scan_scope);
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api("/settings", {
        method: "PUT",
        body: { daily_scan_enabled: enabled === "true", daily_scan_scope: scope },
      });
      toast("已保存定时检测设置。", "ok");
    } catch (err) {
      fail(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2>定时检测</h2>
      </div>
      <p className="hint">
        定时任务也会先同步到期的来源。随时可以在顶部控制条手动开始任意范围的检测。
      </p>
      <form className="stack" onSubmit={handleSubmit}>
        <div className="form-grid-2">
          <label className="field">
            <span className="field-label">每日定时检测（北京时间 04:17 左右）</span>
            <select
              className="select"
              value={enabled}
              onChange={(e) => setEnabled(e.target.value)}
            >
              <option value="true">开启</option>
              <option value="false">关闭</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">检测范围</span>
            <select
              className="select"
              value={scope}
              onChange={(e) => setScope(e.target.value as AppSettings["daily_scan_scope"])}
            >
              <option value="SELF_HOSTED">仅自建</option>
              <option value="AIRPORT">仅机场</option>
              <option value="ALL">自建和机场（分开计数，同一批）</option>
            </select>
          </label>
        </div>
        <div className="row-end">
          <button type="submit" className="btn btn-primary" disabled={saving}>
            <Save size={14} />
            {saving ? "保存中…" : "保存设置"}
          </button>
        </div>
      </form>
    </section>
  );
}
