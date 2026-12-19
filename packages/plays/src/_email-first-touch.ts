import {
  cadenceGoalId,
  extractBusinessAddress,
  type Ledger,
  type QueueRow,
} from "@oneshot-gtm/core";
import type { SendDraftedOpts } from "./_lib.ts";
import { playProspectFields, reviewedIntroMetadata } from "./_metadata.ts";

export function icpFromTarget(target: unknown): Pick<SendDraftedOpts, "icp"> {
  const row = target as { icpVerdict?: unknown; icpVerdictReason?: unknown };
  const verdict = row?.icpVerdict;
  if (verdict !== "pass" && verdict !== "reject" && verdict !== "unclear") return {};
  return {
    icp: {
      verdict,
      reason: typeof row.icpVerdictReason === "string" ? row.icpVerdictReason : null,
    },
  };
}

export function queueFirstTouchFields(
  row: Pick<QueueRow, "play_name" | "source">,
  payload: Record<string, unknown>,
  email: string,
  draft: Parameters<typeof reviewedIntroMetadata>[2],
  mode: "review" | "recovery" = "review",
): Pick<SendDraftedOpts, "prospectMeta" | "icp" | "metadata"> {
  const str = (key: string) => (typeof payload[key] === "string" ? payload[key] : null);
  const playFields = playProspectFields(row.play_name, payload);
  return {
    prospectMeta: {
      businessAddress: extractBusinessAddress(payload),
      businessAddressSource: str("businessAddressSource") ?? row.source,
      name: str("name") ?? str("founderName"),
      email,
      company: playFields.company !== undefined ? playFields.company : str("company"),
      linkedin_url: str("linkedinUrl") ?? str("twitterUrl") ?? str("githubUrl"),
      phone: str("phone"),
      source: playFields.source ?? row.play_name,
      source_profile_url: str("sourceProfileUrl") ?? str("githubUrl") ?? str("twitterUrl"),
      title: str("title"),
    },
    ...icpFromTarget(payload),
    metadata: reviewedIntroMetadata(row.play_name, mode === "recovery" ? {} : payload, draft),
  };
}

export function firstTouchContext(
  opts: Pick<SendDraftedOpts, "playName" | "to" | "draft" | "prospectMeta">,
) {
  return {
    playName: opts.playName,
    memo: `${opts.playName} step 0 → ${opts.to}`,
    decisionContext: {
      source: "play.initial",
      goalId: cadenceGoalId(opts.playName, opts.to),
      prospectEmail: opts.to,
      prospectName: opts.prospectMeta.name ?? null,
      company: opts.prospectMeta.company ?? null,
      subject: opts.draft.subject,
    },
  };
}

export function recordEmailFirstTouch(
  ledger: Ledger,
  opts: Pick<SendDraftedOpts, "playName" | "draft" | "prospectMeta" | "icp" | "metadata">,
  receiptId: number,
  submittedAt?: string | null,
): number {
  const prospectId = ledger.upsertProspect(opts.prospectMeta);
  if (ledger.hasSentSequenceEvent(prospectId, opts.playName, 0)) return prospectId;
  if (opts.icp) {
    ledger.setProspectIcpVerdict(prospectId, opts.icp.verdict, opts.icp.reason ?? null);
  }
  ledger.recordSequenceEvent({
    prospectId,
    playName: opts.playName,
    stepIndex: 0,
    channel: "email",
    status: "sent",
    receiptId,
    ...(submittedAt ? { createdAt: submittedAt } : {}),
    metadata: { subject: opts.draft.subject, body: opts.draft.body, ...opts.metadata },
  });
  return prospectId;
}

/**
 * Whether the persisted step 0 is this receipt's and carries `evidence`: one
 * another row's settlement wrote first has none of it, and the follow-ups
 * would read a known fact (a notice's deadline) as unknown.
 */
export function step0Carries(
  ledger: Ledger,
  prospectId: number,
  playName: string,
  receiptId: number,
  evidence: Record<string, unknown> = {},
): boolean {
  // `receipt_id` is on the stored row; the record type does not name it.
  const event = (
    ledger.listSequenceEventsForProspectPlay(prospectId, playName) as Array<{
      step_index: number;
      metadata_json: string | null;
      receipt_id?: number | null;
    }>
  ).find((e) => e.step_index === 0);
  if (!event || event.receipt_id !== receiptId) return false;
  let kept: Record<string, unknown>;
  try {
    kept = JSON.parse(event.metadata_json ?? "{}") as Record<string, unknown>;
  } catch {
    return false;
  }
  return Object.entries(evidence).every(
    ([key, value]) => JSON.stringify(kept[key]) === JSON.stringify(value),
  );
}
