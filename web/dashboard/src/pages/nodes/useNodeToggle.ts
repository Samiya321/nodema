import { useState } from "react";
import { api, invalidateReads } from "../../api/client";
import { useApp } from "../../state/AppContext";
import { invalidateNodeCaches } from "../../state/nodeListStore";

/** Enable or disable one node, then refresh everything that lists it. */
export function useNodeToggle(node: { id: string; enabled: boolean } | undefined, refetch: () => void) {
  const { toast, fail } = useApp();
  const [toggling, setToggling] = useState(false);

  const toggle = async () => {
    if (!node || toggling) return;
    setToggling(true);
    try {
      await api(`/nodes/${encodeURIComponent(node.id)}`, {
        method: "PATCH",
        body: { enabled: !node.enabled },
      });
      toast(node.enabled ? "已停用，不再检测，也不会进入订阅。" : "已启用。", "ok");
      invalidateNodeCaches();
      invalidateReads();
      refetch();
    } catch (err) {
      fail(err);
    } finally {
      setToggling(false);
    }
  };

  return { toggling, toggle };
}
