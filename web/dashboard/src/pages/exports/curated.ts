import type { ExportFilterSpec } from "../../types/api";

/** "Pick a few good ones": what a new subscription contains unless the user chooses conditions. */
export const CURATED_RULES = {
  min_quality_grade: "B",
  min_avail_7d: 0.8,
  min_available_days: 3,
  best_per_server: true,
  sort: "quality_grade:asc",
} as const;

export const CURATED_DEFAULTS = { max_per_country: 5, limit: 40 } as const;

const ADJUSTABLE = new Set(["max_per_country", "limit", "vantage", "node_group"]);

export function isCurated(spec: ExportFilterSpec): boolean {
  const rules: Record<string, unknown> = CURATED_RULES;
  return (
    Boolean(spec.max_per_country && spec.limit) &&
    Object.keys(rules).every((key) => spec[key] === rules[key]) &&
    Object.keys(spec).every((key) => key in rules || ADJUSTABLE.has(key))
  );
}
