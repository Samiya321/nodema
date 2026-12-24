// Check runs: list, progress and retry.
import { json, type Row, type Rows, uuid } from "./http.js";
import { SafeError } from "./security.js";

export type ScansContext = {
  rows: Rows;
  dispatch: (workflow: string, inputs: Record<string, string>) => Promise<Row>;
};

const runColumns =
  "id,scan_date::text AS scan_date,kind,scope,status,node_count,shard_count,started_at,finished_at,error_summary,archived_at,archive_summary";

export async function handleScans(
  request: Request,
  { rows, dispatch }: ScansContext,
): Promise<Response | undefined> {
  const url = new URL(request.url),
    path = url.pathname,
    method = request.method;
  if (path === "/api/scans") {
    if (method === "GET")
      return json(
        await rows(
          `SELECT ${runColumns} FROM scan_runs ORDER BY scan_date DESC,started_at DESC LIMIT 100`,
        ),
      );

  }
  const scanMatch = /^\/api\/scans\/([^/]+)(\/retry)?$/.exec(path);
  if (scanMatch) {
    if (scanMatch[2] && method !== "POST")
      throw new SafeError("NOT_FOUND", 404);
    const id = uuid(scanMatch[1]),
      run = (
        await rows(
          `SELECT ${runColumns} FROM scan_runs WHERE id=$1`,
          [id],
        )
      )[0];
    if (!run) throw new SafeError("SCAN_NOT_FOUND", 404);
    if (scanMatch[2] && run.archived_at)
      throw new SafeError("SCAN_ARCHIVED", 410);
    if (scanMatch[2] && method === "POST")
      return json(
        run.status === "COMPLETED"
          ? { dispatched: false, reason: "ALREADY_COMPLETED" }
          : await dispatch("daily-check.yml", {
              run_id: id,
              scope: String(run.scope ?? "ALL"),
            }),
      );
    if (method === "GET") {
      const items = await rows(
        "SELECT status,count(*)::int AS count FROM scan_items WHERE scan_run_id=$1 GROUP BY status",
        [id],
      );
      return json({
        ...run,
        shards: await rows(
          "SELECT shard_no,status,planned_count,completed_count,failed_count,last_heartbeat_at,started_at,finished_at,error_summary FROM scan_shards WHERE scan_run_id=$1 ORDER BY shard_no",
          [id],
        ),
        items: run.archived_at
          ? ((run.archive_summary as Row)?.items ?? {})
          : Object.fromEntries(items.map((r) => [String(r.status), r.count])),
      });
    }
  }
  return undefined;
}
