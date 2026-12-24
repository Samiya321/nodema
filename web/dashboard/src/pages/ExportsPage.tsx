import { useCallback, useEffect, useRef, useState } from "react";
import { History, KeyRound, Link2, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api, readAPI, useApiQuery } from "../api/client";
import { RowMenu, type RowMenuItem } from "../components/RowMenu";
import { EmptyState, ErrorState, Modal, SkeletonBlock, StatusBadge } from "../components/ui";
import { errorText } from "../lib/errors";
import { exportSummaryParts, seedExportFiltersFromParams } from "../lib/filters";
import { formatAgo, formatBytes, formatDate, formatNumber } from "../lib/format";
import { vantageName } from "../lib/grades";
import { exportHref, type PageName } from "../lib/router";
import { useApp } from "../state/AppContext";
import type {
  ExportFilterSpec,
  ExportProfile,
  ExportVersion,
  GradingPolicyResponse,
  ProviderItem,
  Vantage,
} from "../types/api";
import { CopyLinkButton } from "./exports/CopyLinkButton";
import { isCurated } from "./exports/curated";
import { EXPORT_STATES, formatName } from "./exports/formats";
import { SubscriptionLinkModal } from "./exports/SubscriptionLinkModal";
import { ExportFormModal } from "./exports/ExportFormModal";
import { ExportDetailView } from "./exports/ExportDetailView";

function contentText(spec: ExportFilterSpec): string {
  if (isCurated(spec)) {
    const extras = [
      spec.node_group && (spec.node_group === "AIRPORT" ? "仅机场" : "仅自建"),
      spec.vantage && spec.vantage !== "CN" && `按${vantageName(spec.vantage)}的等级`,
    ].filter(Boolean);
    return ["自动精选", `每个地区最多 ${spec.max_per_country} 个，共 ${spec.limit} 个以内`, ...extras].join("，");
  }
  return exportSummaryParts(spec).join("，") || "全部可用节点";
}

export function ExportsPage({
  params,
  go,
}: {
  params: URLSearchParams;
  go: (name: PageName, params?: URLSearchParams | Record<string, string>) => void;
}) {
  if (params.has("subscription")) {
    return <ExportDetailView params={params} go={go} />;
  }

  return <ExportsListView params={params} go={go} />;
}

function ExportsListView({
  params,
  go,
}: {
  params: URLSearchParams;
  go: (name: PageName, params?: URLSearchParams | Record<string, string>) => void;
}) {
  const { toast, fail, confirm } = useApp();
  const { data: profiles, error, loading, refetch } = useApiQuery<ExportProfile[]>("/exports");

  const [formState, setFormState] = useState<{
    providers: ProviderItem[];
    profile: ExportProfile | null;
    fallbackVantage: Vantage;
    seed: ExportFilterSpec;
  } | null>(null);
  const [openingForm, setOpeningForm] = useState(false);
  const [linkInfo, setLinkInfo] = useState<{ id: string; token: string } | null>(null);
  const [versionsModal, setVersionsModal] = useState<{
    name: string;
    versions: ExportVersion[];
  } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const openEditor = useCallback(
    async (profileId?: string) => {
      setOpeningForm(true);
      try {
        const [providers, policy, profileData] = await Promise.all([
          readAPI<ProviderItem[]>("/providers"),
          readAPI<GradingPolicyResponse>("/grading-policy").catch(() => null),
          profileId ? api<ExportProfile>(`/exports/${encodeURIComponent(profileId)}`) : null,
        ]);
        const seed = !profileId && params.get("new") === "1" ? seedExportFiltersFromParams(params) : {};
        setFormState({
          providers,
          profile: profileData,
          fallbackVantage: policy?.policy?.default_vantage || "CN",
          seed,
        });
      } catch (err) {
        fail(err);
      } finally {
        setOpeningForm(false);
      }
    },
    [params, fail],
  );

  // Auto-open creation modal when navigated from Nodes page ("用当前筛选创建订阅")
  const openedNewRef = useRef(false);
  useEffect(() => {
    if (params.get("new") === "1" && !openedNewRef.current) {
      openedNewRef.current = true;
      void openEditor();
    } else if (params.get("new") !== "1") {
      openedNewRef.current = false;
    }
  }, [params, openEditor]);

  const showLink = async (id: string) => {
    setBusyId(id);
    try {
      const res = await api<{ id: string; token: string }>(`/exports/${encodeURIComponent(id)}/link`);
      setLinkInfo(res);
    } catch (err) {
      fail(err);
    } finally {
      setBusyId(null);
    }
  };

  const rebuild = async (id: string) => {
    setBusyId(id);
    try {
      await api(`/exports/${encodeURIComponent(id)}/retry`, { method: "POST" });
      toast("已提交重新生成。", "ok");
      refetch();
    } catch (err) {
      fail(err);
    } finally {
      setBusyId(null);
    }
  };

  const rotateToken = async (p: ExportProfile) => {
    const res = await confirm({
      title: "更换链接密钥",
      message: "旧链接会立即失效，客户端需要更新为新链接。",
      action: "更换",
    });
    if (!res.confirmed) return;
    setBusyId(p.id);
    try {
      const rotated = await api<{ id: string; token: string }>(
        `/exports/${encodeURIComponent(p.id)}/token`,
        { method: "POST" },
      );
      setLinkInfo(rotated);
    } catch (err) {
      fail(err);
    } finally {
      setBusyId(null);
    }
  };

  const showVersions = async (p: ExportProfile) => {
    setBusyId(p.id);
    try {
      const versions = await api<ExportVersion[]>(
        `/exports/${encodeURIComponent(p.id)}/versions`,
      );
      setVersionsModal({ name: p.name, versions });
    } catch (err) {
      fail(err);
    } finally {
      setBusyId(null);
    }
  };

  const revoke = async (p: ExportProfile) => {
    const res = await confirm({
      title: "撤销订阅",
      message: `撤销「${p.name}」？链接会立即失效且无法恢复。`,
      action: "撤销",
      danger: true,
    });
    if (!res.confirmed) return;
    setBusyId(p.id);
    try {
      await api(`/exports/${encodeURIComponent(p.id)}`, { method: "DELETE" });
      toast("已撤销订阅方案。", "ok");
      refetch();
    } catch (err) {
      fail(err);
    } finally {
      setBusyId(null);
    }
  };

  const menuItems = (p: ExportProfile, active: boolean): RowMenuItem[] => {
    const versions = {
      key: "versions",
      label: "历史版本",
      icon: <History size={14} />,
      onSelect: () => void showVersions(p),
    };
    if (!active) return [versions];
    return [
      { key: "link", label: "查看链接", icon: <Link2 size={14} />, onSelect: () => void showLink(p.id) },
      ...(p.status === "BUILDING"
        ? []
        : [
            {
              key: "rebuild",
              label: "立即更新内容",
              icon: <RefreshCw size={14} />,
              onSelect: () => void rebuild(p.id),
            },
          ]),
      ...(p.current_version > 0 ? [versions] : []),
      { key: "rotate", label: "更换链接密钥", icon: <KeyRound size={14} />, onSelect: () => void rotateToken(p) },
      { key: "revoke", label: "撤销订阅", icon: <Trash2 size={14} />, danger: true, onSelect: () => void revoke(p) },
    ];
  };

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1 className="page-title">订阅</h1>
          <p className="page-subtitle">
            链接固定不变，内容每天自动更新。支持 Clash、小火箭、Surge 等客户端
          </p>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          disabled={openingForm}
          onClick={() => void openEditor()}
        >
          <Plus size={15} />
          <span>新建订阅</span>
        </button>
      </header>

      {loading && !profiles ? (
        <section className="card">
          <SkeletonBlock lines={5} />
        </section>
      ) : error && !profiles ? (
        <section className="card">
          <ErrorState message={errorText(error.code)} onRetry={refetch} />
        </section>
      ) : !profiles || profiles.length === 0 ? (
        <section className="card">
          <EmptyState
            title="还没有订阅"
            hint="新建后会得到一条固定链接，节点每天自动挑选；也可以自己按等级、地区等条件来定。"
            action={
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void openEditor()}
              >
                <Plus size={14} /> 新建订阅
              </button>
            }
          />
        </section>
      ) : (
        <>
          <div className="table-card">
            <div className="table-wrap table-wrap-flush">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">订阅</th>
                    <th scope="col">内容</th>
                    <th scope="col">状态</th>
                    <th scope="col" className="num">
                      节点
                    </th>
                    <th scope="col">更新</th>
                    <th scope="col" className="num">
                      操作
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {profiles.map((p) => {
                    const active = p.status !== "REVOKED" && p.status !== "EXPIRED";
                    const [stLabel, stTone] = EXPORT_STATES[p.status] || [p.status, "mute"];
                    return (
                      <tr key={p.id} className={!active ? "is-dim" : undefined}>
                        <td className="export-name-cell" data-label="订阅">
                          <div className="cell-stack">
                            <a href={exportHref(p.id)} className="row-title">
                              {p.name}
                            </a>
                            <span className="muted tiny">{formatName(p.format)}</span>
                          </div>
                        </td>
                        <td className="export-content-cell" data-label="内容">
                          {contentText(p.filter_spec)}
                        </td>
                        <td data-label="状态">
                          <div className="cell-stack">
                            <StatusBadge label={stLabel} tone={stTone} />
                            {p.error_code && (
                              <span className="tiny bad-text">{errorText(p.error_code)}</span>
                            )}
                          </div>
                        </td>
                        <td className="num" data-label="节点">
                          {p.serving ? formatNumber(p.node_count) : "—"}
                        </td>
                        <td data-label="更新">
                          <div className="cell-stack">
                            <span title={p.built_at ? formatDate(p.built_at) : undefined}>
                              {p.current_version ? formatAgo(p.built_at) : "尚未生成"}
                            </span>
                            {p.expires_at && (
                              <span className="muted tiny">{formatDate(p.expires_at)} 到期</span>
                            )}
                          </div>
                        </td>
                        <td className="num" data-label="操作">
                          <div className="row-actions">
                            {active && (
                              <>
                                <CopyLinkButton small profile={p} onManualCopy={setLinkInfo} />
                                <button
                                  type="button"
                                  className="btn btn-quiet btn-sm"
                                  disabled={busyId === p.id}
                                  onClick={() => void openEditor(p.id)}
                                >
                                  <Pencil size={13} /> 编辑
                                </button>
                              </>
                            )}
                            {(active || p.current_version > 0) && (
                              <RowMenu
                                label={`「${p.name}」的更多操作`}
                                disabled={busyId === p.id}
                                items={menuItems(p, active)}
                              />
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {formState && (
        <ExportFormModal
          providers={formState.providers}
          profile={formState.profile}
          fallbackVantage={formState.fallbackVantage}
          seed={formState.seed}
          onClose={() => {
            setFormState(null);
            if (params.has("new")) go("exports");
          }}
          onSaved={(result) => {
            const wasNew = !formState.profile && params.has("new");
            setFormState(null);
            if (result.token) setLinkInfo({ id: result.id, token: result.token });
            toast(
              result.pipeline?.dispatched ? "已保存，正在生成。" : "已保存，等待下一次生成。",
              "ok",
            );
            if (wasNew) go("exports");
            else refetch();
          }}
        />
      )}

      {linkInfo && (
        <SubscriptionLinkModal
          id={linkInfo.id}
          token={linkInfo.token}
          onClose={() => setLinkInfo(null)}
        />
      )}

      {versionsModal && (
        <Modal
          title={`「${versionsModal.name}」版本记录`}
          onClose={() => setVersionsModal(null)}
        >
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">版本</th>
                  <th scope="col">生成时间</th>
                  <th scope="col" className="num">
                    节点
                  </th>
                  <th scope="col" className="num">
                    大小
                  </th>
                </tr>
              </thead>
              <tbody>
                {versionsModal.versions.map((v) => (
                  <tr key={v.version_no}>
                    <td data-label="版本">v{v.version_no}</td>
                    <td data-label="生成时间">{formatDate(v.created_at)}</td>
                    <td className="num" data-label="节点">
                      {formatNumber(v.node_count)}
                    </td>
                    <td className="num" data-label="大小">
                      {formatBytes(v.payload_bytes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Modal>
      )}
    </div>
  );
}
