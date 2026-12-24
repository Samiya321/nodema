import { type Tone } from "../../lib/format";
import type { ExportFormat } from "../../types/api";

export const FORMATS: ReadonlyArray<[ExportFormat, string]> = [
  ["mihomo", "Clash / Mihomo"],
  ["uri", "小火箭 / v2rayN（节点链接）"],
  ["surge", "Surge（iOS 6.0、Mac 6.12 或更新）"],
  ["singbox", "sing-box"],
  ["json", "JSON 报告"],
  ["csv", "CSV 报告"],
];

/** The format without the notes in brackets, for tight places. */
export function formatName(format: ExportFormat): string {
  const label = FORMATS.find(([key]) => key === format)?.[1] ?? format;
  return label.split("（")[0];
}

export const EXPORT_STATES: Record<string, [string, Tone]> = {
  READY: ["可用", "ok"],
  UPDATING: ["更新中", "info"],
  BUILDING: ["生成中", "info"],
  PENDING: ["等待生成", "mute"],
  FAILED: ["生成失败", "bad"],
  REVOKED: ["已撤销", "mute"],
  EXPIRED: ["已过期", "mute"],
};
