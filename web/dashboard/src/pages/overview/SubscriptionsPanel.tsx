import { useState } from "react";
import { Plus } from "lucide-react";
import { SkeletonBlock, StatusBadge } from "../../components/ui";
import { formatAgo, formatNumber } from "../../lib/format";
import { exportHref, pageHref } from "../../lib/router";
import type { ExportProfile } from "../../types/api";
import { CopyLinkButton, type SubscriptionLink } from "../exports/CopyLinkButton";
import { EXPORT_STATES, formatName } from "../exports/formats";
import { SubscriptionLinkModal } from "../exports/SubscriptionLinkModal";

const SHOWN = 5;

function SubscriptionRow({
  profile,
  onManualCopy,
}: {
  profile: ExportProfile;
  onManualCopy: (link: SubscriptionLink) => void;
}) {
  const [label, tone] = EXPORT_STATES[profile.status] || [profile.status, "mute"];
  return (
    <li className="sub-row">
      <div className="sub-main">
        <a href={exportHref(profile.id)} className="sub-name">
          {profile.name}
        </a>
        <span className="sub-format">{formatName(profile.format)}</span>
      </div>
      <span className="sub-fact">
        {profile.serving ? `${formatNumber(profile.node_count)} 个节点` : "还没有内容"}
      </span>
      <span className="sub-fact">
        {profile.status === "READY" ? (
          `${formatAgo(profile.built_at)}更新`
        ) : (
          <StatusBadge label={label} tone={tone} />
        )}
      </span>
      <CopyLinkButton profile={profile} onManualCopy={onManualCopy} />
    </li>
  );
}

export function SubscriptionsPanel({
  profiles,
  failed,
}: {
  profiles: ExportProfile[] | undefined;
  failed: boolean;
}) {
  const [manualLink, setManualLink] = useState<SubscriptionLink | null>(null);
  const newHref = pageHref("exports", { new: "1" });

  return (
    <section className="panel" aria-labelledby="subscriptions-title">
      <div className="panel-head">
        <h2 id="subscriptions-title">我的订阅</h2>
        {profiles && profiles.length > 0 && (
          <div className="panel-links">
            {profiles.length > SHOWN && (
              <a href="#/exports">全部 {formatNumber(profiles.length)} 个</a>
            )}
            <a href={newHref}>
              <Plus size={14} aria-hidden="true" /> 新建订阅
            </a>
          </div>
        )}
      </div>
      {!profiles ? (
        failed ? (
          <p className="panel-note">订阅读取失败，请点右上角“刷新”。</p>
        ) : (
          <SkeletonBlock lines={3} />
        )
      ) : profiles.length === 0 ? (
        <div className="sub-empty">
          <div>
            <strong>还没有订阅</strong>
            <p>
              新建后会得到一条固定链接，粘贴到 Clash、小火箭或 Surge 里就能用。节点每天自动挑选，链接不变。
            </p>
          </div>
          <a href={newHref} className="btn btn-primary">
            <Plus size={14} aria-hidden="true" /> 新建订阅
          </a>
        </div>
      ) : (
        <ul className="sub-list">
          {profiles.slice(0, SHOWN).map((p) => (
            <SubscriptionRow key={p.id} profile={p} onManualCopy={setManualLink} />
          ))}
        </ul>
      )}
      {manualLink && (
        <SubscriptionLinkModal
          id={manualLink.id}
          token={manualLink.token}
          onClose={() => setManualLink(null)}
        />
      )}
    </section>
  );
}
