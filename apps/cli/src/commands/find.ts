import {
  drainQueue,
  importCsv,
  nextSleepMs,
  runDueTriggers,
  type FinderResult,
  type TriggerRunOutcome,
} from "@oneshot-gtm/find";
import { readFile } from "node:fs/promises";
import {
  currentWorkspaceName,
  describeGuardCounts,
  linkedInOutreachAccount,
  linkedInSdk,
  paidCacheStats,
} from "@oneshot-gtm/core";
import {
  bail,
  bailEmpty,
  c,
  CommandExit,
  emitJson,
  fail,
  header,
  human,
  note,
  ok,
  setJsonMode,
  warn,
} from "../output.ts";

export async function commandFindImport(opts: {
  csv: string;
  play: string;
  map?: string[];
  dryRun: boolean;
  failOnEmpty?: boolean;
  json?: boolean;
}): Promise<void> {
  setJsonMode(opts.json ?? false);
  header(`find import ${opts.dryRun ? c.dim("(dry-run)") : ""}`);
  const text = await readFile(opts.csv, "utf8");
  const result = await importCsv({
    text,
    playName: opts.play,
    dryRun: opts.dryRun,
    ...(opts.map ? { mapValues: opts.map } : {}),
  });

  if (opts.json) {
    emitJson({ imported: result.imported, skipped: result.skipped, errors: result.errors });
  } else {
    const mapping = Object.entries(result.mapping)
      .map(([field, column]) => `${column} → ${field}`)
      .join(", ");
    note(`mapping: ${mapping}`);
    note(`rows: ${result.rowCount}`);
    for (const error of result.errors) warn(`row ${error.row}: ${error.message}`);
    ok(
      `${opts.dryRun ? "would import" : "imported"} ${result.imported}; skipped ${result.skipped}`,
    );
  }

  if (opts.failOnEmpty && result.imported === 0) {
    bailEmpty(`find import ${opts.csv}: 0 rows imported`);
  }
}

const pct = (s: number | null) => (s === null ? "-" : `${Math.round(s * 100)}%`);

/**
 * Per call type, over the last `days` and across every workspace: lookups the
 * paid cache answered, the dollars that saved, and what was bought instead.
 */
export async function commandFindCacheStats(opts: { days: number; json?: boolean }): Promise<void> {
  setJsonMode(opts.json ?? false);
  const days = Number.isFinite(opts.days) && opts.days > 0 ? Math.floor(opts.days) : 7;
  const stats = paidCacheStats(days);
  if (opts.json) {
    await emitJson({ command: "find cache-stats", days, callTypes: stats });
    return;
  }
  header(`paid lookup cache, last ${days} days, all workspaces`);
  if (stats.length === 0) {
    note("No paid lookups in this window.");
    return;
  }
  human(
    `${"call type".padEnd(22)} ${"hits".padStart(6)} ${"saved".padStart(9)} ${"bought".padStart(7)} ${"spent".padStart(9)} ${"from cache".padStart(10)}\n`,
  );
  for (const s of stats) {
    human(
      `${s.callType.padEnd(22)} ${String(s.hits).padStart(6)} ${`$${s.savedUsd.toFixed(2)}`.padStart(9)} ${String(s.purchases).padStart(7)} ${`$${s.spentUsd.toFixed(2)}`.padStart(9)} ${pct(s.servedShare).padStart(10)}\n`,
    );
  }
}

export async function commandFindDrain(opts: {
  play: string;
  limit?: number;
  dryRun: boolean;
  failOnEmpty?: boolean;
  json?: boolean;
}): Promise<void> {
  setJsonMode(opts.json ?? false);
  header(`find drain ${opts.play} ${opts.dryRun ? c.dim("(dry-run)") : ""}`);
  let result;
  try {
    // The CLI can only call OneShot as its own workspace; a LinkedIn account
    // connected under another workspace is reached from that workspace's
    // dashboard instead.
    const account = linkedInOutreachAccount();
    result = await drainQueue({
      playName: opts.play,
      limit: opts.limit ?? 10,
      dryRun: opts.dryRun,
      linkedIn:
        account && account.workspace === currentWorkspaceName()
          ? { accountId: account.accountId, workspace: account.workspace, call: linkedInSdk }
          : null,
    });
  } catch (err: unknown) {
    if (opts.json) {
      await emitJson({ error: err instanceof Error ? err.message : String(err) });
    }
    throw err;
  }
  // Emit JSON before any non-zero exit so it explains the failure.
  if (opts.json) {
    await emitJson({
      command: "find drain",
      play: opts.play,
      dryRun: opts.dryRun,
      drained: result.drained,
      sent: result.sent,
      deferred: result.deferred,
      ...(result.deferredReasons ? { deferredReasons: result.deferredReasons } : {}),
      errors: result.errors.map((e) => ({ id: e.id, message: e.message })),
      ...(result.skipped ? { skipped: result.skipped } : {}),
      ...(result.held ? { held: result.held } : {}),
      ...(result.haltedReason ? { haltedReason: result.haltedReason } : {}),
    });
  }

  if (result.deferred) note(`${result.deferred} row(s) deferred; still approved.`);
  for (const [reason, n] of Object.entries(result.deferredReasons ?? {})) note(`  ${n}: ${reason}`);

  // The daily ceiling blocks batch sends until local midnight or a higher limit.
  // Paid work remains queued, but recovery may have settled accepted sends.
  if (result.haltedReason) {
    warn(`find drain ${opts.play}: ${result.haltedReason}`);
    if (!result.drained && !result.errors.length) {
      if (opts.failOnEmpty) bail(`find drain ${opts.play}: ${result.haltedReason}`);
      return;
    }
  }

  // Check errors before emptiness: an invalid play with no rows must exit 1, not 2.
  if (result.errors.length > 0) {
    for (const e of result.errors) fail(`#${e.id}: ${e.message}`);
    if (opts.failOnEmpty) bail(`find drain ${opts.play}: ${result.errors.length} row(s) errored`);
    // Errors exit 0 unless --fail-on-empty is set.
  }

  if (result.drained === 0) {
    if (!result.deferred)
      note(`No approved rows for ${c.cyan(opts.play)}. Approve some in the dashboard at /queue.`);
    if (opts.failOnEmpty) bailEmpty(`find drain ${opts.play}: 0 rows drained`);
    return;
  }
  ok(`drained ${result.drained} row(s); ${result.sent} ${opts.dryRun ? "would be sent" : "sent"}.`);
  if (result.skipped)
    note(`skipped by the LinkedIn invite guard: ${describeGuardCounts(result.skipped)}`);
  const recovered = result.held?.["cadence-review"] ?? 0;
  if (recovered > 0)
    note(
      `${recovered} recovered send(s): follow-ups held for review. Check sent rows in /queue for an unverified introduction or a live sequence in another workspace.`,
    );
  const mismatch = result.held?.["email-mismatch"] ?? 0;
  if (mismatch > 0)
    note(
      `held for an email that matches none of their current companies: ${mismatch} row(s) back to pending. Fix the address or company, or send anyway, on /queue.`,
    );
  const title = result.held?.["title-company-conflict"] ?? 0;
  if (title > 0)
    note(
      `held for a title that names another employer: ${title} row(s) back to pending. Confirm they work there, or reject the row, on /queue.`,
    );
  const unread = result.held?.["company-unread"] ?? 0;
  if (unread > 0)
    note(
      `not written, their company could not be read: ${unread} row(s) back to pending. Check the company's web domain on /queue.`,
    );
  const weak = result.held?.["weak-offer"] ?? 0;
  if (weak > 0)
    note(
      `held for a weak offer: ${weak} row(s) back to pending. Rewrite, pick another or approve the offer on /queue.`,
    );
  const none = result.held?.["no-offer"] ?? 0;
  if (none > 0)
    note(
      `held with no offer: ${none} row(s) back to pending. Write one or regenerate the draft on /queue.`,
    );
  const elsewhere = result.held?.["live-elsewhere"] ?? 0;
  if (elsewhere > 0)
    note(
      `held for a live sequence in another workspace: ${elsewhere} row(s) back to pending. Send them once that sequence has ended (workspace overlaps lists them).`,
    );
  const skippedCountry = result.held?.["skipped-country"] ?? 0;
  if (skippedCountry > 0)
    note(
      `held for a skipped country: ${skippedCountry} row(s) back to pending. Update countries.skip on /setup or reject them on /queue.`,
    );
  const flagged = result.held?.["flagged"] ?? 0;
  if (flagged > 0)
    note(
      `held on a send-time flag a redraft would not clear: ${flagged} row(s) back to pending with their flags. Review them on /queue.`,
    );
  if (opts.failOnEmpty && result.haltedReason) throw new CommandExit(1);
}

export async function commandFindWatch(opts: {
  once: boolean;
  quiet: boolean;
  failOnEmpty?: boolean;
  json?: boolean;
  ignoreApprovalRate?: boolean;
}): Promise<void> {
  setJsonMode(opts.json ?? false);
  header(`find watch ${opts.once ? c.dim("(--once)") : c.dim("(daemon)")}`);
  let cancelled = false;
  let wake: (() => void) | null = null;
  const shutdown = (): void => {
    cancelled = true;
    human(`\n${c.dim("watch: shutting down...")}\n`);
    if (wake) wake();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // State of the most recent tick. Only --once reads it; the daemon reports
  // each error and keeps polling (one flaky finder must not stop the others).
  let errored = 0;
  let queued = 0;
  let firedNames: string[] = [];
  // Outcomes of the last tick, kept for the --json document (--once only).
  let lastTick: TriggerRunOutcome[] = [];
  try {
    for (;;) {
      const outcomes = await runDueTriggers({ ignoreApprovalRate: opts.ignoreApprovalRate });
      lastTick = outcomes;
      errored = 0;
      queued = 0;
      firedNames = [];
      for (const o of outcomes) {
        if (!o.fired) {
          if (!opts.quiet)
            note(
              `${o.name}: skipped${o.skippedReason ? ` (${o.skippedReason})` : ` (next due in ${humanMs(o.nextDueInMs)})`}`,
            );
          continue;
        }
        firedNames.push(o.name);
        if (o.error !== undefined) {
          errored++;
          fail(`${o.name}: error — ${o.error}`);
        } else if (o.result) {
          // Count enqueued rows; duplicate and off-ICP candidates leave the queue unchanged.
          queued += o.result.enqueued;
          printSummaryLine(o.name, o.result);
        }
      }

      if (opts.once || cancelled) break;
      const sleepMs = nextSleepMs(outcomes);
      if (!opts.quiet) note(`watch: sleeping ${humanMs(sleepMs)}`);
      await sleepCancellable(sleepMs, (cancel) => {
        wake = cancel;
      });
      wake = null;
      if (cancelled) break;
    }
  } finally {
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
  }

  // Emit JSON before the failure exit so stdout includes the outcome.
  if (opts.json) {
    await emitJson({
      command: "find watch",
      ok: errored === 0,
      errored,
      triggers: lastTick.map((o) =>
        Object.assign(
          {
            name: o.name,
            fired: o.fired,
            nextDueInMs: o.nextDueInMs,
          },
          o.skippedReason ? { skippedReason: o.skippedReason } : {},
          o.duration_ms != null ? { durationMs: o.duration_ms } : {},
          o.error !== undefined ? { error: o.error } : {},
          o.result ? { result: jsonFinderResult(o.result) } : {},
        ),
      ),
    });
  }

  // --once exposes failures to cron/launchd. Daemons keep polling after bad ticks.
  if (opts.once && errored > 0) {
    bail(`${errored} due trigger(s) errored`, 1);
  }

  // A clean, empty poll exits 2 when requested; errors above take precedence.
  if (opts.once && opts.failOnEmpty && queued === 0) {
    bailEmpty(
      `find watch --once: 0 candidates queued (${
        firedNames.length > 0 ? `triggers: ${firedNames.join(", ")}` : "no triggers due"
      })`,
    );
  }
}

/** FinderResult in the flag's camelCase contract, optionals normalized to 0. */
function jsonFinderResult(r: FinderResult): Record<string, unknown> {
  return {
    source: r.source,
    candidates: r.candidates,
    enqueued: r.enqueued,
    droppedIcp: r.droppedIcp,
    droppedRole: r.droppedRole ?? 0,
    droppedDuplicate: r.droppedDuplicate,
    droppedEnrichment: r.droppedEnrichment,
    droppedLowSignal: r.droppedLowSignal ?? 0,
    costUsd: r.costUsd,
    perCohort: r.perCohort,
    ...(r.halted ? { halted: r.halted } : {}),
  };
}

function printSummaryLine(name: string, r: FinderResult): void {
  ok(
    `${name}: candidates=${r.candidates} kept=${r.enqueued} icp-dropped=${r.droppedIcp} role-dropped=${r.droppedRole ?? 0} dup=${r.droppedDuplicate} enrich-failed=${r.droppedEnrichment} cost=$${r.costUsd.toFixed(2)}${r.halted ? ` (halted: ${r.halted})` : ""}`,
  );
}

/**
 * Resolves after `ms` OR when the registered cancel function is called.
 * Lets SIGINT/SIGTERM short-circuit a long sleep so `find watch` exits
 * promptly instead of blocking until the next poll window.
 */
function sleepCancellable(ms: number, register: (cancel: () => void) => void): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    register(() => {
      clearTimeout(t);
      resolve();
    });
  });
}

function humanMs(ms: number): string {
  if (ms < 60_000) return `${Math.ceil(ms / 1000)}s`;
  if (ms < 3600_000) return `${Math.ceil(ms / 60_000)}m`;
  return `${(ms / 3600_000).toFixed(1)}h`;
}
