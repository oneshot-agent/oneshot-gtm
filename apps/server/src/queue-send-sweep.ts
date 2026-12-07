import { getLedger, logEvent, SENDING_MARKER_REFRESH_MS } from "@oneshot-gtm/core";

/**
 * A live sender in another process (a CLI drain, another server) refreshes its
 * marker every `SENDING_MARKER_REFRESH_MS`, so only markers older than two
 * refreshes are a stopped sender's.
 */
export const QUEUE_SEND_SWEEP_AGE_MS = 2 * SENDING_MARKER_REFRESH_MS;
/** Clear queue-send markers no live sender holds, logging each send a restart stranded. */
export function sweepQueueSends(bootStartedAt: number): boolean {
  try {
    const swept = getLedger().sweepStaleQueueSends({
      now: new Date(),
      // A retry must never age a claim into eligibility after the boot decision.
      markedBeforeMs: bootStartedAt - QUEUE_SEND_SWEEP_AGE_MS,
      maxAgeMs: QUEUE_SEND_SWEEP_AGE_MS,
    });
    for (const s of swept) {
      logEvent(
        s.actuallySent ? "queue.send.cleared_marker" : "queue.send.killed_by_restart",
        {
          queue_id: s.id,
          age_ms: s.ageMs,
          actually_sent: s.actuallySent,
        },
        s.actuallySent ? "info" : "warn",
      );
      if (!s.actuallySent) {
        process.stdout.write(
          `  swept stale queue send: row ${s.id} (${Math.round(s.ageMs / 1000)}s old) — re-click Send to retry\n`,
        );
      }
    }
    return true;
  } catch (err) {
    logEvent(
      "queue.send.sweep_failed",
      { message_120: ((err as Error).message ?? "").slice(0, 120) },
      "error",
    );
    process.stderr.write(`  warn: stale queue-send sweep failed: ${(err as Error).message}\n`);
    return false;
  }
}
