import { errorText } from "../../lib/errors";
import { daysUntil, formatBytes, formatDate, formatNumber, type Tone } from "../../lib/format";
import { exportHref, pageHref, sourceHref } from "../../lib/router";
import type { ExportProfile, OverviewAttention } from "../../types/api";
import type { SystemCheck } from "./health";

export interface TodoItem {
  key: string;
  tone: Tone;
  title: string;
  desc: string;
  href: string;
  external?: boolean;
}

type Airport = OverviewAttention["airports"][number];

const AIRPORT_RISKS: ReadonlyArray<[Airport["risk"], string, Tone]> = [
  ["expired", "已过期", "bad"],
  ["exhausted", "流量已用完", "bad"],
  ["soon", " 7 天内到期", "warn"],
  ["low", "流量不足", "warn"],
];

export const sourceProblemsHref = (extra: Record<string, string> = {}) =>
  pageHref("sources", { status: "FAILED", active: "1", ...extra });

function subscriptionTodos(profiles: ExportProfile[]): TodoItem[] {
  return profiles
    .filter((p) => p.status === "FAILED" || p.error_code)
    .map((p) => ({
      key: `sub-${p.id}`,
      tone: p.serving ? "warn" : "bad",
      title: p.serving ? `订阅「${p.name}」没有更新成功` : `订阅「${p.name}」暂时不能用`,
      desc: [p.error_code && errorText(p.error_code), p.serving && "客户端仍在使用上一份内容"]
        .filter(Boolean)
        .join(" "),
      href: exportHref(p.id),
    }));
}

function systemTodos(checks: SystemCheck[]): TodoItem[] {
  return checks
    .filter((c) => c.key !== "exports" && (c.tone === "warn" || c.tone === "bad"))
    .map((c) => ({
      key: `sys-${c.key}`,
      tone: c.tone,
      title: `${c.label}：${c.state}`,
      desc: c.detail,
      href: c.href,
      external: c.external,
    }));
}

function sourceTodos(groups: OverviewAttention["groups"]): TodoItem[] {
  return groups
    .filter((g) => g.worked)
    .slice(0, 3)
    .map((g) => ({
      key: `src-${g.id}`,
      tone: "bad",
      title: g.total > 1 ? `${g.name} 有 ${formatNumber(g.total)} 个来源同步失败` : `${g.name} 同步失败`,
      desc: [
        g.total > 1 ? `其中 ${formatNumber(g.worked)} 个以前成功过` : "以前成功过",
        ...g.errors.map(errorText),
        g.next_attempt ? `预计 ${formatDate(g.next_attempt)} 重试` : null,
      ]
        .filter(Boolean)
        .join("，"),
      href:
        g.total > 1
          ? sourceProblemsHref({ root: g.id, sort: "problems" })
          : sourceHref(g.example_id),
    }));
}

function airportDetail(airport: Airport): string {
  const days = daysUntil(airport.expires_at);
  if (airport.risk === "low" && airport.traffic_total != null) {
    return `，剩余 ${formatBytes(Number(airport.traffic_total) - Number(airport.used || 0))}`;
  }
  return airport.risk === "soon" && days !== null ? `，${days} 天后到期` : "";
}

function airportTodos(airports: Airport[]): TodoItem[] {
  return AIRPORT_RISKS.flatMap(([risk, label, tone]) => {
    const match = airports.find((a) => a.risk === risk);
    if (!match) return [];
    return [
      {
        key: `air-${risk}`,
        tone,
        title: `${formatNumber(match.total)} 个机场${label}`,
        desc: `${match.total > 1 ? "例如 " : ""}${match.name}${airportDetail(match)}`,
        href: pageHref("sources", { tab: "airport", state: risk }),
      },
    ];
  });
}

/** Everything that wants a decision from the user, broken things first. */
export function todoItems(
  profiles: ExportProfile[],
  checks: SystemCheck[],
  attention: OverviewAttention | undefined,
): TodoItem[] {
  const items = [
    ...subscriptionTodos(profiles),
    ...systemTodos(checks),
    ...sourceTodos(attention?.groups ?? []),
    ...airportTodos(attention?.airports ?? []),
  ];
  return [...items.filter((i) => i.tone === "bad"), ...items.filter((i) => i.tone !== "bad")];
}
