import { ArrowLeft } from "lucide-react";
import { useApiQuery } from "../../api/client";
import {
  CopyPageLinkButton,
  EmptyState,
  ErrorState,
  Pagination,
  SkeletonBlock,
  StatusBadge,
} from "../../components/ui";
import { errorText } from "../../lib/errors";
import { formatDate, formatNumber } from "../../lib/format";
import {
  LINEAGE_PAGE_SIZE,
  exportHref,
  nodeHref,
  readPageParam,
  type PageName,
} from "../../lib/router";
import type { ExportMembersResponse, ExportProfile } from "../../types/api";

export function ExportDetailView({
  params,
  go,
}: {
  params: URLSearchParams;
  go: (name: PageName, params?: URLSearchParams | Record<string, string>) => void;
}) {
  const id = params.get("subscription") || "";
  const page = readPageParam(params);
  const versionParam = params.get("version");

  const membersQuery = new URLSearchParams({
    limit: String(LINEAGE_PAGE_SIZE),
    offset: String(page * LINEAGE_PAGE_SIZE),
  });
  if (versionParam) membersQuery.set("version", versionParam);

  const profileQ = useApiQuery<ExportProfile>(`/exports/${encodeURIComponent(id)}`, {
    cached: false,
    keepPrevious: false,
  });
  const membersQ = useApiQuery<ExportMembersResponse>(
    `/exports/${encodeURIComponent(id)}/members?${membersQuery.toString()}`,
    { cached: false, keepPrevious: false },
  );

  if (profileQ.loading || membersQ.loading) {
    return (
      <div className="page">
        <a href="#/exports" className="back-link">
          <ArrowLeft size={15} /> 返回订阅列表
        </a>
        <section className="card">
          <SkeletonBlock lines={5} />
        </section>
      </div>
    );
  }

  if (profileQ.error || membersQ.error || !profileQ.data || !membersQ.data) {
    return (
      <div className="page">
        <a href="#/exports" className="back-link">
          <ArrowLeft size={15} /> 返回订阅列表
        </a>
        <section className="card">
          <ErrorState
            message={errorText(profileQ.error?.code || membersQ.error?.code)}
            onRetry={() => {
              profileQ.refetch();
              membersQ.refetch();
            }}
          />
        </section>
      </div>
    );
  }

  const profile = profileQ.data;
  const members = membersQ.data;
  const pages = Math.max(1, Math.ceil(members.total / LINEAGE_PAGE_SIZE));

  return (
    <div className="page">
      <a href="#/exports" className="back-link">
        <ArrowLeft size={15} />
        <span>返回订阅列表</span>
      </a>

      <header className="page-header">
        <div>
          <h1 className="page-title">{profile.name}</h1>
        </div>
        <CopyPageLinkButton href={exportHref(id)} />
      </header>

      <section className="card">
        <div className="card-head">
          <h2>最近一次生成</h2>
        </div>
        {members.version ? (
          <p>
            <strong>v{members.version}</strong> · {formatDate(members.built_at)} ·{" "}
            {formatNumber(members.total)} 个成员
            {!members.serving && <span className="muted"> · 当前未提供下载</span>}
          </p>
        ) : (
          <p className="muted">首次生成完成后可查看成员。</p>
        )}
        <p className="hint">
          点开成员可追到直接来源和上级来源。成员对应最近成品，节点详情显示目前保留的来源记录。
        </p>
      </section>

      {members.changed ? (
        <div className="callout callout-info row-between">
          <span>订阅已生成新版本。</span>
          <a href={exportHref(id)} className="btn btn-sm">
            查看最新成员
          </a>
        </div>
      ) : members.items.length === 0 ? (
        <div className="card">
          <EmptyState title="没有可显示的成员" />
        </div>
      ) : (
        <div className="table-card">
          <div className="table-wrap table-wrap-flush">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">节点</th>
                  <th scope="col">编号</th>
                  <th scope="col">当前状态</th>
                </tr>
              </thead>
              <tbody>
                {members.items.map((n) => (
                  <tr key={n.id}>
                    <td data-label="节点">
                      <a href={nodeHref(n.id)}>{n.name || n.short_id}</a>
                    </td>
                    <td className="mono" data-label="编号">
                      {n.short_id}
                    </td>
                    <td data-label="当前状态">
                      <StatusBadge status={n.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pages > 1 && (
            <footer className="table-footer">
              <span className="table-range">
                第 {page + 1} / {pages} 页，共 {formatNumber(members.total)} 个成员
              </span>
              <Pagination
                page={page}
                pages={pages}
                onPage={(idx) => {
                  const next = new URLSearchParams({
                    subscription: id,
                    version: String(members.version),
                  });
                  if (idx > 0) next.set("page", String(idx));
                  go("exports", next);
                }}
              />
            </footer>
          )}
        </div>
      )}
    </div>
  );
}
