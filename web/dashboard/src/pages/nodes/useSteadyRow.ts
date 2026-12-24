import { useLayoutEffect, useRef } from "react";

export const nodeRowId = (id: string) => `node-row-${id}`;

const topOf = (id: string) => document.getElementById(nodeRowId(id))?.getBoundingClientRect().top;

/** Opening or closing the side panel changes row heights; keep the row in question where it was. */
export function useSteadyRow(pickedId: string | null) {
  const held = useRef<{ id: string; top: number } | null>(null);

  useLayoutEffect(() => {
    const before = held.current;
    held.current = null;
    const top = before ? topOf(before.id) : undefined;
    if (before && top !== undefined) window.scrollBy(0, top - before.top);
  }, [pickedId]);

  return (id: string) => {
    const top = topOf(id);
    held.current = top === undefined ? null : { id, top };
  };
}
