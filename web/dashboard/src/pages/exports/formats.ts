import { type Tone } from "../../lib/format";
import type { ExportFormat } from "../../types/api";

export const FORMATS: ReadonlyArray<[ExportFormat, string]> = [
  ["mihomo", "Mihomo / Clash Meta"],
  ["singbox", "sing-box"],
  ["uri", "节点链接（URI）"],
  ["json", "JSON 报告"],
  ["csv", "CSV 报告"],
];

export const EXPORT_STATES: Record<string, [string, Tone]> = {
  READY: ["可用", "ok"],
  UPDATING: ["更新中", "info"],
  BUILDING: ["生成中", "info"],
  PENDING: ["等待生成", "mute"],
  FAILED: ["生成失败", "bad"],
  REVOKED: ["已撤销", "mute"],
  EXPIRED: ["已过期", "mute"],
};
