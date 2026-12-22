import {
  acceptedEmail,
  getLedger,
  isSendDeferred,
  liveCadenceElsewhere,
  loadConfig,
  newSendHold,
  type OutboundSend,
  outboundSendKey,
  SendDeferredError,
  senderHoldOf,
  sendSms,
} from "@oneshot-gtm/core";
import { complete, loadPrompt, tryParseJsonObject } from "@oneshot-gtm/intel";
import {
  deferredFlag,
  draftEmailFromPrompt,
  errorDraft,
  lintEmail,
  logTargetError,
  sendDraftedEmail,
  senderHeldFlag,
} from "./_lib.ts";
import { LIVE_ELSEWHERE_FLAG } from "@oneshot-gtm/shared-types";
import { recordAcceptedFirstTouch } from "./_email-first-touch.ts";
import { buildFollowUpEmail, enrollInCadence, registerSequence } from "./_cadence.ts";

const PLAY_NAME = "demo-no-show";

export interface DemoNoShowTarget {
  name: string;
  email: string;
  phone?: string;
  company: string;
  missedAt: string;
  rescheduleLink: string;
  whatTheyWanted?: string;
  linkedinUrl?: string;
}

export interface DemoNoShowRunOptions {
  dryRun: boolean;
  targets: DemoNoShowTarget[];
  /** Skip the SMS step (default: send if phone is present). */
  skipSms?: boolean;
}

export interface DemoNoShowResult {
  outcomes: Array<{
    target: DemoNoShowTarget;
    sms: { message: string; sent: boolean } | null;
    email: { subject: string; body: string; sent: boolean; flags: string[] };
    receiptIds: number[];
  }>;
}

export async function runDemoNoShow(opts: DemoNoShowRunOptions): Promise<DemoNoShowResult> {
  const cfg = loadConfig();
  if (!cfg.founderName || !cfg.productOneLiner) {
    throw new Error("founder profile incomplete. Run: oneshot-gtm config founder");
  }
  const outcomes: DemoNoShowResult["outcomes"] = [];
  // No mailbox can send today: found out after a text went, so the run can't throw.
  let poolHeld: string | null = null;

  for (const t of opts.targets) {
    const key = outboundSendKey({ play: PLAY_NAME, who: t.email, step: 0 });
    const accepted = opts.dryRun ? null : acceptedEmail(key);
    if (poolHeld && !accepted) {
      const email = { subject: "", body: "", sent: false, flags: [poolHeld] };
      outcomes.push({ target: t, sms: null, email, receiptIds: [] });
      continue;
    }
    // Outside the try: a text that went out stays in the outcome whatever the email does.
    const receiptIds: number[] = [];
    let smsResult: DemoNoShowResult["outcomes"][number]["sms"] = null;
    let drafted = { subject: "", body: "" };
    try {
      if (accepted && !aboutAnotherDemo(t)) {
        outcomes.push(recordAccepted(t, accepted));
        continue;
      }
      // Before the text goes out: a rerun once the mailbox can send would text them twice.
      const hold = opts.dryRun ? null : newSendHold(t.email, key);
      if (hold) throw new SendDeferredError(hold.reason, hold);

      // SMS first (same-day)
      if (!opts.skipSms && t.phone) {
        const sms = await draftSmsBody(cfg.founderName, cfg.productOneLiner, t);
        let sent = false;
        if (!opts.dryRun && sms.length > 0 && sms.length <= 320) {
          const r = await sendSms({ to: t.phone, message: sms }, { playName: PLAY_NAME });
          receiptIds.push(r.receiptId);
          sent = true;
        }
        smsResult = { message: sms, sent };
      }

      // Same-day email
      const draft = await draftEmailFromPrompt({
        promptName: "demo-no-show-email",
        maxBodyWords: 100,
        inputBlock: [
          `FOUNDER: ${cfg.founderName}`,
          `PRODUCT: ${cfg.productOneLiner}`,
          `PROSPECT: ${t.name} at ${t.company}`,
          `MISSED AT: ${t.missedAt}`,
          `RESCHEDULE LINK: ${t.rescheduleLink}`,
          `WHAT THEY WANTED: ${t.whatTheyWanted ?? "(not captured at booking)"}`,
        ].join("\n"),
      });
      drafted = { subject: draft.subject, body: draft.body };
      const flags = lintEmail(draft.subject, draft.body, 100);

      const send = await sendDraftedEmail({
        playName: PLAY_NAME,
        to: t.email,
        draft,
        flags,
        ...firstTouchFields(t),
        dryRun: opts.dryRun,
      });
      receiptIds.push(...send.receiptIds);

      if (send.sent) {
        const ledger = getLedger();
        const prospect = ledger.findProspectByEmail(t.email);
        if (prospect) {
          enrollInCadence({ prospectId: prospect.id, playName: PLAY_NAME });
        }
      }

      outcomes.push({
        target: t,
        sms: smsResult,
        email: {
          subject: draft.subject,
          body: draft.body,
          sent: send.sent,
          flags,
        },
        receiptIds,
      });
    } catch (err) {
      const texted = smsResult?.sent === true;
      if (texted && isSendDeferred(err)) {
        // A throw would lose the text, and a rerun would send it again.
        const hold = senderHoldOf(err);
        const flag = deferredFlag(err as Error);
        if (hold && !hold.identityId) poolHeld = flag;
        const email = { ...drafted, sent: false, flags: [flag] };
        outcomes.push({ target: t, sms: smsResult, email, receiptIds });
        continue;
      }
      const held = senderHeldFlag(err, opts.targets.length);
      if (held) {
        outcomes.push({
          target: t,
          sms: null,
          email: { subject: "", body: "", sent: false, flags: [held] },
          receiptIds: [],
        });
        continue;
      }
      // Daily-cap deferral is not a per-target failure: abort so remaining
      // targets stay queued instead of getting error drafts.
      if (isSendDeferred(err)) throw err;
      logTargetError({ playName: PLAY_NAME, to: t.email, err });
      const stub = errorDraft((err as Error)?.message);
      outcomes.push({
        target: t,
        sms: texted ? smsResult : null,
        email: { subject: stub.subject, body: stub.body, sent: stub.sent, flags: stub.flags },
        receiptIds: [...receiptIds, ...stub.receiptIds],
      });
    }
  }

  return { outcomes };
}

function firstTouchFields(t: DemoNoShowTarget) {
  return {
    prospectMeta: {
      name: t.name,
      email: t.email,
      company: t.company,
      linkedin_url: t.linkedinUrl ?? null,
      phone: t.phone ?? null,
      source: PLAY_NAME,
    },
    metadata: { missedAt: t.missedAt, rescheduleLink: t.rescheduleLink },
  };
}

/** The first touch on record is for a different missed demo, so this target is not a retry of it. */
function aboutAnotherDemo(t: DemoNoShowTarget): boolean {
  const ledger = getLedger();
  const prospect = ledger.findProspectByEmail(t.email);
  const event =
    prospect &&
    ledger
      .listSequenceEventsForProspectPlay(prospect.id, PLAY_NAME)
      .find((e) => e.step_index === 0);
  if (!event) return false;
  const metadata = JSON.parse(event.metadata_json ?? "{}") as { missedAt?: string };
  return metadata.missedAt !== t.missedAt;
}

/**
 * A retry of an email that already went out: record what is missing and send
 * nothing. The text goes before the email, so the run that sent it also texted.
 */
function recordAccepted(
  t: DemoNoShowTarget,
  prior: OutboundSend,
): DemoNoShowResult["outcomes"][number] {
  const ledger = getLedger();
  const { receiptId, prospectId } = recordAcceptedFirstTouch(ledger, prior, {
    playName: PLAY_NAME,
    to: t.email,
    ...firstTouchFields(t),
  });
  const flags: string[] = [];
  if (!ledger.getCadence(prospectId, PLAY_NAME)) {
    if (liveCadenceElsewhere({ email: t.email, linkedinUrl: t.linkedinUrl ?? null }))
      flags.push(LIVE_ELSEWHERE_FLAG);
    else enrollInCadence({ prospectId, playName: PLAY_NAME });
  }
  const email = { subject: prior.subject, body: prior.body, sent: true, flags };
  return { target: t, sms: null, email, receiptIds: [receiptId] };
}

async function draftSmsBody(
  founderName: string,
  productOneLiner: string,
  target: DemoNoShowTarget,
): Promise<string> {
  const system = loadPrompt("demo-no-show-sms");
  const user = [
    `FOUNDER: ${founderName.split(/\s+/)[0]}`,
    `PRODUCT: ${productOneLiner}`,
    `PROSPECT: ${target.name.split(/\s+/)[0]}`,
    `MISSED AT: ${target.missedAt}`,
  ].join("\n");
  const res = await complete({
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    temperature: 0.5,
    maxTokens: 200,
  });
  const parsed = tryParseJsonObject<{ message?: string }>(res.content, {});
  return (parsed.message ?? "").trim();
}

registerSequence({
  playName: PLAY_NAME,
  steps: [
    {
      dayOffset: 3,
      channel: "email",
      breakOnReply: true,
      label: "day-3 follow-up",
      builder: buildFollowUpEmail({
        playName: PLAY_NAME,
        promptName: "demo-no-show-followup",
        contextLines: [`PLAY: demo-no-show day-3 follow-up. After this, drop the lead.`],
      }),
    },
  ],
});
