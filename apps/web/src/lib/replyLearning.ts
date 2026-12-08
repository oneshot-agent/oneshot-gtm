import { REPLY_VARIANTS } from "@oneshot-gtm/shared-types";
import type { ReplyDraftSet, ReplyVariant, ReplyLearningStatus } from "@oneshot-gtm/shared-types";

export function adoptReplyImprovement(
  draft: ReplyDraftSet,
  variant: ReplyVariant,
  text: string,
  improvementId?: string,
): ReplyDraftSet {
  return {
    ...draft,
    selected: variant,
    edits: { ...draft.edits, [variant]: text },
    improvementIds: {
      ...draft.improvementIds,
      [variant]: improvementId
        ? [...(draft.improvementIds?.[variant] ?? []), improvementId].slice(-20)
        : (draft.improvementIds?.[variant] ?? []),
    },
  };
}
export function replyLearningSummary(status: ReplyLearningStatus): string {
  if (!status.enabled) return "Learning is paused. Saved preferences are not used in new drafts.";
  if (status.error) return status.error;
  if (!status.imported || status.pending)
    return "Learning from confirmed replies. New preferences will appear after the next refresh.";
  if (!status.preferences.some((p) => p.enabled))
    return "No active preferences yet. Repeated edits and general feedback on sent replies help establish your style.";
  return "Applied to new email and LinkedIn drafts in this workspace. Your current instructions always take priority.";
}

/** Server normalization must not turn an unchanged draft into another autosave. */
export const replyDraftFingerprint = (d: ReplyDraftSet): string =>
  JSON.stringify([
    d.id,
    d.edits,
    d.selected,
    d.steer,
    d.contextVersion,
    REPLY_VARIANTS.map((v) => d.improvementIds?.[v] ?? []),
  ]);

/**
 * A generation the server saved. `rebase`: the editor changed meanwhile and
 * the stored set is untouched, so the editor's text saves over its revision.
 * `candidate`: someone edited the stored set, so a save from this editor
 * conflicts instead of overwriting them. `ignore`: older than what it has.
 */
export function savedGenerationAction(
  result: ReplyDraftSet,
  persisted: ReplyDraftSet | null,
  editorClean: boolean,
  emailDraft: string,
): "replace" | "rebase" | "candidate" | "ignore" {
  if (persisted && result.revision < persisted.revision) return "ignore";
  if (editorClean) return "replace";
  // The first option may hold the single draft written before generation.
  const before = persisted ? (persisted.generated ? "" : persisted.edits.direct) : emailDraft;
  const untouched = REPLY_VARIANTS.every(
    (v) =>
      result.edits[v] === result.originals[v] ||
      (v === "direct" && !!before.trim() && result.edits.direct === before),
  );
  return untouched ? "rebase" : "candidate";
}
