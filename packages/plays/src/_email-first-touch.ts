import {
  acceptedSendTime,
  cadenceGoalId,
  extractBusinessAddress,
  type Ledger,
  type OutboundSend,
  type QueueRow,
  recordContactTouch,
  recoverAcceptedEmailReceipt,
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
    metadata: reviewedIntroMetadata(
      row.play_name,
      mode === "recovery" ? { responseDeadline: payload.responseDeadline } : payload,
      draft,
    ),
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
 * Record a first touch the transport took but an earlier run did not finish
 * recording: its receipt, event and contact touch, with the text that went
 * out. Sends nothing, and repeats nothing already on record.
 */
export function recordAcceptedFirstTouch(
  ledger: Ledger,
  prior: OutboundSend,
  opts: Pick<SendDraftedOpts, "playName" | "to" | "prospectMeta" | "metadata">,
): { receiptId: number; prospectId: number } {
  const intro = { ...opts, draft: { subject: prior.subject, body: prior.body } };
  const receiptId =
    prior.receiptId ?? recoverAcceptedEmailReceipt(prior.key, opts.to, firstTouchContext(intro));
  const prospectId = recordEmailFirstTouch(ledger, intro, receiptId, prior.submittedAt);
  recordContactTouch(prior.recipient, opts.playName, acceptedSendTime(prior));
  return { receiptId, prospectId };
}
