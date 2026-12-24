// Node list, details, share links and enabling or disabling one node.
import { catalogPageText, type catalogPage, filtersFromParams } from "./catalog.js";
import { nodeAccess } from "./grading.js";
import { blob, body, json, type Row, type Rows, securityHeaders, uuid } from "./http.js";
import { SafeError } from "./security.js";
import { withName } from "./share.js";

export type NodesContext = {
  rows: Rows;
  page: (filters?: Row, sort?: string, offset?: number, limit?: number) => ReturnType<typeof catalogPage>;
  freshnessHours: number;
  defaultTemplate: string;
};

export async function handleNodes(
  request: Request,
  { rows, page, freshnessHours, defaultTemplate }: NodesContext,
): Promise<Response | undefined> {
  const url = new URL(request.url),
    path = url.pathname,
    method = request.method;
  if (path === "/api/nodes" && method === "GET") {
    // The list serves a bounded dashboard page; compact remains for grouped views.
    const view = url.searchParams.get("view") ?? "full";
    if (!["full", "compact", "dashboard", "ids"].includes(view))
      throw new SafeError("INVALID_NODE_QUERY");
    const offset = Number(url.searchParams.get("offset") ?? 0),
      limit = Number(url.searchParams.get("limit") ?? 100);
    if (
      !Number.isInteger(offset) ||
      (offset < 0 || offset > 2147483647) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > (["compact", "ids"].includes(view) ? 20000 : 500)
    )
      throw new SafeError("INVALID_PAGINATION", 422);
    const filters = filtersFromParams(url.searchParams),
      sort = url.searchParams.get("sort") ?? "short_id:asc";
    if (view === "compact" || view === "ids" || view === "dashboard")
      return new Response(
        await catalogPageText(
          rows,
          defaultTemplate,
          freshnessHours,
          filters,
          sort,
          offset,
          limit,
          view,
        ),
        {
          headers: {
            ...securityHeaders,
            "Content-Type": "application/json; charset=utf-8",
          },
        },
      );
    return json(await page(filters, sort, offset, limit));
  }
  const accessMatch = /^\/api\/nodes\/([^/]+)\/access$/.exec(path);
  if (accessMatch && method === "GET")
    return json(await nodeAccess(rows, uuid(accessMatch[1]), url.searchParams));
  const shareMatch = /^\/api\/nodes\/([^/]+)\/share$/.exec(path);
  if (shareMatch && method === "GET") {
    // Credentials: fetched only on an explicit click, never cached (no-store).
    const id = uuid(shareMatch[1]);
    const node = (await page({ id }, "short_id:asc", 0, 1)).items[0];
    if (!node) throw new SafeError("NODE_NOT_FOUND", 404);
    const link = (
      await rows(
        "SELECT uri,error_code,omitted FROM node_share_links WHERE node_id=$1",
        [id],
      )
    )[0];
    const name = String(node.name);
    if (!link) return json({ name, uri: null, error_code: "SHARE_PENDING" });
    return json({
      name,
      uri: link.uri ? withName(String(link.uri), name) : null,
      error_code: link.uri ? null : link.error_code,
      omitted: link.omitted ? String(link.omitted).split(",") : [],
    });
  }
  const aliasMatch = /^\/api\/nodes\/([^/]+)\/aliases$/.exec(path);
  if (aliasMatch && method === "GET") {
    const id = uuid(aliasMatch[1]);
    if (!(await rows("SELECT id FROM nodes WHERE id=$1", [id])).length)
      throw new SafeError("NODE_NOT_FOUND", 404);
    const result = [];
    for (const row of await rows(
      "SELECT ns.source_id,ns.aliases_data,ns.is_present,s.name FROM node_sources ns JOIN sources s ON ns.source_id=s.id WHERE ns.node_id=$1",
      [id],
    )) {
      result.push({
        source_name: row.name,
        is_present: row.is_present,
        aliases: JSON.parse(
          Buffer.from(blob(row.aliases_data)).toString("utf8"),
        ),
      });
    }
    return json(result);
  }
  const nodeMatch = /^\/api\/nodes\/([^/]+)$/.exec(path);
  if (nodeMatch) {
    const id = uuid(nodeMatch[1]);
    if (method === "PATCH") {
      const data = await body(request);
      if (typeof data.enabled !== "boolean")
        throw new SafeError("INVALID_REQUEST", 422);
      const changed = await rows(
        "UPDATE nodes SET enabled=$2 WHERE id=$1 RETURNING id",
        [id, data.enabled],
      );
      if (!changed.length) throw new SafeError("NODE_NOT_FOUND", 404);
      return json({ status: "UPDATED" });
    }
    if (method === "GET") {
      const vantage = url.searchParams.get("vantage");
      const node = (
        await page(vantage ? { id, vantage } : { id }, "short_id:asc", 0, 1)
      ).items[0];
      if (!node) throw new SafeError("NODE_NOT_FOUND", 404);
      const detail = (await rows(
        `SELECT nodema_node_lineage($1) AS lineage,
          nodema_node_observations($1) || nodema_observation_evidence($1) || nodema_recent_checks($1) AS observations,
          (SELECT to_jsonb(c)-'node_id'-'provider_id'
           FROM nodema_node_classification c WHERE c.node_id=$1) AS classification`,
        [id],
      ))[0];
      const lineage = detail.lineage as Row;
      return json({
        ...node,
        sources: lineage.sources,
        exports: lineage.exports,
        observations: detail.observations,
        classification: detail.classification,
        published_observation:
          (
            await rows(
              "SELECT r.* FROM node_current_status c JOIN test_results r ON r.id=c.last_result_id WHERE c.node_id=$1",
              [id],
            )
          )[0] ?? null,
        history: await rows(
          "SELECT * FROM test_results WHERE node_id=$1 ORDER BY checked_at DESC,id DESC LIMIT 100",
          [id],
        ),
      });
    }
  }
  return undefined;
}
