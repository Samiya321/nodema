import { X } from "lucide-react";
import { displayFilterValue, filterLabel } from "../../lib/filters";
import type { ProviderItem } from "../../types/api";

function chipValue(key: string, value: string, providers: ProviderItem[]): string {
  if (key === "provider_id") return providers.find((p) => p.id === value)?.name || "已选";
  return key === "source_id" ? "已选来源" : displayFilterValue(key, value);
}

export function ActiveFilters({
  chips,
  providers,
  onRemove,
  onReset,
}: {
  chips: Array<[string, string]>;
  providers: ProviderItem[];
  onRemove: (key: string) => void;
  onReset: () => void;
}) {
  if (!chips.length) return null;
  return (
    <div className="chip-bar">
      {chips.map(([key, value]) => (
        <button
          key={key}
          type="button"
          className="filter-chip"
          title="移除此条件"
          onClick={() => onRemove(key)}
        >
          <span className="chip-key">{filterLabel(key)}</span>
          <span className="chip-val">{chipValue(key, value, providers)}</span>
          <X size={12} className="chip-x" aria-hidden="true" />
        </button>
      ))}
      <button type="button" className="btn btn-quiet btn-sm" onClick={onReset}>
        清除全部条件
      </button>
    </div>
  );
}
