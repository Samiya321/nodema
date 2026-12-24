import { useId, useRef, type ReactNode, type ToggleEvent } from "react";
import { MoreHorizontal } from "lucide-react";

const GAP = 4;
const ITEM_HEIGHT = 34;
const PADDING = 10;

export interface RowMenuItem {
  key: string;
  label: string;
  icon: ReactNode;
  danger?: boolean;
  onSelect: () => void;
}

/** The less common actions of a table row. A native popover, so the table cannot clip it. */
export function RowMenu({
  label,
  items,
  disabled = false,
}: {
  label: string;
  items: RowMenuItem[];
  disabled?: boolean;
}) {
  const id = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Placed before it shows, so it never flashes in the wrong spot.
  const place = (event: ToggleEvent<HTMLDivElement>) => {
    const menu = menuRef.current;
    const button = buttonRef.current;
    if (event.newState !== "open" || !menu || !button) return;
    const box = button.getBoundingClientRect();
    const height = items.length * ITEM_HEIGHT + PADDING;
    const fitsBelow = box.bottom + GAP + height <= window.innerHeight;
    menu.style.top = `${fitsBelow ? box.bottom + GAP : box.top - GAP - height}px`;
    menu.style.right = `${document.documentElement.clientWidth - box.right}px`;
    window.addEventListener("scroll", () => menu.hidePopover(), { once: true, capture: true });
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="btn-icon"
        aria-label={label}
        title="更多操作"
        disabled={disabled}
        popoverTarget={id}
      >
        <MoreHorizontal size={16} />
      </button>
      <div ref={menuRef} id={id} popover="auto" className="row-menu" onBeforeToggle={place}>
        {items.map((item) => (
          <button
            key={item.key}
            type="button"
            className={item.danger ? "is-danger" : undefined}
            onClick={() => {
              menuRef.current?.hidePopover();
              item.onSelect();
            }}
          >
            {item.icon}
            {item.label}
          </button>
        ))}
      </div>
    </>
  );
}
