import { useState } from "react";
import { useApiQuery } from "../api/client";
import { ErrorState, SkeletonBlock } from "../components/ui";
import { errorText } from "../lib/errors";
import type {
  AppSettings,
  AsnLabelsResponse,
  GradingPolicyResponse,
  NamingRules,
} from "../types/api";
import { ScheduleSection } from "./settings/ScheduleSection";
import { NamingSection } from "./settings/NamingSection";
import { AsnLabelsSection } from "./settings/AsnLabelsSection";
import { GradingSection } from "./settings/GradingSection";

type SettingsTab = "schedule" | "naming" | "asn" | "grading";

const SETTINGS_TABS: ReadonlyArray<[SettingsTab, string]> = [
  ["schedule", "定时检测"],
  ["naming", "节点命名"],
  ["asn", "ASN 简称"],
  ["grading", "分级规则"],
];

export function SettingsPage() {
  const [activeTab, setActiveTab] = useState<SettingsTab>("schedule");
  const settingsQ = useApiQuery<AppSettings>("/settings");
  const rulesQ = useApiQuery<NamingRules>("/naming-rules");
  const labelsQ = useApiQuery<AsnLabelsResponse>("/asn-labels");
  const policyQ = useApiQuery<GradingPolicyResponse>("/grading-policy");

  const loading =
    (settingsQ.loading && !settingsQ.data) ||
    (rulesQ.loading && !rulesQ.data) ||
    (labelsQ.loading && !labelsQ.data) ||
    (policyQ.loading && !policyQ.data);
  const err = settingsQ.error || rulesQ.error || labelsQ.error || policyQ.error;

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1 className="page-title">设置</h1>
          <p className="page-subtitle">定时检测策略、节点命名模板、ASN 别名与质量分级阈值</p>
        </div>
        <div className="segmented" role="tablist" aria-label="设置分组">
          {SETTINGS_TABS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={activeTab === key}
              className={`seg-btn${activeTab === key ? " is-active" : ""}`}
              onClick={() => setActiveTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      {loading ? (
        <section className="card">
          <SkeletonBlock lines={6} />
        </section>
      ) : err ? (
        <section className="card">
          <ErrorState
            message={errorText(err.code)}
            onRetry={() => {
              settingsQ.refetch();
              rulesQ.refetch();
              labelsQ.refetch();
              policyQ.refetch();
            }}
          />
        </section>
      ) : (
        <div className="settings-body">
          {activeTab === "schedule" && settingsQ.data && (
            <ScheduleSection key={JSON.stringify(settingsQ.data)} settings={settingsQ.data} />
          )}
          {activeTab === "naming" && rulesQ.data && <NamingSection key={rulesQ.data.template} rules={rulesQ.data} />}
          {activeTab === "asn" && labelsQ.data && (
            <AsnLabelsSection data={labelsQ.data} onUpdated={labelsQ.refetch} />
          )}
          {activeTab === "grading" && policyQ.data && (
            <GradingSection
              key={JSON.stringify(policyQ.data.policy)}
              data={policyQ.data}
              onSaved={policyQ.refetch}
            />
          )}
        </div>
      )}
    </div>
  );
}
