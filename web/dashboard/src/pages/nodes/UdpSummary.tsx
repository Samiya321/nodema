import { formatDate, formatMs } from "../../lib/format";
import type { NodeDetail } from "../../types/api";

export function UdpSummary({ node }: { node: NodeDetail }) {
  const observation = node.published_observation;
  const previous = node.udp_success_at ? ` · 最近通过 ${formatDate(node.udp_success_at)}` : "";
  if (!observation) return <span>末次检测明细缺失{previous}</span>;
  if (observation.udp_status === "NOT_SUPPORTED") return <span>配置声明仅 TCP</span>;
  if (observation.udp_status === "FAILED") return <span>本次多次尝试均无回包{previous}</span>;
  if (observation.udp_status !== "SUCCESS") return <span>本次未测 UDP{previous}</span>;
  const sample = observation.precheck_metadata?.udp?.find((attempt) => attempt.ok);
  const dnsLabels: Record<string, string> = {
    VALID: "DNS 解析正确", ERROR: "DNS 返回错误", UNEXPECTED: "DNS 答案不符",
  };
  const label = sample?.target?.startsWith("stun-") ? "STUN 有回包"
    : sample?.dns_response ? dnsLabels[sample.dns_response] || "DNS 有回包" : "UDP 有回包";
  const comparable = (observation.status === "UP" || observation.status === "DEGRADED")
    && observation.echo_source !== "fallback" && observation.exit_ip && observation.udp_exit_ip;
  const comparison = comparable
    ? observation.exit_ip === observation.udp_exit_ip ? "同次 TCP 与 UDP 出口相同"
      : `UDP 出口 ${observation.udp_exit_ip}，与同次 TCP 出口不同`
    : "本次缺少可比对的出口";
  return <span>{label} · {formatMs(observation.udp_duration_ms)} · {comparison}</span>;
}
