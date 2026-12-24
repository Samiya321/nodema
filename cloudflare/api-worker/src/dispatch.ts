// Starts GitHub Actions workflows.
import { SafeError } from "./security.js";

export async function dispatch(
  env: Env,
  workflow: string,
  inputs: Record<string, string>,
  fetcher: typeof fetch = fetch,
) {
  if (!env.GITHUB_REPOSITORY || !env.GITHUB_DISPATCH_TOKEN)
    throw new SafeError("DISPATCH_NOT_CONFIGURED");
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY))
    throw new SafeError("INVALID_DISPATCH_CONFIGURATION");
  let response: Response;
  try {
    response = await fetcher(
    `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/${workflow}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "nodema",
      },
      body: JSON.stringify({ ref: env.GITHUB_WORKFLOW_REF, inputs }),
      signal: AbortSignal.timeout(10000),
    },
  );
  } catch {
    // Never surface network driver details; the persisted request can be retried.
    throw new SafeError("DISPATCH_FAILED", 502);
  }
  await response.body?.cancel();
  if (response.status !== 204) throw new SafeError("DISPATCH_FAILED", 502);
  return { status: "QUEUED", dispatched: true };
}

export async function queueExportBuild(env: Env) {
  try {
    return await dispatch(env, "export-build.yml", {});
  } catch (error) {
    return {
      status: "PENDING",
      dispatched: false,
      reason: error instanceof SafeError ? error.code : "DISPATCH_FAILED",
    };
  }
}
