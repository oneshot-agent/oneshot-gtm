import type { CadenceStopReason, CadenceView } from "@oneshot-gtm/shared-types";
import { isAway, isHeldElsewhere } from "./cadenceState.ts";

export type CadenceStopTarget = Pick<CadenceView, "prospectId" | "prospectName" | "playName">;
export type CadenceStopInput = { reason: CadenceStopReason; note?: string };
export type CadenceStopFailure = { target: CadenceStopTarget; message: string };

/** A prospect can be enrolled in several plays; each is a separate stop. */
export const cadenceKey = (c: Pick<CadenceView, "prospectId" | "playName">): string =>
  `${c.prospectId}|${c.playName}`;

/** An active row that can take a batch action: not mid-send, not waiting on an invite's acceptance. */
const selectableRow = (c: CadenceView): boolean =>
  c.status === "active" && !c.isSending && c.linkedinWaitingSince == null;

export function cadenceSelection(
  rows: readonly CadenceView[],
  selected: ReadonlySet<string>,
  nowMs: number = Date.now(),
) {
  // A row waiting on its invite's acceptance has nothing to send: it stays
  // listed with its label, out of "select all" and "select next N".
  const selectable = rows.filter(selectableRow);
  const chosen = rows.filter(
    (c) => c.status === "active" && c.linkedinWaitingSince == null && selected.has(cadenceKey(c)),
  );
  const stoppable = chosen.filter((c) => !c.isSending);
  const previewable = stoppable.filter(
    (c) => c.nextStepChannel !== "direct_mail" && c.nextStepLabel != null,
  );
  // A call step previews its brief but is never sent: the founder logs it
  // from /calls, so a batch Send leaves it out (the server refuses it too).
  const ready = previewable.filter(
    (c) =>
      c.nextStepChannel !== "call" &&
      c.nextStepDraft != null &&
      c.nextStepDraft.flags.length === 0 &&
      !isHeldElsewhere(c, nowMs) &&
      c.senderHold == null,
  );
  // An out-of-office holds the step: a batch skips it (the server does too),
  // and the selection bar says how many it skipped. So does a draft written
  // under an older setup: it is previewed again before it goes.
  const away = ready.filter((c) => isAway(c, nowMs));
  const stale = ready.filter((c) => !isAway(c, nowMs) && c.nextStepDraft?.stale === true);
  const sendable = ready.filter((c) => !isAway(c, nowMs) && c.nextStepDraft?.stale !== true);
  // Their mailbox is paused or at today's cap: they stay due, out of the send.
  const mailboxHeld = previewable.filter((c) => c.senderHold != null);
  return { selectable, chosen, stoppable, previewable, sendable, away, stale, mailboxHeld };
}

/** Reuse the single-stop endpoint's validation, retaining individual failures for retry. */
export async function stopCadences(
  targets: readonly CadenceStopTarget[],
  input: CadenceStopInput,
  stopOne: (id: number, play: string, input: CadenceStopInput) => Promise<{ stopped: number }>,
) {
  const stopped: CadenceStopTarget[] = [];
  const failed: CadenceStopFailure[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const key = cadenceKey(target);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const result = await stopOne(target.prospectId, target.playName, input);
      if (result.stopped !== 1) throw new Error("Cadence was not stopped. Refresh and retry.");
      stopped.push(target);
    } catch (error) {
      failed.push({
        target,
        message: error instanceof Error ? error.message : "Could not stop cadence.",
      });
    }
  }
  return { stopped, failed };
}
