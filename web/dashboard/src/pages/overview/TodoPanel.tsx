import { CheckCircle2 } from "lucide-react";
import { SkeletonBlock } from "../../components/ui";
import { formatNumber } from "../../lib/format";
import { pageHref } from "../../lib/router";
import type { OverviewAttention } from "../../types/api";
import type { SystemCheck } from "./health";
import { sourceProblemsHref, type TodoItem } from "./todo";

function SourceCounts({ attention, pending }: { attention: OverviewAttention; pending: number }) {
  const links: Array<[string, number, string]> = [
    ["个最近失败", attention.broken, sourceProblemsHref({ history: "worked", sort: "problems" })],
    ["个从未成功", attention.never_worked, sourceProblemsHref({ history: "never", sort: "problems" })],
    ["个待同步", pending, pageHref("sources", { status: "NEVER" })],
  ];
  const shown = links.filter(([, count]) => count > 0);
  if (!shown.length) return null;
  return (
    <p className="todo-sources">
      <span>来源</span>
      {shown.map(([label, count, href]) => (
        <a key={label} href={href}>
          {formatNumber(count)} {label}
        </a>
      ))}
    </p>
  );
}

function SystemChecks({ checks }: { checks: SystemCheck[] }) {
  const problems = checks.filter((c) => c.tone === "warn" || c.tone === "bad").length;
  return (
    <details className="system-checks">
      <summary>
        <span>系统状态</span>
        <span className="muted">
          {problems ? `${checks.length} 项中 ${problems} 项要看一下` : `${checks.length} 项都没有异常`}
        </span>
      </summary>
      <ul>
        {checks.map((c) => (
          <li key={c.key}>
            <a
              href={c.href}
              target={c.external ? "_blank" : undefined}
              rel={c.external ? "noreferrer noopener" : undefined}
            >
              <span className={`dot dot-${c.tone}`} aria-hidden="true" />
              <span>{c.label}</span>
            </a>
            <span className={`tone-${c.tone}`}>{c.state}</span>
            <span className="system-detail">{c.detail}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function TodoPanel({
  items,
  checks,
  attention,
  pending,
  loading,
  failed,
}: {
  items: TodoItem[];
  checks: SystemCheck[];
  attention: OverviewAttention | undefined;
  pending: number;
  loading: boolean;
  failed: boolean;
}) {
  return (
    <section className="panel todo-panel" aria-labelledby="todo-title">
      <div className="panel-head">
        <h2 id="todo-title">
          待处理 {items.length > 0 && <span className="panel-count">{items.length}</span>}
        </h2>
      </div>
      {items.length > 0 && (
        <ul className="todo-list">
          {items.map((item) => (
            <li key={item.key}>
              <a
                href={item.href}
                target={item.external ? "_blank" : undefined}
                rel={item.external ? "noreferrer noopener" : undefined}
              >
                <span className={`dot dot-${item.tone}`} aria-hidden="true" />
                <span className="todo-title">{item.title}</span>
                <span className="todo-desc">{item.desc}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {loading && <SkeletonBlock lines={3} />}
      {failed && <p className="panel-note">有一部分状态读取失败，请点右上角“刷新”。</p>}
      {!items.length && !loading && !failed && (
        <p className="todo-clear">
          <CheckCircle2 size={17} aria-hidden="true" />
          没有需要处理的事
        </p>
      )}
      {attention && <SourceCounts attention={attention} pending={pending} />}
      {checks.length > 0 && <SystemChecks checks={checks} />}
    </section>
  );
}
