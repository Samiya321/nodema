import { SubTabs } from "../components/ui";
import { pageHref, type PageName } from "../lib/router";
import { ScansTab } from "./ops/ScansTab";
import { ScanDetailView } from "./ops/ScanDetailView";
import { ProbesTab } from "./ops/ProbesTab";
import { UsageTab } from "./ops/UsageTab";

const OPS_TABS: ReadonlyArray<{ key: "scans" | "probes" | "usage"; text: string }> = [
  { key: "scans", text: "节点检测" },
  { key: "probes", text: "接入测量" },
  { key: "usage", text: "用量与备份" },
];

export function OperationsPage({
  params,
  go,
}: {
  params: URLSearchParams;
  go: (name: PageName, params?: Record<string, string>) => void;
}) {
  if (params.has("scan")) {
    return <ScanDetailView scanId={params.get("scan") || ""} />;
  }

  const rawTab = params.get("tab");
  const activeTab: "scans" | "probes" | "usage" =
    rawTab === "probes" || rawTab === "usage" ? rawTab : "scans";

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1 className="page-title">运维</h1>
          <p className="page-subtitle">检测批次、Globalping 接入测量、主机容量与云端备份</p>
        </div>
        <SubTabs
          label="运维类别"
          current={activeTab}
          items={OPS_TABS.map((t) => ({
            key: t.key,
            text: t.text,
            href: pageHref("ops", t.key === "scans" ? {} : { tab: t.key }),
          }))}
        />
      </header>

      {activeTab === "probes" ? (
        <ProbesTab />
      ) : activeTab === "usage" ? (
        <UsageTab params={params} go={go} />
      ) : (
        <ScansTab />
      )}
    </div>
  );
}
