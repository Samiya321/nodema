import { formatNumber } from "../../lib/format";

export function SelectionBar({
  selected,
  total,
  widening,
  busy,
  onWiden,
  onTest,
  onEnabled,
  onClear,
}: {
  selected: number;
  total: number;
  widening: boolean;
  busy: boolean;
  onWiden: () => void;
  onTest: () => void;
  onEnabled: (enabled: boolean) => void;
  onClear: () => void;
}) {
  return (
    <div className="selection-bar" role="region" aria-label="批量操作">
      <strong className="selection-count">已选 {formatNumber(selected)} 个</strong>
      {selected < total && (
        <button type="button" className="sel-btn sel-btn-ghost" disabled={widening} onClick={onWiden}>
          {widening ? "读取中…" : `选中全部 ${formatNumber(total)} 个结果`}
        </button>
      )}
      <span className="sel-divider" aria-hidden="true" />
      <button type="button" className="sel-btn sel-btn-primary" disabled={busy} onClick={onTest}>
        检测所选
      </button>
      <button type="button" className="sel-btn" disabled={busy} onClick={() => onEnabled(true)}>
        启用
      </button>
      <button
        type="button"
        className="sel-btn"
        disabled={busy}
        title="停用后不再检测，也不会进入订阅"
        onClick={() => onEnabled(false)}
      >
        停用
      </button>
      <button type="button" className="sel-btn sel-btn-ghost" disabled={busy} onClick={onClear}>
        取消选择
      </button>
    </div>
  );
}
