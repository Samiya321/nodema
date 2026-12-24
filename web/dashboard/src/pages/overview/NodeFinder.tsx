import { useMemo, useState } from "react";
import { QrCode } from "lucide-react";
import { useApiQuery } from "../../api/client";
import { GradeBadge, SkeletonBlock } from "../../components/ui";
import { countryName, formatMs, formatNumber } from "../../lib/format";
import { isAvailableStatus } from "../../lib/grades";
import { nodeHref, pageHref } from "../../lib/router";
import { useApp } from "../../state/AppContext";
import { unpackPositionalNodes } from "../../state/nodeListStore";
import type { NodeListItem, OverviewCatalog, RawNodesPage, Vantage } from "../../types/api";

const REGIONS_SHOWN = 11;
const NODES_SHOWN = 10;

const bestNodesPath = (region: string) =>
  "/nodes?" +
  new URLSearchParams({
    status: "AVAILABLE",
    best_per_server: "true",
    ...(region ? { exit_country: region } : {}),
    sort: "quality_grade:asc,peak_rtt_ms:asc",
    offset: "0",
    limit: String(NODES_SHOWN),
    view: "dashboard",
  }).toString();

function latencyText(node: NodeListItem): string {
  if (node.unreachable) return "入口不通";
  return node.peak_rtt_ms == null ? "未测" : formatMs(node.peak_rtt_ms);
}

function NodeRow({ node, vantage }: { node: NodeListItem; vantage: Vantage }) {
  const { openShareNode } = useApp();
  return (
    <tr>
      <td>
        {node.quality_grade ? (
          <GradeBadge grade={node.quality_grade} vantage={vantage} withVantage={false} />
        ) : (
          <span className="faint">未分级</span>
        )}
      </td>
      <td className="finder-name">
        <a href={nodeHref(node.id, vantage)} title={node.name}>
          {node.name}
        </a>
      </td>
      <td className="num">{latencyText(node)}</td>
      <td className="num">{node.checked_7d ? `${node.avail_7d}/${node.checked_7d} 天` : "—"}</td>
      <td className="num">
        <button
          type="button"
          className="btn btn-quiet btn-sm"
          aria-label={`扫码使用 ${node.name}`}
          onClick={() => openShareNode(node)}
        >
          <QrCode size={14} /> 扫码
        </button>
      </td>
    </tr>
  );
}

function RegionList({
  regions,
  available,
  selected,
  onSelect,
}: {
  regions: Array<[string, number]>;
  available: number;
  selected: string;
  onSelect: (code: string) => void;
}) {
  const options: Array<[string, string, number]> = [
    ["", "全部地区", available],
    ...regions
      .slice(0, REGIONS_SHOWN)
      .map(([code, n]): [string, string, number] => [code, countryName(code), n]),
  ];
  return (
    <div className="region-list" role="group" aria-label="按地区挑选">
      {options.map(([code, label, count]) => (
        <button
          key={code}
          type="button"
          className={`region-btn${selected === code ? " is-active" : ""}`}
          aria-pressed={selected === code}
          onClick={() => onSelect(code)}
        >
          <span>{label}</span>
          <span className="region-count">{formatNumber(count)}</span>
        </button>
      ))}
      {regions.length > REGIONS_SHOWN && (
        <a href="#/nodes?by=country" className="region-more">
          全部 {formatNumber(regions.length)} 个地区
        </a>
      )}
    </div>
  );
}

export function NodeFinder({
  catalog,
  failed,
}: {
  catalog: OverviewCatalog | undefined;
  failed: boolean;
}) {
  const [region, setRegion] = useState("");
  const nodesQ = useApiQuery<RawNodesPage>(bestNodesPath(region));
  const nodes = useMemo(() => (nodesQ.data ? unpackPositionalNodes(nodesQ.data) : []), [nodesQ.data]);
  const regions = useMemo(
    () =>
      Object.entries(catalog?.countries ?? {})
        .filter(([code]) => code !== "UNK")
        .sort((a, b) => b[1] - a[1]),
    [catalog],
  );
  const available = Object.entries(catalog?.statuses ?? {}).reduce(
    (sum, [status, n]) => (isAvailableStatus(status) ? sum + n : sum),
    0,
  );

  return (
    <section className="panel" aria-labelledby="finder-title">
      <div className="panel-head">
        <h2 id="finder-title">
          可用节点 {catalog && <span className="panel-count">{formatNumber(available)}</span>}
        </h2>
        <div className="panel-links">
          <a href={pageHref("nodes", { exit_country: region })}>
            {region ? `${countryName(region)}的全部节点` : "全部节点"}
          </a>
        </div>
      </div>
      <div className="finder">
        {catalog ? (
          <RegionList regions={regions} available={available} selected={region} onSelect={setRegion} />
        ) : failed ? (
          <p className="panel-note">地区读取失败</p>
        ) : (
          <SkeletonBlock lines={6} />
        )}
        <div className={`finder-results${nodesQ.refreshing ? " is-loading" : ""}`} aria-busy={nodesQ.refreshing}>
          {nodesQ.data ? (
            nodes.length ? (
              <table className="finder-table">
                <thead>
                  <tr>
                    <th scope="col">等级</th>
                    <th scope="col">节点</th>
                    <th scope="col" className="num">延迟</th>
                    <th scope="col" className="num">近 7 天可用</th>
                    <th scope="col">
                      <span className="sr-only">操作</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {nodes.map((n) => (
                    <NodeRow key={n.id} node={n} vantage={nodesQ.data!.vantage} />
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="panel-note">这里暂时没有可用节点，下次每日检测后再看。</p>
            )
          ) : nodesQ.error ? (
            <p className="panel-note">节点读取失败，请点右上角“刷新”。</p>
          ) : (
            <SkeletonBlock lines={8} />
          )}
        </div>
      </div>
      <p className="panel-foot">按等级从好到差排，每台服务器只列最好的一个。</p>
    </section>
  );
}
