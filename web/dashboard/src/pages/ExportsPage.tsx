import { useCallback, useEffect, useRef, useState } from "react";
import { History, KeyRound, Link2, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api, readAPI, useApiQuery } from "../api/client";
import { EmptyState, ErrorState, Modal, SkeletonBlock, StatusBadge } from "../components/ui";
import { errorText } from "../lib/errors";
import { exportSummaryParts, seedExportFiltersFromParams } from "../lib/filters";
import { formatBytes, formatDate, formatNumber } from "../lib/format";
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
import { FORMATS, EXPORT_STATES } from "./exports/formats";
import { SubscriptionLinkModal } from "./exports/SubscriptionLinkModal";
import { ExportFormModal } from "./exports/ExportFormModal";
import { ExportDetailView } from "./exports/ExportDetailView";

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
      title: "更换密钥",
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

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1 className="page-title">导出</h1>
          <p className="page-subtitle">
            按条件预生成 Mihomo / sing-box / URI / JSON / CSV 固定私有订阅链接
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
            title="还没有订阅方案"
            hint="新建一个方案，按等级、类别、地区等条件生成固定的私有订阅链接。"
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
          <dl className="stat-strip">
            <div>
              <dt>活跃方案</dt>
              <dd>
                {formatNumber(
                  profiles.filter((p) => p.status !== "REVOKED" && p.status !== "EXPIRED").length,
                )}
              </dd>
            </div>
            <div>
              <dt>可提供下载</dt>
              <dd>{formatNumber(profiles.filter((p) => p.serving).length)}</dd>
            </div>
            <div>
              <dt>覆盖节点总数</dt>
              <dd>
                {formatNumber(
                  profiles.reduce((sum, p) => sum + (p.serving ? p.node_count || 0 : 0), 0),
                )}
              </dd>
            </div>
            <div>
              <dt>待生成或异常</dt>
              <dd>
                {formatNumber(
                  profiles.filter((p) =>
                    ["PENDING", "BUILDING", "UPDATING", "FAILED"].includes(p.status),
                  ).length,
                )}
              </dd>
            </div>
          </dl>

          <div className="table-card">
            <div className="table-wrap table-wrap-flush">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">方案</th>
                    <th scope="col">条件</th>
                    <th scope="col">状态</th>
                    <th scope="col" className="num">
                      节点
                    </th>
                    <th scope="col">最近生成</th>
                    <th scope="col">有效期</th>
                    <th scope="col" className="num">
                      操作
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {profiles.map((p) => {
                    const active = p.status !== "REVOKED" && p.status !== "EXPIRED";
                    const [stLabel, stTone] = EXPORT_STATES[p.status] || [p.status, "mute"];
                    const parts = exportSummaryParts(p.filter_spec);
                    const isBusy = busyId === p.id;
                    return (
                      <tr key={p.id} className={!active ? "is-dim" : undefined}>
                        <td className="export-name-cell" data-label="方案">
                          <div className="cell-stack">
                            <a href={exportHref(p.id)} className="row-title">
                              {p.name}
                            </a>
                            <span className="muted tiny">
                              {FORMATS.find(([k]) => k === p.format)?.[1] || p.format}
                            </span>
                          </div>
                        </td>
                        <td data-label="条件">
                          <div className="summary-pills">
                            {parts.length > 0 ? (
                              parts.map((part, i) => (
                                <span key={i} className="meta-pill">
                                  {part}
                                </span>
                              ))
                            ) : (
                              <span className="muted small">全部可用节点</span>
                            )}
                          </div>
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
                          {p.serving
                            ? `${formatNumber(p.node_count)}（${formatBytes(p.payload_bytes)}）`
                            : "—"}
                        </td>
                        <td className="muted small" data-label="最近生成">
                          {p.current_version ? `v${p.current_version} · ${formatDate(p.built_at)}` : "尚未生成"}
                        </td>
                        <td className="muted small" data-label="有效期">
                          {p.expires_at ? formatDate(p.expires_at) : "长期"}
                        </td>
                        <td className="num" data-label="操作">
                          <div className="row-actions">
                            {active && (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={isBusy}
                                  onClick={() => void showLink(p.id)}
                                >
                                  <Link2 size={13} /> 链接
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-quiet btn-sm"
                                  disabled={isBusy}
                                  onClick={() => void openEditor(p.id)}
                                >
                                  <Pencil size={13} /> 编辑
                                </button>
                                {p.status !== "BUILDING" && (
                                  <button
                                    type="button"
                                    className="btn btn-quiet btn-sm"
                                    disabled={isBusy}
                                    onClick={() => void rebuild(p.id)}
                                  >
                                    <RefreshCw size={13} /> 重建
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn btn-quiet btn-sm"
                                  disabled={isBusy}
                                  onClick={() => void rotateToken(p)}
                                >
                                  <KeyRound size={13} /> 换密钥
                                </button>
                              </>
                            )}
                            {p.current_version > 0 && (
                              <button
                                type="button"
                                className="btn btn-quiet btn-sm"
                                disabled={isBusy}
                                onClick={() => void showVersions(p)}
                              >
                                <History size={13} /> 版本
                              </button>
                            )}
                            {active && (
                              <button
                                type="button"
                                className="btn btn-quiet btn-sm bad-text"
                                disabled={isBusy}
                                onClick={() => void revoke(p)}
                              >
                                <Trash2 size={13} /> 撤销
                              </button>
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
