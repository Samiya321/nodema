import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { api } from "../../api/client";
import { useApp } from "../../state/AppContext";
import type { ExportProfile } from "../../types/api";
import { subscriptionUrl } from "./SubscriptionLinkModal";

const COPIED_MS = 2000;

export interface SubscriptionLink {
  id: string;
  token: string;
}

/** Copies the link in one click; if the browser refuses, hands the link over to show instead. */
export function CopyLinkButton({
  profile,
  small = false,
  onManualCopy,
}: {
  profile: ExportProfile;
  small?: boolean;
  onManualCopy: (link: SubscriptionLink) => void;
}) {
  const { toast, fail } = useApp();
  const [state, setState] = useState<"idle" | "busy" | "copied">("idle");

  const copy = async () => {
    setState("busy");
    let link: SubscriptionLink;
    try {
      link = await api<SubscriptionLink>(`/exports/${encodeURIComponent(profile.id)}/link`);
    } catch (err) {
      setState("idle");
      fail(err);
      return;
    }
    try {
      await navigator.clipboard.writeText(subscriptionUrl(link.id, link.token));
      setState("copied");
      toast(`已复制「${profile.name}」的订阅链接。`, "ok");
      window.setTimeout(() => setState("idle"), COPIED_MS);
    } catch {
      setState("idle");
      onManualCopy(link);
    }
  };

  return (
    <button
      type="button"
      className={small ? "btn btn-sm" : "btn"}
      disabled={state === "busy"}
      aria-label={`复制「${profile.name}」的订阅链接`}
      onClick={() => void copy()}
    >
      {state === "copied" ? <Check size={14} /> : <Copy size={14} />}
      {state === "copied" ? "已复制" : "复制链接"}
    </button>
  );
}
