import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SendEmailInput } from "@oneshot-gtm/core";
import { Ledger } from "../../core/src/ledger.ts";

// Every follow-up of an offer-making play restates its sequence's offer,
// which the cadence owns (`cadence_state.offer_json`). A sequence that started
// before prospect offers existed gets one written at its next preview, from
// the research on the queue row it started from (or the prospect, with none)
// and the thread already sent, stored on the cadence, and read back by every
// later touch. One that can't get one is held, never drafted from the
// founder's terms alone. Real ledger, stubbed models and send.

let ledger: Ledger;
/** A LinkedIn conversation exists: the connection request was accepted. */
let linkedInConnected = false;
const sends: SendEmailInput[] = [];
const llm = {
  /** User messages, by system prompt. */
  inputs: new Map<string, string[]>(),
  /** The offer writer's reply. */
  offers: "" as string,
  /** The relevance judge's label for every offer. */
  judge: "relevant" as "relevant" | "weak" | "irrelevant",
  /** The follow-up writer ignores its OFFER (and its repair turn does too). */
  dropOffer: false,
  /** Runs once while a follow-up is being written, before its reply. */
  duringFollowUp: null as (() => void) | null,
  /** A line the follow-up writer puts before the offer. */
  lead: null as string | null,
};

const cfg: Record<string, unknown> = {
  founderName: "Founder",
  productOneLiner: "schedules field crews for Acme", // no leading name: no-product-line stays out of it
  productBrief:
    "Acme plans crew routes, books jobs into open slots and texts customers the arrival time.",
  pilotOffer: "four weeks on one depot",
  cadenceOverrides: null,
};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    loadConfig: () => cfg,
    logEvent: () => {},
    getCachedNewsfeed: () => null,
    recentTouchElsewhere: () => null,
    currentWorkspaceName: () => "alpha",
    linkedInConversationFor: () =>
      linkedInConnected
        ? { conversationId: "conv-1", accountId: "acct-1", workspace: "alpha" }
        : null,
    sendEmail: async (input: SendEmailInput) => {
      sends.push(input);
      const receiptId = ledger.recordReceipt({
        playName: "x",
        callType: "email.send",
        signedReceipt: { provider: "test" },
      });
      return { receiptId, result: { status: "sent", cost: 0 }, subject: input.subject };
    },
  };
});

/** The OFFER line a follow-up was given, so the stub writes a body that opens on it. */
function offerLine(user: string): string | null {
  return (
    /^OFFER \(what you offer to do for them; the message opens with it\): (.+)$/m.exec(user)?.[1] ??
    null
  );
}

const reply = (content: string) => ({ content, provider: "t", model: "t" });

vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: (name: string) => name,
    complete: async (input: { messages: Array<{ role: string; content: string }> }) => {
      const system = input.messages[0]?.content ?? "";
      const name = system.split(/\s/)[0]!;
      const user = input.messages.at(-1)?.content ?? "";
      llm.inputs.set(name, [...(llm.inputs.get(name) ?? []), user]);
      if (name === "prospect-offer") return reply(llm.offers);
      if (name === "prospect-offer-judge") {
        const count = (user.match(/^\d+\.$/gm) ?? []).length;
        return reply(
          JSON.stringify({
            judgements: Array.from({ length: count }, (_, i) => ({
              offer: i + 1,
              label: llm.judge,
              why: "test",
            })),
          }),
        );
      }
      if (name === "offer-angles") return reply(JSON.stringify({ angles: [] }));
      if (name === "angle-select") return reply(JSON.stringify({ index: 1 }));
      const offer = offerLine(input.messages.find((m) => m.role === "user")?.content ?? "");
      const during = llm.duringFollowUp;
      llm.duringFollowUp = null;
      during?.();
      return reply(
        JSON.stringify({
          subject: "leeds crews",
          body:
            offer && !llm.dropOffer
              ? `${llm.lead ? `${llm.lead}\n\n` : ""}I can ${offer}, start to finish. You get back the same-day jobs the depot turns away today, counted per booked job. Worth trying on one depot?\n\nFounder`
              : "If it's not the right time, a one-word no helps too.\n\nFounder",
        }),
      );
    },
  };
});

const {
  PREVIEW_STEP_MOVED,
  buildFollowUpEmail,
  enrollInCadence,
  previewCadenceStep,
  registerSequence,
  runCadenceStepForProspect,
  sendCadenceStep,
} = await import("../src/_cadence.ts");
const {
  deriveSequenceOffer,
  ensureCloseOffer,
  pickCloseOffer,
  sequenceOfferRecord,
  writeSequenceOffer,
} = await import("../src/_sequence-offer.ts");
const { commitmentHash, OFFER_PROMPT_VERSION, offerBlock, offerProductHash, offerSetForDraft } =
  await import("../src/_prospect-offer.ts");

const PLAY = "seq-offer-play";
const step = (label: string) => ({
  dayOffset: 3,
  channel: "email" as const,
  breakOnReply: true,
  label,
  builder: buildFollowUpEmail({ playName: PLAY, promptName: "seq-followup", contextLines: [] }),
});
registerSequence({
  playName: PLAY,
  steps: [step("value follow-up"), step("second follow-up"), step("breakup")],
});

const good = {
  offer: "get the leeds depot's crews booked into same-day slots without a dispatcher",
  steps: "plans crew routes, books jobs into open slots and texts customers the arrival time",
  evidence: ["opened a second depot in Leeds"],
  stage: "established local business",
  level: "researched",
  return: "same-day jobs the leeds depot would otherwise turn away, counted per booked job",
};
const second = {
  ...good,
  offer: "get every leeds customer texted their crew's arrival time before the van leaves",
  return: "calls to the office the leeds team stops answering, counted per week",
};

/** An offer whose evidence is `quote`: the writer's quotes must be in the research. */
const resting = (o: typeof good, quote: string) => ({ ...o, evidence: [quote] });

const INTRO_BODY = "Your Leeds crews could take same-day jobs. Worth a look?";
let n = 0;

/**
 * A prospect whose intro went out before offers existed: a sent row (unless
 * `queued: false`) the cadence is linked to, a step-0 send, and a cadence
 * with no offer, or `intro`'s as the first email carried it.
 */
function preOfferSequence(
  opts: {
    queued?: boolean;
    rowOffer?: unknown;
    payload?: Record<string, unknown>;
    intro?: Record<string, unknown>;
  } = {},
): { id: number; rowId: number | null } {
  const email = `dana${++n}@northside.example`;
  const id = ledger.upsertProspect({ name: "Dana Lee", email, company: "Northside Plumbing" });
  let rowId: number | null = null;
  if (opts.queued !== false) {
    rowId = ledger.enqueueTarget({
      playName: PLAY,
      payload: opts.payload ?? {
        name: "Dana Lee",
        email,
        company: "Northside Plumbing",
        title: "Operations Manager",
        signal: "opened a second depot in Leeds",
        ...(opts.rowOffer ? { offer: opts.rowOffer } : {}),
      },
      dedupeKey: `k-${email}`,
      source: "find:test",
    })!;
    ledger.setQueueStatus({ id: rowId, status: "sent" });
  }
  ledger.recordSequenceEvent({
    prospectId: id,
    playName: PLAY,
    stepIndex: 0,
    channel: "email",
    status: "sent",
    metadata: { subject: "leeds crews", body: INTRO_BODY },
  });
  enrollInCadence({
    prospectId: id,
    playName: PLAY,
    ...(rowId != null ? { queueId: rowId } : {}),
    ...(opts.intro ? { offer: opts.intro as never } : {}),
  });
  return { id, rowId };
}

function cadenceOffer(id: number): Record<string, unknown> | null {
  const json = ledger.getCadence(id, PLAY)?.offer_json;
  return json ? (JSON.parse(json) as Record<string, unknown>) : null;
}

function rowPayload(rowId: number): Record<string, unknown> {
  return JSON.parse(ledger.getQueueRow(rowId)!.payload_json) as Record<string, unknown>;
}

async function preview(id: number) {
  const out = await previewCadenceStep({ prospectId: id, playName: PLAY });
  if (!("subject" in out)) throw new Error("expected a preview");
  return out;
}

beforeEach(() => {
  ledger = new Ledger(":memory:");
  sends.length = 0;
  llm.inputs = new Map();
  llm.offers = JSON.stringify({ offers: [good, second] });
  llm.judge = "relevant";
  llm.dropOffer = false;
  llm.duringFollowUp = null;
  llm.lead = null;
  delete cfg["messageOpening"];
  delete cfg["offerExclusions"];
  delete cfg["noOfferPlays"];
  delete cfg["followUpOfferPlays"];
  delete cfg["linkedin"];
  linkedInConnected = false;
});
afterEach(() => ledger.close());

describe("a sequence that started before prospect offers", () => {
  it("gets an offer written at its next preview, from the thread, stored on the cadence", async () => {
    const { id, rowId } = preOfferSequence();
    const before = ledger.getQueueRow(rowId!)!.payload_json;
    const out = await preview(id);

    // The writer was told what the row says and what the thread already said.
    const writer = llm.inputs.get("prospect-offer")![0]!;
    expect(writer).toContain("opened a second depot in Leeds");
    expect(writer).toContain("THREAD SO FAR:");
    expect(writer).toContain(INTRO_BODY);
    expect(llm.inputs.get("prospect-offer-judge")![0]).toContain(INTRO_BODY);
    // Stored on the cadence, the offer and its candidates; the row is untouched.
    const stored = cadenceOffer(id)!;
    expect(stored["offer"]).toMatchObject({ offer: good.offer, relevance: "relevant" });
    expect((stored["candidates"] as unknown[]).length).toBe(2);
    expect(stored["origin"]).toBe("derived");
    expect(ledger.getQueueRow(rowId!)!.payload_json).toBe(before);
    // The follow-up opens on it, and nothing holds it.
    expect(llm.inputs.get("seq-followup")![0]).toContain(`: ${good.offer}`);
    expect(out.body.startsWith(`I can ${good.offer}`)).toBe(true);
    expect(out.flags).toEqual([]);
    expect(sequenceOfferRecord({ prospectId: id, playName: PLAY })).toMatchObject({
      queueRowId: rowId,
      introCarriedOffer: false,
      offer: { offer: good.offer },
    });
  });

  it("a later step reuses the stored offer instead of writing another", async () => {
    const { id } = preOfferSequence();
    await preview(id);
    await sendCadenceStep({ prospectId: id, playName: PLAY });
    expect(sends).toHaveLength(1);
    llm.offers = JSON.stringify({ offers: [second] });

    await preview(id);
    expect(llm.inputs.get("prospect-offer")).toHaveLength(1);
    expect(llm.inputs.get("seq-followup")!.at(-1)).toContain(`: ${good.offer}`);
  });

  it("keeps the intro's own offer when the first email carried one", async () => {
    const carried = "get every leeds job quoted the day it is asked for";
    const { id, rowId } = preOfferSequence({
      intro: { offer: carried, steps: "drafts the quote" },
      rowOffer: { ...good, version: "v", inputHash: "h", derivedAt: "" },
    });
    await preview(id);
    expect(llm.inputs.get("prospect-offer")).toBeUndefined();
    expect(llm.inputs.get("seq-followup")![0]).toContain(`: ${carried}`);
    expect(rowPayload(rowId!)["offer"]).toMatchObject({ offer: good.offer });
    expect(sequenceOfferRecord({ prospectId: id, playName: PLAY })).toMatchObject({
      introCarriedOffer: true,
      offer: { offer: carried, steps: "drafts the quote" },
    });
    // On-demand re-derivation never replaces the intro's own offer.
    const again = await deriveSequenceOffer({ prospectId: id, playName: PLAY, force: true });
    expect(again.status).toBe("existing");
  });

  it("re-derives on demand, replacing a written offer whole", async () => {
    const { id, rowId } = preOfferSequence();
    await deriveSequenceOffer({ prospectId: id, playName: PLAY });
    llm.offers = JSON.stringify({ offers: [second] });
    const again = await deriveSequenceOffer({ prospectId: id, playName: PLAY, force: true });
    expect(again).toMatchObject({ status: "stored", offer: { offer: second.offer } });
    expect(cadenceOffer(id)).toMatchObject({
      offer: { offer: second.offer },
      candidates: [{ offer: second.offer }],
    });
    expect(rowPayload(rowId!)["offer"]).toBeUndefined();
  });

  it("stores nothing while a send holds the cadence", async () => {
    const { id } = preOfferSequence();
    ledger.claimCadenceSendingMarker({
      prospectId: id,
      playName: PLAY,
      startedAtIso: new Date().toISOString(),
    });
    const out = await deriveSequenceOffer({ prospectId: id, playName: PLAY });
    expect(out).toMatchObject({ status: "none", reason: "not-stored" });
    expect(cadenceOffer(id)).toBeNull();
  });

  it("with no queue row, is written from the prospect and their dossier", async () => {
    const { id } = preOfferSequence({ queued: false });
    ledger.mergeProspectDossierHalf(id, "person", "runs the Leeds depot's dispatch desk");
    // Its evidence is what the prospect's dossier says.
    const quote = "runs the Leeds depot's dispatch desk";
    llm.offers = JSON.stringify({ offers: [resting(good, quote), resting(second, quote)] });
    const out = await preview(id);
    const writer = llm.inputs.get("prospect-offer")![0]!;
    expect(writer).toContain("Northside Plumbing");
    expect(writer).toContain("runs the Leeds depot's dispatch desk");
    expect(out.flags).toEqual([]);
    expect(out.body.startsWith(`I can ${good.offer}`)).toBe(true);
    expect(sequenceOfferRecord({ prospectId: id, playName: PLAY })).toMatchObject({
      queueRowId: null,
      offer: { offer: good.offer },
    });
  });

  it("a row that names the person only by founderEmail is linked, and its offer editable", async () => {
    const email = `hn${++n}@launch.example`;
    const id = ledger.upsertProspect({ name: "Sam Hill", email, company: "Launchpad" });
    const rowId = ledger.enqueueTarget({
      playName: PLAY,
      payload: { founderName: "Sam Hill", founderEmail: email, projectTitle: "Show HN: Crewbook" },
      dedupeKey: `hn-${email}`,
      source: "find:test",
    })!;
    ledger.setQueueStatus({ id: rowId, status: "sent" });
    ledger.recordSequenceEvent({
      prospectId: id,
      playName: PLAY,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      metadata: { subject: "crewbook", body: INTRO_BODY },
    });
    enrollInCadence({ prospectId: id, playName: PLAY, queueId: rowId });
    // Its evidence is what that row says.
    llm.offers = JSON.stringify({
      offers: [resting(good, "Show HN: Crewbook"), resting(second, "Show HN: Crewbook")],
    });

    await preview(id);
    expect(llm.inputs.get("prospect-offer")![0]).toContain("Show HN: Crewbook");
    const record = sequenceOfferRecord({ prospectId: id, playName: PLAY });
    expect(record).toMatchObject({ queueRowId: rowId, introCarriedOffer: false });
    expect(record.offerCandidates.length).toBe(2);
    // The founder's own text is written on the cadence, the list kept.
    expect(
      writeSequenceOffer({
        record,
        offer: {
          ...second,
          offer: "book every crew the day the job comes in",
          editedBy: "founder",
        },
      }),
    ).toBe(true);
    expect(sequenceOfferRecord({ prospectId: id, playName: PLAY })).toMatchObject({
      offer: { offer: "book every crew the day the job comes in", editedBy: "founder" },
      offerCandidates: [{ offer: good.offer }, { offer: second.offer }],
    });
  });
});

describe("a preview and the offer it restates", () => {
  const at = (id: number) => ({ prospectId: id, playName: PLAY });
  const founders = { ...second, editedBy: "founder" };
  const replaceOffer = (id: number): boolean =>
    writeSequenceOffer({ record: sequenceOfferRecord(at(id)), offer: founders });

  it("is gone once the offer is replaced: Send has nothing to ship, and the next preview restates the new one", async () => {
    const { id } = preOfferSequence();
    expect((await preview(id)).body.startsWith(`I can ${good.offer}`)).toBe(true);
    expect(replaceOffer(id)).toBe(true);
    expect(ledger.getCadenceDraft(at(id))).toBeNull();
    await expect(sendCadenceStep(at(id))).rejects.toThrow(/no persisted preview/);
    expect(sends).toHaveLength(0);
    expect((await preview(id)).body.startsWith(`I can ${second.offer}`)).toBe(true);
  });

  it("is kept when the founder approves the offer it restates", async () => {
    const { id } = preOfferSequence();
    const first = await preview(id);
    const record = sequenceOfferRecord(at(id));
    expect(writeSequenceOffer({ record, offer: { weakApprovedAt: "now" }, merge: true })).toBe(
      true,
    );
    expect(ledger.getCadenceDraft(at(id))?.body).toBe(first.body);
  });

  it("is not stored when the offer is replaced while it is being written", async () => {
    const { id } = preOfferSequence();
    await deriveSequenceOffer(at(id));
    let replaced = false;
    llm.duringFollowUp = () => {
      replaced = replaceOffer(id);
    };
    await expect(previewCadenceStep(at(id))).rejects.toThrow(PREVIEW_STEP_MOVED);
    expect(replaced).toBe(true);
    expect(ledger.getCadenceDraft(at(id))).toBeNull();
    expect((await preview(id)).body.startsWith(`I can ${second.offer}`)).toBe(true);
  });

  it("is not stored when the offer is replaced after it was read for the draft and before the draft starts", async () => {
    const { id } = preOfferSequence();
    await deriveSequenceOffer(at(id));
    // Runs up to the offer read, then yields: the replacement lands in between.
    const drafting = previewCadenceStep(at(id));
    expect(replaceOffer(id)).toBe(true);
    await expect(drafting).rejects.toThrow(PREVIEW_STEP_MOVED);
    expect(ledger.getCadenceDraft(at(id))).toBeNull();
    expect((await preview(id)).body.startsWith(`I can ${second.offer}`)).toBe(true);
  });
});

describe("a sequence that can't get an offer", () => {
  it("when the judge passes no offer in any round, is held no-offer with the skip, never a weak offer", async () => {
    for (const label of ["irrelevant", "weak"] as const) {
      llm.judge = label;
      const { id, rowId } = preOfferSequence();
      const out = await preview(id);
      expect(out).toMatchObject({ subject: "", body: "", flags: ["no-offer"] });
      expect(llm.inputs.get("seq-followup")).toBeUndefined();
      // The skip is kept on the cadence, so the next preview does not pay again.
      expect(cadenceOffer(id)).toMatchObject({
        offer: null,
        candidates: [],
        skip: { why: "no offer passed the relevance check after 3 rewrites" },
      });
      expect(rowPayload(rowId!)["offer"]).toBeUndefined();
      await expect(sendCadenceStep({ prospectId: id, playName: PLAY })).rejects.toThrow(/no-offer/);
    }
  });

  it("with no product brief, is held no-offer", async () => {
    const brief = cfg.productBrief;
    cfg.productBrief = "";
    try {
      const { id } = preOfferSequence();
      expect((await preview(id)).flags).toEqual(["no-offer"]);
    } finally {
      cfg.productBrief = brief;
    }
  });
});

// A play the workspace turned off (`noOfferPlays`) whose follow-ups still
// make an offer (`followUpOfferPlays`): the first touch stays offer-free, the
// sequence behaves as an offer play's.
describe("a play whose follow-ups alone make an offer", () => {
  const rowTarget = {
    name: "Dana Lee",
    company: "Northside Plumbing",
    signal: "opened a second depot in Leeds",
  };

  it("without the setting, writes no offer and drafts the follow-up without one", async () => {
    cfg["noOfferPlays"] = [PLAY];
    const { id } = preOfferSequence();
    const out = await preview(id);
    expect(llm.inputs.get("prospect-offer")).toBeUndefined();
    expect(llm.inputs.get("seq-followup")![0]).not.toContain("OFFER (");
    expect(out.flags).toEqual([]);
    expect(cadenceOffer(id)).toBeNull();
    const run = await runCadenceStepForProspect({ prospectId: id, playName: PLAY, dryRun: true });
    expect(run.note ?? "").not.toContain("held:");
  });

  it("writes the sequence's offer at the first follow-up and restates it, the first touch offer-free", async () => {
    cfg["noOfferPlays"] = [PLAY];
    cfg["followUpOfferPlays"] = [PLAY];
    // The first touch: no offer looked up or written, no OFFER block.
    expect(await offerSetForDraft({ target: rowTarget, playName: PLAY })).toBeNull();
    expect(offerBlock(good, cfg as never, PLAY)).toBeNull();
    expect(llm.inputs.get("prospect-offer")).toBeUndefined();

    const { id } = preOfferSequence();
    const out = await preview(id);
    expect(llm.inputs.get("prospect-offer")).toHaveLength(1);
    expect(cadenceOffer(id)).toMatchObject({ offer: { offer: good.offer }, origin: "derived" });
    expect(llm.inputs.get("seq-followup")![0]).toContain(`: ${good.offer}`);
    expect(out.body.startsWith(`I can ${good.offer}`)).toBe(true);
    expect(out.flags).toEqual([]);

    // The next follow-up restates the same offer, writing no other.
    await sendCadenceStep({ prospectId: id, playName: PLAY });
    llm.offers = JSON.stringify({ offers: [second] });
    await preview(id);
    expect(llm.inputs.get("prospect-offer")).toHaveLength(1);
    expect(llm.inputs.get("seq-followup")!.at(-1)).toContain(`: ${good.offer}`);
  });

  it("holds a follow-up no offer can be written for, as an offer play's", async () => {
    cfg["noOfferPlays"] = [PLAY];
    cfg["followUpOfferPlays"] = [PLAY];
    const { id } = preOfferSequence();
    const run = await runCadenceStepForProspect({ prospectId: id, playName: PLAY, dryRun: true });
    expect(run).toMatchObject({
      action: "skipped",
      note: "held: no-offer — preview it on /cadences",
    });
    llm.offers = JSON.stringify({ skip: true, why: "nothing to go on" });
    expect((await preview(id)).flags).toEqual(["no-offer"]);
  });
});

// A LinkedIn-first sequence: the connection request was the first touch.
describe("a LinkedIn sequence of a play whose follow-ups alone make an offer", () => {
  function linkedInSequence(opts: { offer?: Record<string, unknown> } = {}): number {
    const email = `dana${++n}@northside.example`;
    const id = ledger.upsertProspect({
      name: "Dana Lee",
      email,
      company: "Northside Plumbing",
      linkedin_url: `https://www.linkedin.com/in/dana-${n}`,
    });
    const rowId = ledger.enqueueTarget({
      playName: PLAY,
      payload: {
        name: "Dana Lee",
        email,
        company: "Northside Plumbing",
        signal: "opened a second depot in Leeds",
      },
      dedupeKey: `k-${email}`,
      source: "find:test",
    })!;
    ledger.setQueueStatus({ id: rowId, status: "sent" });
    ledger.recordSequenceEvent({
      prospectId: id,
      playName: PLAY,
      stepIndex: 0,
      channel: "linkedin",
      status: "sent",
      metadata: { note: "saw the Leeds depot", body: "saw the Leeds depot" },
    });
    enrollInCadence({
      prospectId: id,
      playName: PLAY,
      channel: "linkedin",
      queueId: rowId,
      ...(opts.offer ? { offer: opts.offer as never, offerOrigin: "derived" as const } : {}),
    });
    linkedInConnected = true;
    cfg["linkedin"] = { writer: "model" };
    return id;
  }
  /** Every model input that was handed an OFFER line. */
  const offered = () =>
    [...llm.inputs.entries()]
      .filter(([name]) => !name.startsWith("prospect-offer") && name !== "offer-angles")
      .flatMap(([, inputs]) => inputs)
      .filter((input) => input.includes("OFFER ("));

  it("writes the sequence's offer at the first message and the message makes it", async () => {
    cfg["noOfferPlays"] = [PLAY];
    cfg["followUpOfferPlays"] = [PLAY];
    const id = linkedInSequence();
    const out = await previewCadenceStep({ prospectId: id, playName: PLAY });
    expect(out).toMatchObject({ subject: "LinkedIn message" });
    expect(llm.inputs.get("prospect-offer")).toHaveLength(1);
    expect(cadenceOffer(id)).toMatchObject({ offer: { offer: good.offer }, origin: "derived" });
    expect(offered().at(-1)).toContain(`: ${good.offer}`);
  });

  it("drafts the message without one when none can be written, never holding it", async () => {
    cfg["noOfferPlays"] = [PLAY];
    cfg["followUpOfferPlays"] = [PLAY];
    llm.offers = JSON.stringify({ skip: true, why: "nothing to go on" });
    const id = linkedInSequence();
    const out = await previewCadenceStep({ prospectId: id, playName: PLAY });
    expect(out).toMatchObject({ subject: "LinkedIn message" });
    expect("flags" in out && out.flags).not.toContain("no-offer");
    expect(offered()).toEqual([]);
  });

  it("writes none without the setting, nor for an offer play enrolled without one", async () => {
    cfg["noOfferPlays"] = [PLAY];
    await previewCadenceStep({ prospectId: linkedInSequence(), playName: PLAY });
    delete cfg["noOfferPlays"];
    await previewCadenceStep({ prospectId: linkedInSequence(), playName: PLAY });
    expect(llm.inputs.get("prospect-offer")).toBeUndefined();
    expect(offered()).toEqual([]);
  });

  it("keeps an offer the sequence already has", async () => {
    cfg["noOfferPlays"] = [PLAY];
    cfg["followUpOfferPlays"] = [PLAY];
    const id = linkedInSequence({
      offer: {
        ...second,
        version: OFFER_PROMPT_VERSION,
        productHash: offerProductHash(cfg as never),
      },
    });
    await previewCadenceStep({ prospectId: id, playName: PLAY });
    expect(llm.inputs.get("prospect-offer")).toBeUndefined();
    expect(offered().at(-1)).toContain(`: ${second.offer}`);
  });
});

describe("a sequence the writer declines", () => {
  const why = "Dana left Northside Plumbing in October and no longer holds the role.";
  const writerCalls = () => llm.inputs.get("prospect-offer")?.length ?? 0;

  it("keeps the why on the cadence, held no-offer, and does not ask again while the research stands", async () => {
    llm.offers = JSON.stringify({ skip: true, why });
    const { id } = preOfferSequence();
    const held = await preview(id);
    expect(held).toMatchObject({ subject: "", body: "", flags: ["no-offer"] });
    expect(writerCalls()).toBe(1);

    // Stored on the cadence (read back from the row, as after a reload).
    const stored = cadenceOffer(id)!;
    expect(stored).toMatchObject({ offer: null, origin: "derived", skip: { why } });
    expect(typeof (stored["skip"] as Record<string, unknown>)["inputHash"]).toBe("string");
    expect(sequenceOfferRecord({ prospectId: id, playName: PLAY })).toMatchObject({
      offer: null,
      skip: { why },
    });

    // A regenerate reads the same research: the stored skip answers it.
    expect((await preview(id)).flags).toEqual(["no-offer"]);
    const again = await deriveSequenceOffer({ prospectId: id, playName: PLAY });
    expect(again).toMatchObject({ status: "none", reason: "skipped", skip: { why } });
    expect(writerCalls()).toBe(1);
  });

  it("asks again once the research changes", async () => {
    llm.offers = JSON.stringify({ skip: true, why });
    const { id } = preOfferSequence();
    await preview(id);
    expect(writerCalls()).toBe(1);

    ledger.mergeProspectDossierHalf(id, "person", "joined Southside Heating as operations lead");
    llm.offers = JSON.stringify({ offers: [good, second] });
    const out = await preview(id);
    expect(writerCalls()).toBe(2);
    expect(out.flags).toEqual([]);
    // The written offer replaced the skip.
    const stored = cadenceOffer(id)!;
    expect(stored["offer"]).toMatchObject({ offer: good.offer });
    expect(stored["skip"]).toBeUndefined();
    expect(sequenceOfferRecord({ prospectId: id, playName: PLAY }).skip).toBeNull();
  });

  it("New offers asks again, and a fresh skip replaces the stored one", async () => {
    llm.offers = JSON.stringify({ skip: true, why });
    const { id } = preOfferSequence();
    await deriveSequenceOffer({ prospectId: id, playName: PLAY });
    llm.offers = JSON.stringify({ skip: true, why: "Still nothing to offer." });
    const forced = await deriveSequenceOffer({ prospectId: id, playName: PLAY, force: true });
    expect(writerCalls()).toBe(2);
    expect(forced).toMatchObject({ reason: "skipped", skip: { why: "Still nothing to offer." } });
    expect(sequenceOfferRecord({ prospectId: id, playName: PLAY }).skip?.why).toBe(
      "Still nothing to offer.",
    );
  });

  it("the founder's own offer clears it", async () => {
    llm.offers = JSON.stringify({ skip: true, why });
    const { id } = preOfferSequence();
    await preview(id);
    const record = sequenceOfferRecord({ prospectId: id, playName: PLAY });
    expect(
      writeSequenceOffer({
        record,
        offer: {
          offer: "book every crew the day the job comes in",
          steps: "",
          editedBy: "founder",
        },
      }),
    ).toBe(true);
    const after = sequenceOfferRecord({ prospectId: id, playName: PLAY });
    expect(after).toMatchObject({ skip: null, offer: { editedBy: "founder" } });
    expect(cadenceOffer(id)!["skip"]).toBeUndefined();
    const out = await preview(id);
    expect(out.flags).toEqual([]);
    expect(writerCalls()).toBe(1);
  });

  it("a re-enrolment that brings an offer replaces a stored skip", async () => {
    llm.offers = JSON.stringify({ skip: true, why });
    const { id } = preOfferSequence();
    await deriveSequenceOffer({ prospectId: id, playName: PLAY });
    enrollInCadence({ prospectId: id, playName: PLAY, offer: { ...good } as never });
    expect(sequenceOfferRecord({ prospectId: id, playName: PLAY })).toMatchObject({
      offer: { offer: good.offer },
      introCarriedOffer: true,
      skip: null,
    });
  });
});

describe("weak-fit sequence offers", () => {
  const weakOffer = {
    ...good,
    offer: "get every depot's vans washed before the morning run",
    level: "researched" as const,
    relevance: "weak" as const,
    relevanceWhy: "would fit any trade business",
    version: "offer-v6",
    inputHash: "h",
    derivedAt: "",
  };

  it("a weak one written for the sequence earlier is written again at the next preview", async () => {
    const { id } = preOfferSequence();
    const record = sequenceOfferRecord({ prospectId: id, playName: PLAY });
    expect(writeSequenceOffer({ record, offer: weakOffer, offerCandidates: [weakOffer] })).toBe(
      true,
    );
    const out = await preview(id);
    expect(out.flags).toEqual([]);
    expect(llm.inputs.get("prospect-offer")).toHaveLength(1);
    expect(out.body.startsWith(`I can ${good.offer}`)).toBe(true);
    expect(cadenceOffer(id)).toMatchObject({
      offer: { offer: good.offer, relevance: "relevant" },
      candidates: [{ relevance: "relevant" }, { relevance: "relevant" }],
    });
  });

  it("a weak one nothing replaces is deleted, the step held no-offer with the skip", async () => {
    const { id } = preOfferSequence();
    const record = sequenceOfferRecord({ prospectId: id, playName: PLAY });
    writeSequenceOffer({ record, offer: weakOffer, offerCandidates: [weakOffer] });
    llm.judge = "weak";
    const held = await preview(id);
    expect(held).toMatchObject({ subject: "", body: "", flags: ["no-offer"] });
    expect(cadenceOffer(id)).toMatchObject({
      offer: null,
      candidates: [],
      skip: { why: "no offer passed the relevance check after 3 rewrites" },
    });
    expect(sequenceOfferRecord({ prospectId: id, playName: PLAY })).toMatchObject({
      offer: null,
      offerCandidates: [],
    });
  });

  it("one the founder approved stands, and the follow-up is not held", async () => {
    const { id } = preOfferSequence();
    const record = sequenceOfferRecord({ prospectId: id, playName: PLAY });
    writeSequenceOffer({
      record,
      offer: { ...weakOffer, weakApprovedAt: "2026-10-21T00:00:00Z" },
      offerCandidates: [weakOffer],
    });
    const out = await preview(id);
    expect(out.flags).toEqual([]);
    expect(llm.inputs.get("prospect-offer")).toBeUndefined();
    expect(out.body.startsWith(`I can ${weakOffer.offer}`)).toBe(true);
  });

  it("never hold a follow-up for the offer the intro already sent", async () => {
    const { id } = preOfferSequence({ intro: { ...good, relevance: "weak" } });
    expect(sequenceOfferRecord({ prospectId: id, playName: PLAY })).toMatchObject({
      introCarriedOffer: true,
      offer: { offer: good.offer, relevance: "weak" },
    });
    expect((await preview(id)).flags).toEqual([]);
  });
});

describe("follow-up lints at preview", () => {
  it("flag a follow-up that does not open on its offer, or is too thin to carry it", async () => {
    // The production breakup body: "If it's not the right time, a one-word no helps too."
    llm.dropOffer = true;
    const { id } = preOfferSequence({ intro: { offer: good.offer, steps: good.steps } });
    const out = await preview(id);
    expect(out.flags).toEqual(expect.arrayContaining(["opens-without-offer", "thin-body"]));
    // One repair round was asked for both before the draft was held.
    const repair = llm.inputs.get("seq-followup")!.at(-1)!;
    expect(repair).toContain("thin-body");
    expect(repair).toContain("opens-without-offer");
  });
});

describe("sequence offers written under an older setup", () => {
  /** A sequence carrying an offer written for it now, with `over` laid on it as stored. */
  async function derivedSequence(over: Record<string, unknown> = {}): Promise<number> {
    const { id } = preOfferSequence();
    const out = await deriveSequenceOffer({ prospectId: id, playName: PLAY });
    if (out.status !== "stored") throw new Error("expected an offer written for the sequence");
    if (Object.keys(over).length > 0) {
      const record = sequenceOfferRecord({ prospectId: id, playName: PLAY });
      writeSequenceOffer({ record, offer: { ...out.offer, ...over } });
    }
    llm.inputs = new Map();
    llm.offers = JSON.stringify({ offers: [second] });
    return id;
  }
  const storePreview = (id: number) =>
    ledger.setCadenceDraft({
      prospectId: id,
      playName: PLAY,
      draft: {
        subject: "s",
        body: "restates the old offer",
        flags: [],
        payload: { kind: "email" },
      },
    });

  it("one written for the sequence stands while the setup is unchanged", async () => {
    const id = await derivedSequence();
    const again = await deriveSequenceOffer({ prospectId: id, playName: PLAY });
    expect(again.status).toBe("existing");
    expect(llm.inputs.get("prospect-offer")).toBeUndefined();
  });

  it("one of an older prompt version is written again, and its preview dropped", async () => {
    const id = await derivedSequence({ version: "offer-v1" });
    storePreview(id);
    const out = await deriveSequenceOffer({ prospectId: id, playName: PLAY });
    expect(out).toMatchObject({
      status: "stored",
      refreshed: true,
      offer: { offer: second.offer },
    });
    expect(llm.inputs.get("prospect-offer")).toHaveLength(1);
    expect(cadenceOffer(id)).toMatchObject({ offer: { offer: second.offer }, origin: "derived" });
    expect(ledger.getCadenceDraft({ prospectId: id, playName: PLAY })).toBeNull();
  });

  it("is written again when the exclusions change, and stands once written under them", async () => {
    const id = await derivedSequence();
    cfg["offerExclusions"] = ["a fictional kind of goal"];
    const out = await deriveSequenceOffer({ prospectId: id, playName: PLAY });
    expect(out).toMatchObject({
      status: "stored",
      refreshed: true,
      offer: { offer: second.offer },
    });
    // The writer and the judge were told the exclusion.
    expect(llm.inputs.get("prospect-offer")![0]).toContain("a fictional kind of goal");
    const again = await deriveSequenceOffer({ prospectId: id, playName: PLAY });
    expect(again.status).toBe("existing");
  });

  it("one from before the exclusions stamp reads as written under none", async () => {
    const id = await derivedSequence({ exclusionsHash: undefined });
    const record = sequenceOfferRecord({ prospectId: id, playName: PLAY });
    expect(record.offer?.exclusionsHash).toBeUndefined();
    expect((await deriveSequenceOffer({ prospectId: id, playName: PLAY })).status).toBe("existing");
    cfg["offerExclusions"] = ["a fictional kind of goal"];
    expect(await deriveSequenceOffer({ prospectId: id, playName: PLAY })).toMatchObject({
      status: "stored",
      refreshed: true,
    });
  });

  it("is written again when the product brief changes", async () => {
    const id = await derivedSequence();
    const brief = cfg["productBrief"];
    cfg["productBrief"] = `${String(brief)} It also sends invoices.`;
    try {
      expect(await deriveSequenceOffer({ prospectId: id, playName: PLAY })).toMatchObject({
        status: "stored",
        refreshed: true,
      });
    } finally {
      cfg["productBrief"] = brief;
    }
  });

  it("keeps the founder's own, an approved one and the first email's, whatever the setup", async () => {
    const old = { version: "offer-v1", exclusionsHash: "0ld" };
    const own = await derivedSequence({ ...old, editedBy: "founder" });
    const approved = await derivedSequence({ ...old, weakApprovedAt: "2026-10-21T00:00:00Z" });
    const { id: intro } = preOfferSequence({ intro: { ...good, ...old, inputHash: "h" } });
    cfg["offerExclusions"] = ["a fictional kind of goal"];
    llm.inputs = new Map();
    for (const id of [own, approved, intro]) {
      storePreview(id);
      expect((await deriveSequenceOffer({ prospectId: id, playName: PLAY })).status).toBe(
        "existing",
      );
      expect(ledger.getCadenceDraft({ prospectId: id, playName: PLAY })).not.toBeNull();
    }
    expect(llm.inputs.get("prospect-offer")).toBeUndefined();
  });

  it("when no new offer passes, gives way to the skip: the step is held no-offer", async () => {
    const id = await derivedSequence({ version: "offer-v1" });
    llm.judge = "weak";
    const held = await preview(id);
    expect(held).toMatchObject({ subject: "", body: "", flags: ["no-offer"] });
    expect(cadenceOffer(id)).toMatchObject({ offer: null, candidates: [], skip: {} });
  });

  it("is never restated unattended: the runner leaves the step due for a preview", async () => {
    const id = await derivedSequence({ version: "offer-v1" });
    const out = await runCadenceStepForProspect({ prospectId: id, playName: PLAY, dryRun: true });
    expect(out).toMatchObject({
      action: "skipped",
      note: "held: offer-stale — preview it on /cadences",
    });
    expect(llm.inputs.get("prospect-offer")).toBeUndefined();
  });
});

// The LinkedIn close after an emailed sequence makes an offer the emails did
// not: the next one the judge passed, or one written around all of them.
describe("the close offer", () => {
  const third = {
    ...good,
    offer: "get every leeds quote request answered with a booked slot inside the hour",
    return: "quote requests that go cold before anyone calls back, counted per week",
  };

  /** A sequence whose offer (good) was written for it, with `second` ranked behind it. */
  async function offered(): Promise<number> {
    const { id } = preOfferSequence();
    const out = await deriveSequenceOffer({ prospectId: id, playName: PLAY });
    if (out.status !== "stored") throw new Error("expected an offer written for the sequence");
    llm.inputs = new Map();
    return id;
  }
  const record = (id: number) => sequenceOfferRecord({ prospectId: id, playName: PLAY });

  it("picks the next relevant offer, stores it as the close, and leaves the active offer", async () => {
    const id = await offered();
    const out = await ensureCloseOffer({ prospectId: id, playName: PLAY });
    expect(out).toMatchObject({ status: "picked", offer: { offer: second.offer } });
    expect(llm.inputs.get("prospect-offer")).toBeUndefined();
    const stored = cadenceOffer(id)!;
    expect(stored["offer"]).toMatchObject({ offer: good.offer });
    expect(stored["close"]).toMatchObject({ offer: second.offer });
    expect(record(id).closeOffer).toMatchObject({ offer: second.offer });
  });

  it("never picks the active offer, a weak one, or one written under older exclusions", async () => {
    const id = await offered();
    const r = record(id);
    const active = r.offerCandidates[0]!;
    const weak = { ...r.offerCandidates[1]!, relevance: "weak" as const };
    expect(pickCloseOffer({ ...r, offerCandidates: [active, weak] }, cfg)).toBeNull();
    expect(pickCloseOffer(r, { offerExclusions: ["a fictional kind of goal"] })).toBeNull();
    // The founder's own stands whatever its label.
    const own = { ...weak, editedBy: "founder" as const };
    expect(pickCloseOffer({ ...r, offerCandidates: [active, own] }, cfg)?.offer).toBe(second.offer);
    // One written before today's commitment, or under another, is written again; the founder's own stays.
    const promise = { ...cfg, commitment: "If it is late, you don't pay." };
    const stamped = { ...r.offerCandidates[1]!, commitmentHash: commitmentHash(promise)! };
    expect(pickCloseOffer(r, promise)).toBeNull();
    expect(pickCloseOffer({ ...r, offerCandidates: [active, stamped] }, promise)).toBe(stamped);
    expect(pickCloseOffer({ ...r, offerCandidates: [active, stamped] }, cfg)).toBeNull();
    expect(pickCloseOffer({ ...r, offerCandidates: [active, own] }, promise)).not.toBeNull();
  });

  it("with none to pick, writes one around every offer already made and the thread", async () => {
    const id = await offered();
    const r = record(id);
    writeSequenceOffer({
      record: r,
      offer: r.offer as never,
      offerCandidates: [r.offerCandidates[0]!, { ...r.offerCandidates[1]!, relevance: "weak" }],
    });
    llm.offers = JSON.stringify({ offers: [third] });
    const out = await ensureCloseOffer({ prospectId: id, playName: PLAY });
    expect(out).toMatchObject({ status: "written", offer: { offer: third.offer } });
    const writer = llm.inputs.get("prospect-offer")![0]!;
    expect(writer).toContain("ALREADY OFFERED:");
    expect(writer).toContain(good.offer);
    expect(writer).toContain(second.offer);
    expect(writer).toContain(INTRO_BODY);
    const stored = cadenceOffer(id)!;
    expect(stored["offer"]).toMatchObject({ offer: good.offer });
    expect((stored["candidates"] as unknown[]).length).toBe(2);
    expect(stored["close"]).toMatchObject({ offer: third.offer });
    // Read back, not written again.
    llm.inputs = new Map();
    expect(await ensureCloseOffer({ prospectId: id, playName: PLAY })).toMatchObject({
      status: "picked",
      offer: { offer: third.offer },
    });
    expect(llm.inputs.get("prospect-offer")).toBeUndefined();
  });

  it("keeps that none passed, and asks again only once the product brief changes", async () => {
    const id = await offered();
    const r = record(id);
    writeSequenceOffer({ record: r, offer: r.offer as never, offerCandidates: [] });
    llm.judge = "weak";
    llm.offers = JSON.stringify({ offers: [third] });
    expect(await ensureCloseOffer({ prospectId: id, playName: PLAY })).toMatchObject({
      status: "none",
      reason: "skipped",
    });
    expect(cadenceOffer(id)!["closeSkip"]).toMatchObject({ productHash: expect.any(String) });
    const asked = llm.inputs.get("prospect-offer")!.length;
    await ensureCloseOffer({ prospectId: id, playName: PLAY });
    expect(llm.inputs.get("prospect-offer")!.length).toBe(asked);

    const brief = cfg["productBrief"];
    cfg["productBrief"] = `${String(brief)} It also answers quote requests.`;
    try {
      llm.judge = "relevant";
      expect(await ensureCloseOffer({ prospectId: id, playName: PLAY })).toMatchObject({
        status: "written",
      });
      expect(cadenceOffer(id)).not.toHaveProperty("closeSkip");
    } finally {
      cfg["productBrief"] = brief;
    }
  });

  it("a new active offer keeps the close, unless it is the close's own text", async () => {
    const id = await offered();
    await ensureCloseOffer({ prospectId: id, playName: PLAY });
    const r = record(id);
    writeSequenceOffer({ record: r, offer: { ...r.offer!, offer: third.offer } as never });
    expect(cadenceOffer(id)!["close"]).toMatchObject({ offer: second.offer });
    writeSequenceOffer({ record: r, offer: r.closeOffer as never });
    expect(cadenceOffer(id)).not.toHaveProperty("close");
  });

  it("never picks a ranked offer an earlier email already carried", async () => {
    const id = await offered();
    const r = record(id);
    const thread = [{ subject: "leeds", body: `I can ${second.offer}, start to finish.` }];
    expect(pickCloseOffer(r, cfg, thread)).toBeNull();
    expect(pickCloseOffer(r, cfg, [])?.offer).toBe(second.offer);
  });

  it("refuses a close chosen against an active offer that changed meanwhile", async () => {
    const id = await offered();
    const r = record(id);
    const close = r.offerCandidates[1] as unknown as Record<string, unknown>;
    const write = (activeOffer: string) =>
      ledger.setCadenceCloseOffer({ prospectId: id, playName: PLAY, activeOffer, close });
    expect(write("an offer since replaced")).toBe(false);
    expect(cadenceOffer(id)).not.toHaveProperty("close");
    expect(write(good.offer)).toBe(true);
    expect(cadenceOffer(id)!["close"]).toMatchObject({ offer: second.offer });
  });
});

describe("messageOpening on an email follow-up", () => {
  const lead = "I'd bet same-day jobs get turned away at a depot with no crew free.";

  it("unset: no OPENING line, and a problem line before the offer is flagged", async () => {
    const { id } = preOfferSequence();
    llm.lead = lead;
    const out = await preview(id);
    expect(llm.inputs.get("seq-followup")![0]).not.toContain("OPENING:");
    expect(out.flags).toContain("opens-without-offer");
  });

  it("problem: the input carries OPENING: problem, and one problem line before the offer passes", async () => {
    cfg["messageOpening"] = "problem";
    const { id } = preOfferSequence();
    llm.lead = lead;
    const out = await preview(id);
    expect(llm.inputs.get("seq-followup")![0]).toContain("\nOPENING: problem\n");
    expect(out.body.startsWith(lead)).toBe(true);
    expect(out.flags).toEqual([]);
  });
  it("mixed: each prospect's follow-up asks for the shape assigned to its step", async () => {
    cfg["messageOpening"] = "mixed";
    const { openingLine, openingShapeFor } = await import("../src/_opening.ts");
    const seen = new Set<string>();
    for (let i = 0; i < 8; i++) {
      llm.inputs = new Map();
      const { id } = preOfferSequence();
      await preview(id);
      const input = llm.inputs.get("seq-followup")![0]!;
      const email = ledger.getProspectById(id)!.email!;
      const expected = openingLine(openingShapeFor(cfg, email, 1));
      const found = input.match(/\nOPENING: \w+\n/)?.[0]?.trim() ?? null;
      expect(found).toBe(expected);
      seen.add(String(found));
    }
    expect(seen.size).toBeGreaterThan(1);
  });

  it("mixed: the rotation counts emails, so a call between two emails does not move it", async () => {
    const { priorEmailCount } = await import("../src/_cadence.ts");
    const { id } = preOfferSequence();
    const prospect = ledger.getProspectById(id)!;
    expect(priorEmailCount({ prospect, stepIndex: 1 }, PLAY)).toBe(1);
    ledger.recordSequenceEvent({
      prospectId: id,
      playName: PLAY,
      stepIndex: 1,
      channel: "call",
      status: "sent",
    });
    expect(priorEmailCount({ prospect, stepIndex: 2 }, PLAY)).toBe(1);
    ledger.recordSequenceEvent({
      prospectId: id,
      playName: PLAY,
      stepIndex: 2,
      channel: "email",
      status: "sent",
      metadata: { subject: "s", body: "b" },
    });
    expect(priorEmailCount({ prospect, stepIndex: 3 }, PLAY)).toBe(2);
  });
});
