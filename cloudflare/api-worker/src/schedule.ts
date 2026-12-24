import { dispatch } from "./dispatch.js";
import { SafeError } from "./security.js";

// GitHub's own schedule may be late. The hourly trigger also dispatches the
// independent workflows, without making daily checks wait for them.
const DAILY_CRON = "17 20 * * *"; // 04:17 Asia/Shanghai

async function tick(env: Env, workflow: string, inputs: Record<string, string>, fetcher: typeof fetch) {
  const started = Date.now();
  try {
    const result = await dispatch(env, workflow, inputs, fetcher);
    console.info({ event: "cron_dispatch_queued", workflow, elapsed_ms: Date.now() - started });
    return result;
  } catch (error) {
    const reason = error instanceof SafeError ? error.code : "DISPATCH_FAILED";
    console.error({ event: "cron_dispatch_failed", workflow, code: reason, elapsed_ms: Date.now() - started });
    return { status: "FAILED", dispatched: false, reason };
  }
}

export function probeTick(env: Env, fetcher: typeof fetch = fetch) {
  return tick(env, "entry-probe.yml", {}, fetcher);
}

// trigger=schedule: the workflow follows the dashboard's daily setting (on/off, scope).
export function dailyTick(env: Env, fetcher: typeof fetch = fetch) {
  return tick(env, "daily-check.yml", { trigger: "schedule" }, fetcher);
}

export function cronTick(cron: string, env: Env, fetcher: typeof fetch = fetch) {
  return cron === DAILY_CRON ? dailyTick(env, fetcher) : probeTick(env, fetcher);
}

export async function runScheduled(cron: string, scheduledTime: number, env: Env, fetcher: typeof fetch = fetch) {
  const primary = cronTick(cron, env, fetcher);
  if (cron === DAILY_CRON) return primary;
  const hour = new Date(scheduledTime).getUTCHours();
  await Promise.all([
    primary,
    tick(env, "maintenance-watch.yml", { apply: "true" }, fetcher),
    hour === 18 ? tick(env, "source-sync.yml", {}, fetcher) : undefined,
    hour === 23 ? tick(env, "archive.yml", {}, fetcher) : undefined,
  ]);
}
