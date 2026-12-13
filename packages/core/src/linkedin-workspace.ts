import { existsSync } from "node:fs";
import { join } from "node:path";
import { ENV_ONLY_SECRET_KEYS, SECRET_KEYS } from "./config.ts";
import { linkedInError } from "./linkedin-error.ts";
import { linkedInSdk, type LinkedInOperation } from "./linkedin-sdk.ts";
import { currentSendClaim, SendClaimLostError } from "./send-fence.ts";
import { currentWorkspaceName } from "./shared-db.ts";
import { resolveWorkspaceHome } from "./workspaces.ts";

export const LINKEDIN_WORKER_TIMEOUT_MS = 45_000;
/** Listing invitations has taken over 45 s on slow provider days and would have succeeded. */
export const LINKEDIN_WORKER_READ_TIMEOUT_MS = 120_000;
const SLOW_READ_KINDS: ReadonlySet<LinkedInOperation["kind"]> = new Set(["invitations"]);

export function linkedInWorkerTimeoutMs(operation: LinkedInOperation): number {
  return SLOW_READ_KINDS.has(operation.kind)
    ? LINKEDIN_WORKER_READ_TIMEOUT_MS
    : LINKEDIN_WORKER_TIMEOUT_MS;
}

/**
 * Run a LinkedIn operation as the workspace that owns the account. OneShot
 * binds an account to the wallet that connected it, so a call for another
 * workspace's account runs in a child process with that workspace's home and
 * credentials. Shared by the server and the CLI: run from source the worker
 * is this package's `linkedin-worker.ts`; in the server's bundle it is the
 * `linkedin-worker.mjs` entry next to the bundle.
 */
export async function callLinkedInAs<T>(
  workspace: string,
  operation: LinkedInOperation,
): Promise<T> {
  if (workspace === currentWorkspaceName()) {
    try {
      return (await linkedInSdk(operation)) as T;
    } catch (e) {
      if (e instanceof SendClaimLostError) throw e;
      const error = linkedInError(e);
      throw Object.assign(new Error(error.message), error);
    }
  }
  // A fenced send carries its claim to the worker, which asks it right at the send.
  const claim = currentSendClaim();
  const home = resolveWorkspaceHome(workspace);
  const source = join(import.meta.dir, "linkedin-worker.ts");
  const worker = existsSync(source) ? source : join(import.meta.dir, "linkedin-worker.mjs");
  const env: Record<string, string | undefined> = {
    ...process.env,
    ONESHOT_GTM_HOME: home,
    ONESHOT_GTM_WORKSPACE: workspace,
  };
  // Never let the requesting workspace's credentials shadow the account owner's .env.
  for (const key of [...SECRET_KEYS, ...ENV_ONLY_SECRET_KEYS]) delete env[key];
  const child = Bun.spawn([process.execPath, "run", worker], {
    cwd: home,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(JSON.stringify(claim ? { ...operation, sendClaim: claim } : operation));
  child.stdin.end();
  const timeout = setTimeout(() => child.kill(), linkedInWorkerTimeoutMs(operation));
  try {
    const [stdout, , code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    let data: {
      result: T;
      error?: string;
      name?: string;
      statusCode?: number;
      requestId?: string;
      code?: string;
      reason?: string;
      upstreamReason?: string;
      jobError?: string;
      partialResult?: Record<string, unknown>;
    };
    try {
      data = JSON.parse(stdout.trim());
    } catch {
      throw new Error("LinkedIn workspace worker stopped before returning a result");
    }
    if (data.name === "SendClaimLostError") throw new SendClaimLostError(data.error ?? "");
    if (code || data.error)
      throw Object.assign(new Error(data.error ?? "LinkedIn worker failed"), {
        name: data.name ?? "Error",
        statusCode: data.statusCode,
        requestId: data.requestId,
        code: data.code,
        // Why the job failed, and what LinkedIn's provider said.
        ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
        ...(typeof data.upstreamReason === "string" ? { upstreamReason: data.upstreamReason } : {}),
        // An async job's failure text names not_connected / rate_limited when
        // no code does; linkedInMessageDeferral reads it, so it crosses the worker.
        ...(typeof data.jobError === "string" ? { jobError: data.jobError } : {}),
        // A refused invite names its invitation here (sendLinkedInInvite reads it).
        ...(data.partialResult && typeof data.partialResult === "object"
          ? { partialResult: data.partialResult }
          : {}),
      });
    return data.result;
  } finally {
    clearTimeout(timeout);
  }
}
