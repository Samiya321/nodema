// Adding, listing, editing and removing sources.
import { body, json, type Row, type Rows, text, uuid } from "./http.js";
import { sourceLineage } from "./lineage.js";
import { providerName } from "./management.js";
import { SafeError } from "./security.js";
import { importLinks, subscriptionURL, withSourceURL } from "./source-bulk.js";

export type SourcesContext = {
  rows: Rows;
  freshnessHours: number;
  defaultTemplate: string;
};

const sourceColumns =
  "id,name,type,format_hint,enabled,sync_interval_seconds,content_hash,applied_hash,parser_version,last_checked_at,sync_requested_at,last_synced_at,last_sync_status,last_error_code,last_parse_summary,revision,deleted_at," +
  "kind,detected_kind,parent_source_id,origin_label,user_agent,provider_id,traffic_upload,traffic_download,traffic_total,expires_at,userinfo_at,profile_title,profile_url,last_success_at,created_at," +
  "substring(convert_from(url_data,'UTF8') from '^[A-Za-z]+://([^/:?#]+)') AS url_host";
// Imports and edits never start Actions; the dashboard asks the user to sync/test.
const MANUAL_PIPELINE = { dispatched: false, reason: "MANUAL_SYNC" };
function sourceKind(value: unknown): string {
  const s = value ?? "AUTO";
  if (!["AUTO", "AIRPORT", "SELF_HOSTED"].includes(String(s)))
    throw new SafeError("INVALID_SOURCE_KIND");
  return String(s);
}
function userAgent(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    /[^\x20-\x7e]/.test(value)
  )
    throw new SafeError("INVALID_SUBSCRIPTION_USER_AGENT");
  return value;
}
function label(value: unknown): string {
  const s = text(value);
  if (!s || s.length > 80 || s.includes("://") || /[\x00-\x1f]/.test(s))
    throw new SafeError("INVALID_SOURCE_LABEL");
  return s;
}
function formatHint(value: unknown): string {
  const s = value ?? "AUTO";
  if (!["AUTO", "URI", "BASE64", "CLASH", "SINGBOX"].includes(String(s)))
    throw new SafeError("INVALID_FORMAT");
  return String(s);
}
const sourceInput = (type: string, data: string): [Buffer | null, Buffer | null] => {
  if (!data.trim()) throw new SafeError("EMPTY_INPUT");
  if (new TextEncoder().encode(data).length > 10485760)
    throw new SafeError("INPUT_TOO_LARGE", 413);
  if (type === "SUBSCRIPTION_URL") {
    if (Buffer.byteLength(data.trim()) > 8192) throw new SafeError("SUBSCRIPTION_URL_TOO_LONG");
    return [Buffer.from(subscriptionURL(data), "utf8"), null];
  }
  return [null, Buffer.from(data, "utf8")];
};

async function liveSource(rows: Rows, id: string): Promise<Row> {
  const [source] = await rows(
    `SELECT ${sourceColumns} FROM sources WHERE id=$1 AND deleted_at IS NULL`,
    [id],
  );
  if (!source) throw new SafeError("SOURCE_NOT_FOUND", 404);
  return source;
}

export async function handleSources(
  request: Request,
  { rows, freshnessHours, defaultTemplate }: SourcesContext,
): Promise<Response | undefined> {
  const url = new URL(request.url),
    path = url.pathname,
    method = request.method;
  if (path === "/api/sources" && method === "GET" && url.searchParams.get("view") === "dashboard")
    return json(await rows(
      `WITH stats AS (
        SELECT s.id,count(*)::int AS node_count,
          count(*) FILTER (WHERE r.availability='current')::int AS up_count,
          count(*) FILTER (WHERE r.availability='stale')::int AS stale_up_count
        FROM sources s CROSS JOIN LATERAL nodema_source_node_rows(s,$1) r
        WHERE s.deleted_at IS NULL GROUP BY s.id
      )
      SELECT s.id,s.name,s.type,s.enabled,s.sync_requested_at,s.last_sync_status,s.last_error_code,
        s.kind,s.detected_kind,s.parent_source_id,s.origin_label,s.user_agent,s.last_success_at,
        substring(convert_from(s.url_data,'UTF8') from '^[A-Za-z]+://([^/:?#]+)') AS url_host,
        nodema_source_effective_kind(s) AS effective_kind,nodema_source_next_attempt(s) AS next_attempt,
        coalesce(stats.node_count,0) AS node_count,coalesce(stats.up_count,0) AS up_count,
        coalesce(stats.stale_up_count,0) AS stale_up_count
      FROM sources s LEFT JOIN stats ON stats.id=s.id
      WHERE s.deleted_at IS NULL ORDER BY s.created_at,s.id`,
      [freshnessHours],
    ));
  if (path === "/api/sources" && method === "GET")
    return json(
      await rows(
        `SELECT ${sourceColumns},nodema_source_effective_kind(sources) AS effective_kind,counts.*,nodema_source_next_attempt(sources) AS next_attempt
         FROM sources CROSS JOIN LATERAL nodema_source_counts(sources,$1) counts
         WHERE deleted_at IS NULL ORDER BY created_at,id`,
        [freshnessHours],
      ),
    );
  if (path === "/api/sources" && method === "POST") {
    const data = await body(request),
      type = text(data.type);
    if (
      ![
        "SUBSCRIPTION_URL",
        "SINGLE_URI",
        "UPLOADED_FILE",
        "RAW_TEXT",
      ].includes(type)
    )
      throw new SafeError("INVALID_SOURCE_TYPE_OR_FORMAT");
    const [url, payload] = sourceInput(type, text(data.payload));
    const values = [crypto.randomUUID(), label(data.name), type, formatHint(data.format_hint),
      url, payload, sourceKind(data.kind), userAgent(data.user_agent)];
    return await withSourceURL(rows, url, async () => {
      const existing = url && (await rows(
        `SELECT ${sourceColumns} FROM sources WHERE type='SUBSCRIPTION_URL' AND deleted_at IS NULL AND url_data=$1
         ORDER BY created_at,id LIMIT 1`, [url],
      ))[0];
      if (existing) return json({ ...existing, duplicate: true, pipeline: { dispatched: false, reason: "NO_NEW_SOURCES" } });
      const [saved] = await rows(
        `INSERT INTO sources(id,name,type,format_hint,url_data,payload_data,kind,user_agent,sync_requested_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,NOW()) RETURNING ${sourceColumns}`,
        values,
      );
      return json({ ...saved, pipeline: MANUAL_PIPELINE }, 201);
    });
  }
  if (path === "/api/sources/bulk" && method === "POST") {
    const result = await importLinks(rows, await body(request));
    return json({
      ...result,
      pipeline: result.created
        ? MANUAL_PIPELINE
        : { dispatched: false, reason: "NO_NEW_SOURCES" },
    });
  }
  const sourceLineageMatch = /^\/api\/sources\/([^/]+)\/lineage$/.exec(path);
  if (sourceLineageMatch && method === "GET")
    return json(await sourceLineage(rows, uuid(sourceLineageMatch[1]),
      freshnessHours, defaultTemplate, url.searchParams));
  const sourceMatch = /^\/api\/sources\/([^/]+)(\/sync)?$/.exec(path);
  if (sourceMatch) {
    if (sourceMatch[2] && method !== "POST")
      throw new SafeError("NOT_FOUND", 404);
    const id = uuid(sourceMatch[1]),
      existing = await liveSource(rows, id);
    if (sourceMatch[2] && method === "POST") {
      if (!existing.enabled) throw new SafeError("SOURCE_DISABLED");
      await rows(
        "UPDATE sources SET sync_requested_at=NOW(),updated_at=NOW(),revision=revision+1 WHERE id=$1 AND enabled AND deleted_at IS NULL",
        [id],
      );
      return json({ status: "REQUESTED", ...MANUAL_PIPELINE }, 202);
    }
    if (method === "GET")
      return json({
        ...existing,
        ...(
          await rows(
            "SELECT count(*)::int AS linked_nodes,count(*) FILTER(WHERE ns.is_present)::int AS present_nodes,count(*) FILTER(WHERE ns.is_present AND n.enabled)::int AS enabled_nodes FROM node_sources ns JOIN nodes n ON n.id=ns.node_id WHERE ns.source_id=$1",
            [id],
          )
        )[0],
      });
    if (method === "DELETE") {
      await rows(
        "UPDATE sources SET deleted_at=NOW(),updated_at=NOW(),enabled=false,revision=revision+1 WHERE id=$1",
        [id],
      );
      return json({ status: "DELETED" });
    }
    if (method === "PATCH") {
      const data = await body(request);
      const input = "payload" in data ? sourceInput(String(existing.type), text(data.payload)) : null;
      return await withSourceURL(rows, input?.[0] ?? null, async () => {
        if (input?.[0] && (await rows(
          "SELECT 1 FROM sources WHERE type='SUBSCRIPTION_URL' AND deleted_at IS NULL AND url_data=$1 AND id<>$2 LIMIT 1",
          [input[0], id],
        )).length) {
          // An unchanged URL can coexist with legacy duplicates.
          const [same] = await rows("SELECT 1 FROM sources WHERE id=$1 AND url_data=$2", [id, input[0]]);
          if (!same) throw new SafeError("SOURCE_URL_ALREADY_EXISTS", 409);
        }
        const sets = ["revision=revision+1", "updated_at=NOW()"],
          values: unknown[] = [id];
        const set = (key: string, value: unknown) => {
          values.push(value);
          sets.push(`${key}=$${values.length}`);
        };
        if ("name" in data) set("name", label(data.name));
        if ("enabled" in data) {
          if (typeof data.enabled !== "boolean")
            throw new SafeError("INVALID_REQUEST", 422);
          set("enabled", data.enabled);
        }
        if ("sync_interval_seconds" in data) {
          if (
            !Number.isInteger(data.sync_interval_seconds) ||
            Number(data.sync_interval_seconds) <= 0
          )
            throw new SafeError("INVALID_SYNC_INTERVAL");
          set("sync_interval_seconds", data.sync_interval_seconds);
        }
        if ("format_hint" in data)
          set("format_hint", formatHint(data.format_hint));
        if ("kind" in data) set("kind", sourceKind(data.kind));
        if ("user_agent" in data) set("user_agent", userAgent(data.user_agent));
        if ("provider_id" in data) {
          if (data.provider_id === null) set("provider_id", null);
          else if (typeof data.provider_name === "string") {
            // Move this link to a new airport group in one step.
            const created = await rows(
              "INSERT INTO providers(id,name) VALUES($1,$2) RETURNING id",
              [crypto.randomUUID(), providerName(data.provider_name)],
            );
            set("provider_id", created[0].id);
          } else {
            const target = uuid(String(data.provider_id));
            if (!(await rows("SELECT id FROM providers WHERE id=$1", [target])).length)
              throw new SafeError("PROVIDER_NOT_FOUND", 404);
            set("provider_id", target);
          }
        }
        if (input) {
          set("url_data", input[0]);
          set("payload_data", input[1]);
          sets.push("content_hash=NULL");
        }
        if ("payload" in data || "format_hint" in data)
          sets.push(
            "applied_hash=NULL",
            "parser_version=NULL",
            "last_sync_status='NEVER'",
            "last_error_code=NULL",
            "last_parse_summary='{}'::jsonb",
          );
        const needsSync =
          "payload" in data || "format_hint" in data || (data.enabled === true && !existing.enabled);
        if (needsSync) sets.push("sync_requested_at=NOW()");
        const saved = (
          await rows(
            `UPDATE sources SET ${sets.join(",")} WHERE id=$1 AND deleted_at IS NULL RETURNING ${sourceColumns}`,
            values,
          )
        )[0];
        if (!saved) throw new SafeError("SOURCE_NOT_FOUND", 404);
        return json({
          ...saved,
          ...(needsSync && saved.enabled ? { pipeline: MANUAL_PIPELINE } : {}),
        });
      });
    }
  }
  return undefined;
}
