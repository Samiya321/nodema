import { CopyTextButton, Modal } from "../../components/ui";

export function subscriptionUrl(id: string, token: string): string {
  const url = new URL(`/subscriptions/${id}`, window.location.origin);
  url.searchParams.set("token", token);
  return url.href;
}

export function SubscriptionLinkModal({
  id,
  token,
  onClose,
}: {
  id: string;
  token: string;
  onClose: () => void;
}) {
  const href = subscriptionUrl(id, token);

  return (
    <Modal title="私有订阅链接" onClose={onClose}>
      <div className="stack">
        <p className="hint">
          这是私有链接，请像密码一样保管。首次生成完成前访问会提示稍后重试。
        </p>
        <input
          type="text"
          readOnly
          className="input mono"
          aria-label="私有订阅链接"
          value={href}
          onFocus={(e) => e.currentTarget.select()}
        />
        <div className="row-wrap">
          <CopyTextButton text={href} label="复制订阅链接" />
        </div>
      </div>
    </Modal>
  );
}
