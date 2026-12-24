import { formatNumber } from "../../lib/format";
import { BUCKETS, BUCKET_HINT, BUCKET_TEXT, VANTAGES } from "../../lib/grades";
import type { QualityBucket, Vantage } from "../../types/api";

const ALWAYS_SHOWN = new Set<QualityBucket>(["S", "A", "B", "C", "D"]);

export function GradeFilter({
  counts,
  chosen,
  vantage,
  onToggle,
  onClear,
  onVantage,
}: {
  counts: Record<QualityBucket, number>;
  chosen: Set<QualityBucket>;
  vantage: Vantage;
  onToggle: (bucket: QualityBucket) => void;
  onClear: () => void;
  onVantage: (vantage: string) => void;
}) {
  const shown = BUCKETS.filter((b) => counts[b] > 0 || chosen.has(b) || ALWAYS_SHOWN.has(b));
  const total = shown.reduce((sum, b) => sum + counts[b], 0);
  return (
    <div className="grade-filter">
      <div className="grade-chips" role="group" aria-label="按等级筛选（可多选）">
        {shown.map((b) => {
          const active = chosen.has(b);
          const share = total > 0 ? Math.round((counts[b] / total) * 100) : 0;
          return (
            <button
              key={b}
              type="button"
              className={`grade-chip${active ? " is-active" : ""}`}
              aria-pressed={active}
              disabled={counts[b] === 0 && !active}
              title={`${BUCKET_HINT[b]}（占 ${share}%）`}
              onClick={() => onToggle(b)}
            >
              <span className={`swatch seg-${b}`} aria-hidden="true" />
              <span>{BUCKET_TEXT[b]}</span>
              <strong>{formatNumber(counts[b])}</strong>
            </button>
          );
        })}
        {chosen.size > 0 && (
          <button type="button" className="btn btn-quiet btn-sm" onClick={onClear}>
            取消等级筛选
          </button>
        )}
      </div>
      <label className="vantage-pick">
        <span>等级视角</span>
        <select
          className="select select-sm"
          aria-label="等级视角"
          value={vantage}
          onChange={(e) => onVantage(e.target.value)}
        >
          {VANTAGES.map(([key, text]) => (
            <option key={key} value={key}>
              {text}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
