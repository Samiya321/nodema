import { Client } from "pg";
import { SafeError, equal } from "./security.js";
import { issueSession, sessionCookie, sessionSeconds } from "./dashboard-session.js";
import { handleExports } from "./export-api.js";
import { usageSummary } from "./usage.js";
import { latestBackup, maintenance, recoveryState } from "./maintenance.js";
import { handleManagement } from "./management.js";
import { catalogOverview, catalogPage } from "./catalog.js";
import { dispatch, queueExportBuild } from "./dispatch.js";
import { gradingPolicy, probeStatus, saveGradingPolicy } from "./grading.js";
import { body, json, number, type Row, securityHeaders } from "./http.js";
import { handleNaming } from "./naming-api.js";
import { handleNodes } from "./nodes-api.js";
import { handleScans } from "./scans-api.js";
import { runScheduled } from "./schedule.js";
import { handleSources } from "./sources-api.js";

const SCHEMA_REVISION = "0031_lean_catalog";
const MIN_PASSWORD_LENGTH = 7;
const MIN_KEY_LENGTH = 24;

async function passwordMatches(request: Request, env: Env, provided: string): Promise<boolean> {
  // Scanners sending no password or Basic credentials must not lock the owner out.
  if (!provided) return false;
  const correct = await equal(provided, env.ADMIN_PASSWORD);
  const address = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!(await env.LOGIN_GUARD.getByName("admin").attempt(address, correct)))
    throw new SafeError("LOGIN_LOCKED", 429);
  return correct;
}

export async function handle(
  request: Request,
  env: Env,
  connect?: () => Promise<Client>,
  reportError?: (code: string) => void,
): Promise<Response> {
  let catalogChanged = false;
  let wakeExports: (() => Promise<unknown>) | undefined;
  let db: Client | undefined;
  try {
    const url = new URL(request.url),
      path = url.pathname,
      method = request.method;
    const isNodeList = path === "/api/nodes" && method === "GET";
    if (path === "/api/health" && method === "GET")
      return json({ status: "ok" });
    const subscription = /^\/subscriptions\/([^/]+)$/.exec(path);
    if (!subscription) {
      const authorization = request.headers.get("Authorization");
      const provided = /^Bearer (.+)$/i.exec(authorization ?? "")?.[1] ?? "";
      const secrets = { key: env.SESSION_KEY, password: env.ADMIN_PASSWORD };
      const sameOrigin = () => {
        if (request.headers.get("Origin") !== url.origin)
          throw new SafeError("SESSION_ORIGIN_REQUIRED", 403);
      };
      if (path === "/api/session" && method === "DELETE") {
        sameOrigin();
        const response = json({ authenticated: false });
        response.headers.set("Set-Cookie", sessionCookie("", true));
        return response;
      }
      if (
        (secrets.password?.length ?? 0) < MIN_PASSWORD_LENGTH ||
        (secrets.key?.length ?? 0) < MIN_KEY_LENGTH
      )
        throw new SafeError("ADMIN_TOKEN_REQUIRED", 503);
      if (path === "/api/session") {
        if (method === "POST") {
          sameOrigin();
          if (!(await passwordMatches(request, env, provided)))
            throw new SafeError("INVALID_ADMIN_TOKEN", 401);
          const session = issueSession(secrets, url.origin);
          const response = json({ authenticated: true, expires_in: session.expiresIn });
          response.headers.set("Set-Cookie", session.cookie);
          return response;
        }
        if (method === "GET") {
          const expiresIn = sessionSeconds(request, secrets, url.origin);
          if (!expiresIn) throw new SafeError("AUTHENTICATION_REQUIRED", 401);
          return json({ authenticated: true, expires_in: expiresIn });
        }
        return json({ error_code: "METHOD_NOT_ALLOWED" }, 405);
      }
      const monitor = path === "/api/ops/heartbeat" && method === "GET" &&
        (env.MONITOR_TOKEN?.length ?? 0) >= MIN_KEY_LENGTH && await equal(provided, env.MONITOR_TOKEN);
      const browser = authorization === null && sessionSeconds(request, secrets, url.origin);
      if (browser && method !== "GET" && method !== "HEAD") sameOrigin();
      if (!browser && !monitor && !(authorization && await passwordMatches(request, env, provided)))
        throw new SafeError("AUTHENTICATION_REQUIRED", 401);
    }
    if (path === "/api/overview/recovery" && method === "GET")
      return json(await recoveryState(env));
    if (connect) db = await connect();
    else {
      db = new Client({
        connectionString: env.HYPERDRIVE.connectionString,
        connectionTimeoutMillis: 10000,
        // The list computes the page and filter totals together. Allow for cold
        // database reads while keeping the deadline below Hyperdrive's 60 s cap.
        query_timeout: isNodeList ? 50000 : 15000,
      });
      try {
        await db.connect();
      } catch {
        throw new SafeError("DATABASE_UNAVAILABLE", 503);
      }
    }
    const freshnessHours = number(env.FRESHNESS_HOURS, 36);
    const rows = async (
      sql: string,
      values: unknown[] = [],
      errorCode = "DATABASE_QUERY_FAILED",
    ): Promise<Row[]> => {
      let result: Row[];
      try {
        result = (await db!.query<Row>(sql, values)).rows;
      } catch (error) {
        if (errorCode === "INVALID_NODE_QUERY") {
          const sqlError = error as { message?: string; code?: string } | null;
          if (sqlError?.message === "INVALID_NODE_SORT")
            throw new SafeError("INVALID_NODE_SORT");
          if (
            sqlError?.message !== "INVALID_NODE_QUERY" &&
            !sqlError?.code?.startsWith("22")
          )
            throw new SafeError("DATABASE_QUERY_FAILED", 503);
        }
        throw new SafeError(
          errorCode,
          errorCode === "DATABASE_QUERY_FAILED" ? 503 : 400,
        );
      }
      if (
        /^(UPDATE|DELETE FROM|INSERT INTO) (nodes|sources|grading_policy|naming_rules)\b/i.test(
          sql.trim(),
        )
      )
        catalogChanged = true;
      for (const row of result)
        for (const key of [
          "entry_asn",
          "exit_asn",
          "last_exit_asn",
          "revision",
          "asn",
          "traffic_upload",
          "traffic_download",
          "traffic_total",
        ]) {
          if (
            typeof row[key] === "string" &&
            Number.isSafeInteger(Number(row[key]))
          )
            row[key] = Number(row[key]);
        }
      return result;
    };
    wakeExports = async () => {
      const pending = (
        await rows(
          // Only links that stopped serving need an immediate rebuild; merely stale
          // files keep serving until the next sync/test pipeline publishes them.
          "SELECT EXISTS(SELECT 1 FROM export_artifacts e WHERE e.revoked_at IS NULL AND (e.expires_at IS NULL OR e.expires_at>NOW()) AND e.invalidated AND e.current_version>0) AS pending",
        )
      )[0];
      if (pending.pending) await queueExportBuild(env);
    };
    if (path === "/api/readiness" && method === "GET") {
      let version: unknown;
      try {
        version = (await rows("SELECT version_num FROM alembic_version"))[0]
          ?.version_num;
      } catch {
        throw new SafeError("DATABASE_OR_SCHEMA_UNAVAILABLE", 503);
      }
      const dispatchReady =
        /^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY) &&
        Boolean(env.GITHUB_DISPATCH_TOKEN) &&
        Boolean(env.GITHUB_WORKFLOW_REF);
      if (version !== SCHEMA_REVISION)
        return json({
          ready: false,
          checks: { schema: false, dispatch: dispatchReady },
        });
      const checks = {
        database: true,
        schema: true,
        storage: "PLAINTEXT",
        dispatch: dispatchReady,
      };
      return json({
        ready: checks.database && checks.schema && checks.dispatch,
        checks,
      });
    }
    const template = async () =>
      String(
        (await rows("SELECT template FROM naming_rules WHERE id=1"))[0]
          ?.template ?? env.NAME_TEMPLATE,
      );
    const page = async (
      filters: Row = {},
      sort = "short_id:asc",
      offset = 0,
      limit = 100,
    ) =>
      catalogPage(
        rows,
        await template(),
        freshnessHours,
        filters,
        sort,
        offset,
        limit,
      );
    const exported = await handleExports(request, {
      rows,
      transact: (sql) => db!.query(sql),
      body,
      queue: () => queueExportBuild(env),
      headers: securityHeaders,
      freshness: freshnessHours,
      defaultTemplate: env.NAME_TEMPLATE,
    });
    if (exported) return exported;
    const managed = await handleManagement(request, path, method, {
      rows,
      body,
      json,
      freshnessHours: freshnessHours,
      dispatch: (workflow, inputs) => dispatch(env, workflow, inputs),
    });
    if (managed) return managed;
    if ((path === "/api/ops/heartbeat" || path === "/api/overview/status") && method === "GET") {
      const state = await maintenance(rows, SCHEMA_REVISION);
      if (!state) throw new SafeError("DATABASE_OR_SCHEMA_UNAVAILABLE", 503);
      return json(state);
    }
    if (path === "/api/usage" && method === "GET") {
      const [summary, backup] = await Promise.all([
        usageSummary(rows, Number(url.searchParams.get("days") ?? 30)),
        latestBackup(env).catch(() => null),
      ]);
      return json({ ...summary, latest_backup: backup });
    }
    if (path === "/api/overview/catalog" && method === "GET")
      return json(await catalogOverview(rows, await template(), freshnessHours));
    if (path === "/api/grading-policy" && method === "GET")
      return json(await gradingPolicy(rows));
    if (path === "/api/grading-policy" && method === "PUT")
      return json(
        await saveGradingPolicy(
          rows,
          (sql) => db!.query(sql),
          await body(request),
        ),
      );
    if (path === "/api/probe-status" && method === "GET")
      return json(await probeStatus(rows, url.searchParams.get("vantage"), freshnessHours));
    const handled =
      (await handleNodes(request, { rows, page, freshnessHours, defaultTemplate: env.NAME_TEMPLATE })) ??
      (await handleSources(request, { rows, freshnessHours, defaultTemplate: env.NAME_TEMPLATE })) ??
      (await handleScans(request, { rows, dispatch: (workflow, inputs) => dispatch(env, workflow, inputs) })) ??
      (await handleNaming(request, { rows, transact: (sql) => db!.query(sql), template, freshnessHours }));
    if (handled) return handled;
    throw new SafeError("NOT_FOUND", 404);
  } catch (error) {
    reportError?.(error instanceof SafeError ? error.code : "OPERATION_FAILED");
    return error instanceof SafeError
      ? Response.json(
          { error_code: error.code },
          {
            status: error.status,
            headers: {
              ...securityHeaders,
              ...(error.code === "EXPORT_PENDING"
                ? { "Retry-After": "60" }
                : {}),
            },
          },
        )
      : json({ error_code: "OPERATION_FAILED" }, 500);
  } finally {
    if (catalogChanged && wakeExports) {
      try {
        await wakeExports();
      } catch {
        /* Requests remain persisted for retry/daily recovery. */
      }
    }
    if (db)
      try {
        await db.end();
      } catch {
        /* never emit credential-bearing driver errors */
      }
  }
}
function loggedRoute(path: string): string | undefined {
  if (path.startsWith("/api/nodes/")) return "/api/nodes/:action";
  const section = /^\/api\/(health|session|readiness|nodes|sources|scans|overview|ops|probe-status|usage|exports|grading-policy|naming-rules|airports|providers|settings)(?:\/|$)/.exec(path);
  return section ? `/api/${section[1]}` : undefined;
}

export default {
  async fetch(request: Request, env: Env) {
    const route = loggedRoute(new URL(request.url).pathname);
    const started = Date.now();
    let code: string | undefined;
    const response = await handle(request, env, undefined, (error) => { code = error; });
    if (route && (response.ok || response.status >= 500)) {
      const emit = response.ok ? console.info : console.error;
      emit({ event: "api_request", route, status: response.status, elapsed_ms: Date.now() - started, code });
    }
    return response;
  },
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduled(controller.cron, controller.scheduledTime, env));
  },
} satisfies ExportedHandler<Env>;
