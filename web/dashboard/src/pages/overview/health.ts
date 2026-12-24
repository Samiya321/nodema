import { formatAgo, formatNumber, type Tone } from "../../lib/format";
import { pageHref, scanHref } from "../../lib/router";
import type { OverviewRecovery, OverviewStatus } from "../../types/api";

export interface SystemCheck {
  key: string;
  label: string;
  tone: Tone;
  state: string;
  detail: string;
  href: string;
  external?: boolean;
}

type CheckResult = [tone: Tone, state: string, detail: string];

const PROBE_ERRORS: Record<string, string> = {
  NETWORK: "无法连接 Globalping",
  TIMEOUT: "测量超时",
  INVALID_RESPONSE: "Globalping 返回异常",
};

const olderThan = (value: string | null | undefined, hours: number, observed: number) =>
  !value || observed - Date.parse(value) > hours * 3600000;

function dailyCheck(ops: OverviewStatus, observed: number): CheckResult {
  const scan = ops.last_daily;
  const complete = ops.last_complete;
  const last = complete
    ? `上次完整检测 ${formatAgo(complete.finished_at)}`
    : "还没有完整的每日检测";
  if (!ops.daily_enabled) return ["mute", "已暂停", "定时检测已关闭"];
  if (scan?.status === "RUNNING" && scan.lease_active) return ["info", "运行中", last];
  if (scan && scan.status !== "COMPLETED") return ["warn", "未完成", last];
  if (olderThan(complete?.finished_at, 30, observed)) return ["warn", "待检查", last];
  return ["ok", "正常", last];
}

function probeCheck(ops: OverviewStatus, observed: number): CheckResult {
  const probe = ops.probe;
  if (!ops.probe_enabled) return ["mute", "已暂停", "定时测量已关闭"];
  if (olderThan(probe?.finished_at, 3, observed)) {
    return ["warn", "待检查", probe?.finished_at ? `最近完成 ${formatAgo(probe.finished_at)}` : "暂无记录"];
  }
  if (probe?.error_code) {
    return ["warn", "有异常", PROBE_ERRORS[probe.error_code] || "上次测量有错误"];
  }
  return ["ok", "正常", `${formatAgo(probe?.finished_at)}，${formatNumber(probe?.measurements ?? 0)} 个样本`];
}

function hostCheck(ops: OverviewStatus, observed: number): CheckResult {
  const host = ops.host;
  if (!host || olderThan(host.taken_at, 0.5, observed)) {
    return ["mute", "采样待更新", host ? `上次采样 ${formatAgo(host.taken_at)}` : "暂无容量样本"];
  }
  const disk = Math.round((100 * host.disk_free) / host.disk_total);
  const certDays = Math.ceil((Date.parse(host.tls_expires_at) - observed) / 86400000);
  const detail = `磁盘剩余 ${disk}%，TLS 证书剩余 ${certDays} 天`;
  if (disk < 20) return ["warn", "磁盘偏低", detail];
  if (certDays <= 30) return ["warn", "证书将到期", detail];
  return ["ok", "正常", detail];
}

function backupCheck(
  recovery: OverviewRecovery | undefined,
  failed: boolean,
  observed: number,
): CheckResult {
  if (!recovery && !failed) return ["mute", "查询中", "正在读取备份记录"];
  if (failed || !recovery?.backup_available) return ["warn", "记录不可用", "无法读取云端备份记录"];
  if (!recovery.backup) return ["warn", "无可用备份", "没有发现有效备份包"];
  const age = `上次备份 ${formatAgo(recovery.backup.created_at)}`;
  return olderThan(recovery.backup.created_at, 36, observed)
    ? ["warn", "备份较旧", age]
    : ["ok", "已备份", age];
}

function drillCheck(
  recovery: OverviewRecovery | undefined,
  failed: boolean,
  observed: number,
): CheckResult {
  if (!recovery && !failed) return ["mute", "查询中", "正在读取演练记录"];
  if (failed || !recovery?.drill_available) return ["mute", "记录不可用", "无法读取云端演练记录"];
  const drill = recovery.drill;
  if (!drill) return ["mute", "待演练", "暂无自动恢复记录"];
  const age = `上次演练 ${formatAgo(drill.finished_at)}`;
  if (drill.result !== "success") return ["warn", "未通过", age];
  return olderThan(drill.finished_at, 38 * 24, observed)
    ? ["warn", "演练较旧", age]
    : ["ok", "通过", age];
}

function exportsCheck({ exports: ex }: OverviewStatus): CheckResult {
  if (!ex.active) return ["mute", "未配置", "还没有订阅"];
  const detail = `${formatNumber(ex.serving)} / ${formatNumber(ex.active)} 可下载${
    ex.pending ? `，${formatNumber(ex.pending)} 个待生成` : ""
  }`;
  if (ex.unavailable) return ["warn", "需检查", detail];
  return ex.serving === ex.active ? ["ok", "可下载", detail] : ["info", "生成中", detail];
}

/** Every routine the site depends on, with a plain verdict for each. */
export function systemChecks(
  ops: OverviewStatus,
  recovery: OverviewRecovery | undefined,
  recoveryFailed: boolean,
): SystemCheck[] {
  const observed = Date.parse(ops.observed_at) || Date.now();
  const usageHref = pageHref("ops", { tab: "usage" });
  const drillRun = recovery?.drill?.run_id;
  const check = (
    key: string,
    label: string,
    [tone, state, detail]: CheckResult,
    href: string,
    external = false,
  ): SystemCheck => ({ key, label, tone, state, detail, href, external });

  return [
    check("database", "服务与数据库", ["ok", "可用", "接口已连上数据库"], usageHref),
    check(
      "daily",
      "每日检测",
      dailyCheck(ops, observed),
      ops.last_daily ? scanHref(ops.last_daily.id) : pageHref("settings"),
    ),
    check("probe", "接入测量", probeCheck(ops, observed), pageHref("ops", { tab: "probes" })),
    check("host", "主机容量", hostCheck(ops, observed), usageHref),
    check("backup", "加密备份", backupCheck(recovery, recoveryFailed, observed), usageHref),
    check(
      "drill",
      "恢复演练",
      drillCheck(recovery, recoveryFailed, observed),
      drillRun ? `https://github.com/Samiya321/nodema/actions/runs/${drillRun}` : usageHref,
      Boolean(drillRun),
    ),
    check("exports", "订阅文件", exportsCheck(ops), pageHref("exports")),
  ];
}
