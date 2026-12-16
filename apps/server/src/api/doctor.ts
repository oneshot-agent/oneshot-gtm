import { runDoctor } from "@oneshot-gtm/doctor";
import type { DoctorCheck } from "@oneshot-gtm/shared-types";
import { jsonResponse } from "../server.ts";

const DOCTOR_CACHE_TTL_MS = 30_000;
let cachedChecks: { at: number; checks: DoctorCheck[] } | null = null;
let inFlight: Promise<DoctorCheck[]> | null = null;

/** Drop the cached doctor snapshot after setup, domain, or member mutations. */
export function invalidateDoctorCache(): void {
  cachedChecks = null;
}

async function computeDoctor(refreshBalance: boolean): Promise<DoctorCheck[]> {
  const results = await runDoctor({ refreshBalance });
  return results.map((r) => {
    const out: DoctorCheck = {
      name: r.name,
      group: r.group,
      severity: r.severity,
      message: r.message,
    };
    if (r.hint) out.hint = r.hint;
    if (r.balanceUsd !== undefined) out.balanceUsd = r.balanceUsd;
    if (r.balanceCheckedAt !== undefined) out.balanceCheckedAt = r.balanceCheckedAt;
    return out;
  });
}

export async function doctor(req: Request): Promise<Response> {
  // `?refresh=1`: re-read the wallet balance instead of the day-old cached
  // value. The masthead pill's refresh button, for right after a top-up.
  const refreshBalance = new URL(req.url).searchParams.get("refresh") === "1";
  const now = Date.now();
  if (!refreshBalance && cachedChecks && now - cachedChecks.at < DOCTOR_CACHE_TTL_MS) {
    return jsonResponse({ checks: cachedChecks.checks }, 200, req);
  }
  if (!refreshBalance && inFlight) {
    const checks = await inFlight;
    return jsonResponse({ checks }, 200, req);
  }
  const run = computeDoctor(refreshBalance).then((checks) => {
    cachedChecks = { at: Date.now(), checks };
    return checks;
  });
  if (!refreshBalance) {
    inFlight = run.finally(() => {
      if (inFlight === run) inFlight = null;
    });
  }
  const checks = await run;
  return jsonResponse({ checks }, 200, req);
}
