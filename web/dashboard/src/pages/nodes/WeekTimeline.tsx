import { useState } from "react";
import type { ObservationDay } from "../../types/api";

const DAY_LABELS: Record<string, string> = {
  UP: "通过",
  DOWN: "失败",
  UNTESTED: "未检测",
};

export function lossText(v?: number | null): string {
  return v === null || v === undefined ? "—" : (v * 100).toFixed(1) + "%";
}

export function WeekTimeline({ days }: { days?: ObservationDay[] }) {
  const [selectedIdx, setSelectedIdx] = useState(() => (days ? Math.max(0, days.length - 1) : 0));
  if (!days || !days.length) return null;
  const active = days[Math.min(selectedIdx, days.length - 1)];
  const desc =
    active.status === "UNTESTED"
      ? `${active.day} · 未取得可用性结果`
      : `${active.day} · ${active.successful} 次通过 · ${active.failed} 次失败`;

  return (
    <div className="stack-sm">
      <h3>最近 7 天 · 北京时间</h3>
      <div className="timeline-grid" role="group" aria-label="近 7 天检测状态">
        {days.map((day, idx) => {
          const pressed = idx === Math.min(selectedIdx, days.length - 1);
          return (
            <button
              key={day.day}
              type="button"
              className={`timeline-cell status-${day.status}${pressed ? " is-active" : ""}`}
              aria-label={`${day.day} ${DAY_LABELS[day.status] || day.status}`}
              aria-pressed={pressed}
              onClick={() => setSelectedIdx(idx)}
            >
              <time dateTime={day.day}>{day.day.slice(5)}</time>
              <span>{DAY_LABELS[day.status] || day.status}</span>
            </button>
          );
        })}
      </div>
      <p className="hint" role="status">
        {desc}
      </p>
    </div>
  );
}
