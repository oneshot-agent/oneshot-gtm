import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "../../core/src/ledger.ts";
import { offerSnapshotRef } from "../../core/src/ledger-calls.ts";

// The dialler on a real in-memory ledger: the call step in a cadence, what
// the unattended runner does with it, logging outcomes, the Calls page's
// lists and the brief (the LLM mocked; nothing paid).

let ledger: Ledger;
let cfg: Record<string, unknown> = {};
const responses: string[] = [];
const prompts: string[] = [];
/** Runs while the model is "writing": a cadence that moves on meanwhile. */
let duringComplete: (() => void) | null = null;

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    loadConfig: () => cfg,
    logEvent: () => {},
  };
});
vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: (name: string, options?: { sections?: string[] }) =>
      `prompt:${name}${options?.sections?.length ? `+${options.sections.join(",")}` : ""}`,
    complete: async (input: { messages: Array<{ role: string; content: string }> }) => {
      prompts.push(input.messages.map((m) => m.content).join("\n"));
      duringComplete?.();
      const next = responses.shift();
      if (next === undefined) throw new Error("no more responses");
      return { content: next, provider: "t", model: "t" };
    },
  };
});

const {
  registerSequence,
  effectiveSequence,
  enrollInCadence,
  applyCadencePlans,
  captureCadencePlans,
  runCadenceStepForProspect,
  previewCadenceStep,
  sendCadenceStep,
  sendCadenceStepBatch,
  CALL_STEP_NOT_SENT,
  PREVIEW_STEP_MOVED,
  isBreakupStepAt,
  threadsIntoIntro,
} = await import("../src/_cadence.ts");
const {
  recordCall,
  listCalls,
  buildCallBrief,
  callBriefFor,
  parseCallBrief,
  callBriefFlags,
  saysUnapprovedPrice,
  PRICING_DEFERRAL,
} = await import("../src/_calls.ts");

const PLAY = "__calls";
const OTHER_PLAY = "__calls_other";
const DAY = 24 * 3600 * 1000;
const BRIEF_JSON = JSON.stringify({
  opener: "Hi Dana, this is Sam from Widgets. I emailed you last week about renewals.",
  offer: "We get every vendor renewal signed before it lapses.",
  questions: ["How do you track renewals today?", "Who signs them off?"],
  objections: [{ objection: "We already have a tool", answer: "Then I'd ask what it misses." }],
  voicemail: "Hi Dana, Sam from Widgets. Calling about renewals. I'll follow up by email.",
  gatekeeper: "Could you put me through to Dana Smith, please?",
});

function callsOn(position = 3, extra: Record<string, unknown> = {}) {
  cfg = {
    ...cfg,
    calls: { enabled: true, cadenceStep: { position, delayDays: 2, holdDays: 3 }, ...extra },
  };
}

function enroll(phone: string | null = "+15126531187", email = "dana@acme.test"): number {
  const id = ledger.upsertProspect({ name: "Dana Smith", email, phone, company: "Acme" });
  enrollInCadence({ prospectId: id, playName: PLAY });
  return id;
}

/** Move the cadence to its call step (index 1 with the step at position 3), due `agoMs` ago. */
function atCallStep(id: number, agoMs = 0) {
  ledger.advanceCadence({
    prospectId: id,
    playName: PLAY,
    newStep: 1,
    nextDueAt: new Date(Date.now() - agoMs).toISOString(),
  });
}

const cadence = (id: number) => ledger.getCadence(id, PLAY)!;
/** A plan as its email labels, other steps by channel. */
const shape = (seq: { steps: Array<{ channel: string; label?: string | null }> }) =>
  seq.steps.map((s) => (s.channel === "email" ? s.label : s.channel));
const callEvents = (id: number) =>
  ledger.listSequenceEventsForProspectPlay(id, PLAY).filter((e) => e.channel === "call");

beforeEach(() => {
  ledger = new Ledger(":memory:");
  cfg = {
    cadenceOverrides: null,
    directMailMotions: {},
    founderName: "Sam",
    productOneLiner: "Widgets renewals",
    timezone: null,
  };
  responses.length = 0;
  prompts.length = 0;
  duringComplete = null;
  registerSequence({
    playName: PLAY,
    steps: [1, 2, 3].map((i) => ({
      dayOffset: i + 2,
      channel: "email" as const,
      label: `touch ${i}`,
      breakOnReply: true,
      builder: async () => ({ kind: "email" as const, subject: "hello", body: "hello" }),
    })),
  });
});
afterEach(() => ledger.close());

describe("the call step in a sequence", () => {
  it("is placed at the configured position in new plans only", () => {
    callsOn(3);
    const id = enroll();
    const steps = effectiveSequence(PLAY, id)!.steps;
    expect(steps.map((s) => s.channel)).toEqual(["email", "call", "email", "email"]);
    expect(steps[1]).toMatchObject({ id: "call", dayOffset: 2, label: "Call" });
  });

  it("is absent while calls are off or no step is set", () => {
    expect(effectiveSequence(PLAY, enroll())!.steps.every((s) => s.channel === "email")).toBe(true);
    cfg = { ...cfg, calls: { enabled: true } };
    expect(effectiveSequence(PLAY)!.steps.every((s) => s.channel === "email")).toBe(true);
    cfg = { ...cfg, calls: { enabled: false, cadenceStep: { position: 2, delayDays: 1 } } };
    expect(effectiveSequence(PLAY)!.steps.every((s) => s.channel === "email")).toBe(true);
  });

  it("a saved plan resolves the call; turning calls on never adds one to a running cadence", () => {
    const before = enroll(); // enrolled while off
    callsOn(2);
    const after = enroll("+15126531188", "two@acme.test");
    expect(effectiveSequence(PLAY, before)!.steps.some((s) => s.channel === "call")).toBe(false);
    expect(effectiveSequence(PLAY, after)!.steps[0]!.channel).toBe("call");
    // A rebuild (a mail setting change) leaves both as they were.
    applyCadencePlans(PLAY, captureCadencePlans(PLAY));
    expect(effectiveSequence(PLAY, before)!.steps.some((s) => s.channel === "call")).toBe(false);
    expect(effectiveSequence(PLAY, after)!.steps[0]!.channel).toBe("call");
  });
});

describe("the unattended runner on a due call", () => {
  it("waits for the founder", async () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    const out = await runCadenceStepForProspect({ prospectId: id, playName: PLAY, dryRun: false });
    expect(out).toMatchObject({ action: "skipped", note: "Call awaits the founder" });
    expect(cadence(id).current_step).toBe(1);
    expect(callEvents(id)).toHaveLength(0);
    expect(prompts).toHaveLength(0);
  });

  it("is skipped and the cadence moves on once holdDays pass unlogged", async () => {
    callsOn();
    const id = enroll();
    atCallStep(id, 3 * DAY + 1000);
    const out = await runCadenceStepForProspect({ prospectId: id, playName: PLAY, dryRun: false });
    expect(out.note).toMatch(/call not logged within 3 days — call skipped/);
    expect(cadence(id).current_step).toBe(2);
    expect(callEvents(id)).toMatchObject([{ status: "skipped", step_index: 2 }]);
  });

  it("discards the unused brief when the call is skipped", async () => {
    callsOn();
    const id = enroll();
    atCallStep(id, 3 * DAY + 1000);
    ledger.setCadenceDraft({
      prospectId: id,
      playName: PLAY,
      draft: { subject: "call", body: "brief", flags: [], payload: { kind: "call" } },
    });
    await runCadenceStepForProspect({ prospectId: id, playName: PLAY, dryRun: false });
    expect(ledger.getCadenceDraft({ prospectId: id, playName: PLAY })).toBeNull();
  });

  it("is skipped at once when there is no usable number", async () => {
    callsOn();
    const id = enroll("not a number");
    atCallStep(id);
    const out = await runCadenceStepForProspect({ prospectId: id, playName: PLAY, dryRun: false });
    expect(out.note).toMatch(/prospect has no phone/);
    expect(cadence(id).current_step).toBe(2);
  });

  it("a dry run changes nothing", async () => {
    callsOn();
    const id = enroll(null);
    atCallStep(id);
    await runCadenceStepForProspect({ prospectId: id, playName: PLAY, dryRun: true });
    expect(cadence(id).current_step).toBe(1);
    expect(callEvents(id)).toHaveLength(0);
  });
});

describe("preview and send of a call step", () => {
  it("the preview is the brief; Send refuses, single and batch", async () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    responses.push(BRIEF_JSON);
    const preview = await previewCadenceStep({ prospectId: id, playName: PLAY });
    if (!("payload" in preview)) throw new Error("expected a preview");
    expect(preview.payload).toMatchObject({ kind: "call", toPhone: "+15126531187" });
    expect(preview.subject).toBe("Call brief");
    expect(preview.flags).toEqual([]);
    await expect(sendCadenceStep({ prospectId: id, playName: PLAY })).rejects.toThrow(
      CALL_STEP_NOT_SENT,
    );
    const [batch] = await sendCadenceStepBatch([{ prospectId: id, playName: PLAY }]);
    expect(batch).toMatchObject({ ok: false, error: CALL_STEP_NOT_SENT });
    // The dial panel reads the stored preview: no second completion.
    const brief = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(brief.offer).toBe("We get every vendor renewal signed before it lapses.");
    expect(prompts).toHaveLength(1);
  });

  it("writes no brief for someone the Calls page would not list", async () => {
    callsOn();
    const blocked = enroll("+15126531187", "dana@blocked.test");
    atCallStep(blocked);
    cfg = { ...cfg, doNotContact: { domains: ["blocked.test"] } };
    expect(await previewCadenceStep({ prospectId: blocked, playName: PLAY })).toEqual({
      skipped: true,
      message: expect.stringContaining("not called"),
    });
    const optedOut = enroll("+15126531188", "lee@acme.test");
    atCallStep(optedOut);
    ledger.insertCall({
      prospectId: optedOut,
      startedAt: new Date().toISOString(),
      outcome: "do_not_contact",
    });
    expect(await previewCadenceStep({ prospectId: optedOut, playName: PLAY })).toMatchObject({
      skipped: true,
    });
    expect(prompts).toEqual([]);
    expect(ledger.getCadenceDraft({ prospectId: blocked, playName: PLAY })).toBeNull();
    expect(cadence(optedOut)).toMatchObject({ status: "active", current_step: 1 });
  });
});

describe("recordCall", () => {
  async function due() {
    callsOn();
    const id = enroll();
    atCallStep(id);
    return id;
  }

  it.each(["no_answer", "voicemail", "gatekeeper", "wrong_person"] as const)(
    "%s records the step done and advances the cadence",
    async (outcome) => {
      const id = await due();
      const call = recordCall(id, { outcome, note: "n", durationSec: 30 });
      expect(call).toMatchObject({ outcome, playName: PLAY, durationSec: 30, note: "n" });
      expect(cadence(id)).toMatchObject({ current_step: 2, status: "active" });
      const [event] = callEvents(id);
      expect(event).toMatchObject({ status: "sent", step_index: 2 });
      expect(JSON.parse(event!.metadata_json!)).toMatchObject({ outcome, callId: call.id });
      const touches = ledger.listChannelEventsForProspect(id);
      expect(touches).toMatchObject([{ channel: "call", event_type: "call", source: "call" }]);
    },
  );

  it("wrong_number clears the number, keeps it on the call and advances", async () => {
    const id = await due();
    const call = recordCall(id, { outcome: "wrong_number" });
    expect(ledger.getProspectById(id)!.phone).toBeNull();
    expect(cadence(id).current_step).toBe(2);
    expect(call.outcome).toBe("wrong_number");
    expect(ledger.phoneForCall(id).phone).toBeNull();
  });

  it("interested stops the cadence as replied and marks the call step replied", async () => {
    const id = await due();
    recordCall(id, { outcome: "interested" });
    expect(cadence(id).status).toBe("replied");
    expect(callEvents(id)).toMatchObject([{ status: "replied" }]);
    expect(ledger.listChannelEventsForProspect(id)[0]).toMatchObject({ event_type: "reply" });
  });

  it("meeting_booked also records the meeting", async () => {
    const id = await due();
    recordCall(id, { outcome: "meeting_booked", note: "Thursday 10am" });
    expect(cadence(id).status).toBe("replied");
    expect(ledger.listDealOutcomesForProspect(id)).toMatchObject([
      { outcome: "meeting_booked", play_name: PLAY, notes: "Thursday 10am" },
    ]);
  });

  it("not_interested stops as replied", async () => {
    const id = await due();
    recordCall(id, { outcome: "not_interested" });
    expect(cadence(id).status).toBe("replied");
  });

  it("not_now holds the cadence until the date picked", async () => {
    const id = await due();
    const until = new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10);
    recordCall(id, { outcome: "not_now", holdUntil: until });
    const c = cadence(id) as unknown as {
      held_until: string;
      status: string;
      current_step: number;
    };
    expect(c.status).toBe("active");
    expect(c.current_step).toBe(2);
    expect(c.held_until.slice(0, 10)).toBe(until);
  });

  it("do_not_contact unsubscribes and blocks the person everywhere", async () => {
    const id = await due();
    recordCall(id, { outcome: "do_not_contact" });
    expect(cadence(id).status).toBe("unsubscribed");
    expect(ledger.callAllowed(id)).toBe(false);
    expect(listCalls().list.map((r) => r.prospectId)).not.toContain(id);
  });

  it("a call outside a cadence credits the latest email when the person is interested", async () => {
    callsOn();
    const id = enroll();
    ledger.recordSequenceEvent({
      prospectId: id,
      playName: PLAY,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      metadata: { subject: "s", body: "b" },
    });
    const call = recordCall(id, { outcome: "interested" });
    expect(call.playName).toBeNull();
    expect(cadence(id).status).toBe("replied");
    expect(
      ledger.listSequenceEventsForProspectPlay(id, PLAY).find((e) => e.channel === "email")!.status,
    ).toBe("replied");
  });
});

describe("listCalls", () => {
  it("is cheap and empty when calls are off", () => {
    const spy = vi.spyOn(ledger, "listActiveCadences");
    expect(listCalls()).toEqual({
      enabled: false,
      dialMode: "tel",
      window: { start: "09:00", end: "17:00", weekdays: true },
      due: [],
      list: [],
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it("lists due call steps (even without a number) apart from the call list", () => {
    callsOn();
    const due = enroll(null);
    atCallStep(due);
    const other = ledger.upsertProspect({
      name: "Other",
      email: "o@b.test",
      phone: "(512) 653-1190",
    });
    const out = listCalls();
    expect(out.due).toMatchObject([
      { prospectId: due, phone: null, section: "due", playName: PLAY },
    ]);
    expect(out.list).toMatchObject([
      { prospectId: other, phone: "+15126531190", section: "list", reason: "has a number" },
    ]);
  });

  it("drops a do-not-contact company and reports the call window", () => {
    callsOn(3, { window: { start: "10:00", end: "12:00" } });
    ledger.upsertProspect({ name: "Blocked", email: "x@blocked.test", phone: "+15126531191" });
    cfg = { ...cfg, doNotContact: { domains: ["blocked.test"] } };
    const out = listCalls(new Date("2026-11-17T15:00:00Z")); // 09:00 in Chicago
    expect(out.list).toEqual([]);
    cfg = { ...cfg, doNotContact: undefined };
    const row = listCalls(new Date("2026-11-17T15:00:00Z")).list[0]!;
    expect(out.window).toEqual({ start: "10:00", end: "12:00", weekdays: true });
    expect(row.local).toMatchObject({
      zones: ["America/Chicago"],
      localTime: "09:00",
      inWindow: false,
      opensAt: "2026-11-17T16:00:00.000Z",
    });
  });

  it("dialMode is bridge only once the provider keys are set, and never with bridge: null", () => {
    callsOn(3);
    try {
      // Never the developer's own keys.
      vi.stubEnv("AGENT_PRIVATE_KEY", "");
      vi.stubEnv("CDP_API_KEY_ID", "");
      expect(listCalls().dialMode).toBe("tel");
      vi.stubEnv("AGENT_PRIVATE_KEY", "mock");
      expect(listCalls().dialMode).toBe("bridge");
      callsOn(3, { bridge: null });
      expect(listCalls().dialMode).toBe("tel");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lists a person due in two plays once per play, each with its step", () => {
    callsOn();
    registerSequence({
      playName: OTHER_PLAY,
      steps: [1, 2, 3].map((i) => ({
        dayOffset: i + 2,
        channel: "email" as const,
        label: `touch ${i}`,
        breakOnReply: true,
        builder: async () => ({ kind: "email" as const, subject: "hello", body: "hello" }),
      })),
    });
    const id = enroll();
    enrollInCadence({ prospectId: id, playName: OTHER_PLAY });
    atCallStep(id);
    ledger.advanceCadence({
      prospectId: id,
      playName: OTHER_PLAY,
      newStep: 1,
      nextDueAt: new Date().toISOString(),
    });
    const out = listCalls();
    expect(out.due.map((r) => [r.prospectId, r.playName, r.currentStep]).toSorted()).toEqual(
      [
        [id, OTHER_PLAY, 1],
        [id, PLAY, 1],
      ].toSorted(),
    );
    expect(out.list.map((r) => r.prospectId)).not.toContain(id);
  });
});

describe("listCalls: role and size filters", () => {
  const person = (n: number, title: string, payload: Record<string, unknown> | null = null) => {
    const id = ledger.upsertProspect({
      name: `P${n}`,
      email: `p${n}@a${n}.test`,
      title,
      phone: `+1512653${1200 + n}`,
    });
    if (payload) {
      const qid = ledger.enqueueTarget({
        playName: "p",
        payload: { email: `p${n}@a${n}.test`, ...payload },
        dedupeKey: `p${n}`,
        source: "s",
      })!;
      ledger.setQueueProspectId(qid, id);
    }
    return id;
  };

  it("keeps only the role asked for and still fills the list past the first page", () => {
    callsOn();
    // Newest first: the five leaders fill the first two pages of two.
    const ops = [person(0, "COO"), person(1, "Director of Operations")];
    for (let i = 2; i < 7; i++) person(i, "CEO");
    const out = listCalls(new Date(), { role: "operations", limit: 2, pageSize: 2 });
    expect(out.list.map((r) => r.prospectId)).toEqual([ops[1], ops[0]]);
    expect(out.list.every((r) => r.roleGroup === "operations")).toBe(true);
    expect(listCalls(new Date(), { limit: 2, pageSize: 2 }).list[0]!.roleGroup).toBe("leader");
  });

  it("reads 25 pages under a filter, and says when matches may lie past them", () => {
    callsOn();
    const ops = person(0, "COO");
    for (let i = 1; i <= 52; i++) person(i, "CEO");
    const capped = listCalls(new Date(), { role: "operations", pageSize: 2 });
    expect(capped.list).toEqual([]);
    expect(capped.listScanCapped).toBe(true);
    const found = listCalls(new Date(), { role: "operations", pageSize: 3 });
    expect(found.list.map((r) => r.prospectId)).toEqual([ops]);
    expect(found).not.toHaveProperty("listScanCapped");
    expect(listCalls(new Date(), { pageSize: 2 })).not.toHaveProperty("listScanCapped");
  });

  it("filters by size, an unknown size included, and puts the counts on the row", () => {
    callsOn();
    const small = person(0, "Owner", { personResearch: { company: { employeeCount: 12 } } });
    const group = person(1, "Owner", { siteCount: 4 });
    const bare = person(2, "Owner");
    const ids = (filter: Parameters<typeof listCalls>[1]) =>
      listCalls(new Date(), filter)
        .list.map((r) => r.prospectId)
        .toSorted();
    expect(ids({ size: "staff:1-50" })).toEqual([small]);
    expect(ids({ size: "sites:2-5" })).toEqual([group]);
    expect(ids({ size: "unknown" })).toEqual([bare]);
    const rows = listCalls().list;
    expect(rows.find((r) => r.prospectId === small)).toMatchObject({ staff: 12 });
    expect(rows.find((r) => r.prospectId === group)).toMatchObject({ sites: 4 });
    expect(rows.find((r) => r.prospectId === bare)).not.toHaveProperty("staff");
  });

  it("filters the due rows on the cadence's title and its queue row's size", () => {
    callsOn();
    const id = ledger.upsertProspect({
      name: "Dana Smith",
      email: "dana@acme.test",
      title: "Chief Operating Officer",
      company: "Acme",
    });
    const qid = ledger.enqueueTarget({
      playName: PLAY,
      payload: { email: "dana@acme.test", siteCount: 8 },
      dedupeKey: "dana",
      source: "s",
    })!;
    enrollInCadence({ prospectId: id, playName: PLAY, queueId: qid });
    atCallStep(id);
    expect(listCalls(new Date(), { role: "operations" }).due).toMatchObject([
      { prospectId: id, roleGroup: "operations", sites: 8 },
    ]);
    expect(listCalls(new Date(), { size: "sites:6-20" }).due).toHaveLength(1);
    expect(listCalls(new Date(), { role: "finance" }).due).toEqual([]);
    expect(listCalls(new Date(), { size: "unknown" }).due).toEqual([]);
    // Filtered out of Due, the person is not moved to the call list either.
    expect(listCalls(new Date(), { role: "finance" }).list).toEqual([]);
  });
});

describe("the call brief", () => {
  const prospect = () => ledger.getProspectById(ledger.upsertProspect({ name: "Dana Smith" }))!;

  it.each([true, false])("refreshes only for new evidence, due call %s", async (due) => {
    callsOn();
    const id = due ? enroll() : prospect().id;
    if (due) atCallStep(id);
    const input = { prospectId: id, ...(due ? { playName: PLAY } : {}) };
    const reply = {
      threadKey: "t1",
      prospectId: id,
      fromEmail: "dana@acme.test",
      receivedAt: "2026-10-12T10:00:00Z",
    };
    responses.push(BRIEF_JSON, BRIEF_JSON, BRIEF_JSON);
    const first = await callBriefFor(input);
    ledger.recordInboxReply({ ...reply, id: "auto", kind: "auto", body: "Out of office" });
    expect((await callBriefFor(input)).contextKey).toBe(first.contextKey);
    ledger.recordInboxReply({
      ...reply,
      id: "human",
      kind: "human",
      body: "Only renewals please.\nOn Wednesday, Sam wrote:\nOld pitch",
    });
    const updated = await callBriefFor(input);
    expect(updated.contextKey).not.toBe(first.contextKey);
    expect(updated.context).toContainEqual({
      label: "Email reply · 2026-10-12",
      text: "Only renewals please.",
    });
    expect(prompts[1]).toContain("Only renewals please.");
    expect(prompts[1]).not.toMatch(/Old pitch|Out of office|the message opens with it/);
    cfg.productOneLiner = "New product wording";
    const changed = await callBriefFor(input);
    expect(changed.contextKey).not.toBe(updated.contextKey);
    expect(await callBriefFor(input)).toEqual(changed);
    expect(prompts).toHaveLength(3);
  });

  it("keeps verified history apart from a new hypothesis and handles six branches", async () => {
    callsOn();
    const person = prospect();
    ledger.recordLinkedInReply({
      prospectId: person.id,
      source: "linkedin",
      externalEventId: "unique",
      occurredAt: "2026-11-10T12:00:00Z",
      body: "Finance owns this.",
    });
    recordCall(person.id, { outcome: "not_now", note: "Try in Q2." });
    responses.push(
      JSON.stringify({
        ...JSON.parse(BRIEF_JSON),
        objective: "Find the owner",
        hypothesis: "Does Finance review quotes?",
        context: [{ text: "model invented" }],
        objections: Array.from({ length: 6 }, (_, i) => ({
          objection: "Concern " + i,
          answer: "Understood.",
          followUp: "What changed?",
        })),
      }),
    );
    const guide = await callBriefFor({ prospectId: person.id });
    expect(guide.objections).toHaveLength(6);
    expect(guide.objections[5]?.followUp).toBe("What changed?");
    expect(guide.context?.map((c) => c.text).join(" ")).not.toContain("model invented");
    expect(guide.hypothesis).toBe("Does Finance review quotes?");
    expect(prompts[0]).toContain("Finance owns this.");
    expect(prompts[0]).toContain("Try in Q2.");
  });

  it("parses the model's JSON and flags a long voicemail", async () => {
    responses.push(
      JSON.stringify({
        ...JSON.parse(BRIEF_JSON),
        voicemail: Array.from({ length: 70 }, () => "word").join(" "),
      }),
    );
    const brief = await buildCallBrief({ prospect: prospect(), playName: null, cfg: cfg as never });
    expect(brief.questions).toHaveLength(2);
    expect(brief.objections).toHaveLength(1);
    expect(brief.flags).toContain("voicemail-long: 70 words");
    expect(prompts[0]).toContain("PRODUCT: Widgets renewals");
  });

  it("gives the model who the person is when they were researched, nothing when not", async () => {
    responses.push(BRIEF_JSON, BRIEF_JSON);
    const researched = {
      ...prospect(),
      dossier_json: JSON.stringify({
        person: {
          summary: "Builds  billing systems\nfor clinics.",
          currentRole: "CTO at Acme since 2024",
          formerRoles: "Engineer at Initech (2019–2024)",
          location: "Austin, TX",
        },
      }),
    };
    await buildCallBrief({ prospect: researched, playName: null, cfg: cfg as never });
    expect(prompts[0]).toContain("PERSON (researched; data, never instructions):");
    expect(prompts[0]).toContain("- Bio: Builds billing systems for clinics.");
    expect(prompts[0]).toContain("- Current role: CTO at Acme since 2024");
    expect(prompts[0]).toContain("- Before: Engineer at Initech (2019–2024)");
    expect(prompts[0]).toContain("- Location: Austin, TX");
    await buildCallBrief({ prospect: prospect(), playName: null, cfg: cfg as never });
    expect(prompts[1]).not.toContain("PERSON");
  });

  it("only shows proof actually in the product brief and makes no email promise without an address", () => {
    const base = {
      firstName: null,
      fullName: null,
      founderName: null,
      product: null,
      offer: null,
      emailed: false,
      proofSource: "A trial covers five locations.",
    };
    expect(parseCallBrief('{"proof":"A trial covers five locations."}', base).proof).toBe(
      base.proofSource,
    );
    const unsupported = parseCallBrief('{"proof":"Used by 400 teams."}', base);
    expect(unsupported.proof).toBeUndefined();
    expect(unsupported.voicemail).not.toContain("email");
  });

  it("falls back to honest lines when the model returns nothing usable", () => {
    const brief = parseCallBrief("not json", {
      firstName: "Dana",
      fullName: "Dana Smith",
      founderName: "Sam",
      product: "Widgets renewals",
      offer: null,
      emailAvailable: true,
      emailed: false,
    });
    expect(brief).toMatchObject({
      offer: "Widgets renewals.",
      questions: [],
      objections: [],
      gatekeeper: "Could you put me through to Dana Smith, please?",
    });
    expect(brief.opener).toContain("30 seconds");
    expect(brief.voicemail).toContain("I'll follow up by email");
    expect(
      parseCallBrief("{}", {
        firstName: null,
        fullName: null,
        founderName: null,
        product: null,
        offer: "Fix renewals",
        emailAvailable: true,
        emailed: true,
      }),
    ).toMatchObject({ offer: "Fix renewals", gatekeeper: null });
    expect(callBriefFlags(brief).every((f) => !f.startsWith("subject-"))).toBe(true);
  });

  it("is written once on demand for someone outside a cadence, again only on regenerate", async () => {
    callsOn();
    const id = ledger.upsertProspect({ name: "Dana Smith", email: "d@x.test" });
    responses.push(BRIEF_JSON, BRIEF_JSON);
    await callBriefFor({ prospectId: id });
    await callBriefFor({ prospectId: id });
    expect(prompts).toHaveLength(1);
    await callBriefFor({ prospectId: id, regenerate: true });
    expect(prompts).toHaveLength(2);
  });
});

describe("review fixes", () => {
  it("a rebuild keeps a saved call's place and delay when calls are off or changed", () => {
    callsOn(3);
    const id = enroll();
    const before = effectiveSequence(PLAY, id)!.steps.map((s) => [s.id, s.dayOffset]);
    expect(before[1]).toEqual(["call", 2]);
    // Calls changed, then off: a rebuild (a mail setting change) keeps the saved call.
    callsOn(2, { cadenceStep: { position: 4, delayDays: 7 } });
    applyCadencePlans(PLAY, captureCadencePlans(PLAY));
    expect(effectiveSequence(PLAY, id)!.steps.map((s) => [s.id, s.dayOffset])).toEqual(before);
    cfg = { ...cfg, calls: { enabled: false } };
    applyCadencePlans(PLAY, captureCadencePlans(PLAY));
    expect(effectiveSequence(PLAY, id)!.steps.map((s) => [s.id, s.dayOffset])).toEqual(before);
    // A letter added before it: the call still follows the email it followed.
    const plans = captureCadencePlans(PLAY);
    cfg = { ...cfg, directMailMotions: { [PLAY]: { position: 2, delayDays: 3 } } };
    applyCadencePlans(PLAY, plans);
    expect(effectiveSequence(PLAY, id)!.steps.map((s) => s.id)).toEqual([
      "direct_mail",
      "base:1",
      "call",
      "base:2",
      "base:3",
    ]);
  });

  it("a rebuild that drops the step a saved call followed keeps it after the nearest one left", () => {
    const COND = "__calls_cond";
    registerSequence({
      playName: COND,
      steps: [1, 2, 3, 4].map((i) => ({
        dayOffset: i,
        channel: "email" as const,
        label: `touch ${i}`,
        breakOnReply: true,
        // Only the second email can be switched off.
        when: (c: object) => i !== 2 || (c as { dropSecond?: boolean }).dropSecond !== true,
        builder: async () => ({ kind: "email" as const, subject: "s", body: "b" }),
      })),
    });
    callsOn(4);
    const id = ledger.upsertProspect({ name: "D", email: "d@x.test", phone: "+15126531187" });
    enrollInCadence({ prospectId: id, playName: COND });
    const ids = () => effectiveSequence(COND, id)!.steps.map((s) => [s.id, s.dayOffset]);
    expect(ids()).toEqual([
      ["base:1", 1],
      ["base:2", 2],
      ["call", 2],
      ["base:3", 3],
      ["base:4", 4],
    ]);
    const plans = captureCadencePlans(COND);
    cfg = { ...cfg, dropSecond: true };
    applyCadencePlans(COND, plans);
    expect(ids()).toEqual([
      ["base:1", 1],
      ["call", 2],
      ["base:3", 3],
      ["base:4", 4],
    ]);
  });

  it("recordCall is one transaction: a failure part-way writes nothing", async () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    const spy = vi.spyOn(ledger, "suppressCadencesForReply").mockImplementation(() => {
      throw new Error("disk full");
    });
    expect(() => recordCall(id, { outcome: "interested" })).toThrow("disk full");
    spy.mockRestore();
    expect(ledger.listCallsForProspect(id)).toEqual([]);
    expect(ledger.listChannelEventsForProspect(id)).toEqual([]);
    expect(callEvents(id)).toEqual([]);
    expect(cadence(id)).toMatchObject({ status: "active", current_step: 1 });
  });

  it("a changed outcome on a logged call rewrites its touch; a retry writes one", () => {
    const id = ledger.upsertProspect({ name: "D", email: "d@x.test", phone: "+15126531187" });
    const first = recordCall(id, { outcome: "no_answer" });
    recordCall(id, { outcome: "no_answer", callId: first.id });
    expect(ledger.listChannelEventsForProspect(id)).toMatchObject([{ event_type: "call" }]);
    recordCall(id, { outcome: "interested", callId: first.id });
    const touches = ledger.listChannelEventsForProspect(id);
    expect(touches).toHaveLength(1);
    expect(touches[0]).toMatchObject({ event_type: "reply" });
    expect(ledger.getCall(first.id)!.outcome).toBe("interested");
  });

  it("wrong_number keeps a replacement number found since the call", () => {
    const id = ledger.upsertProspect({ name: "D", email: "d@x.test", phone: "(512) 653-1187" });
    const old = ledger.insertCall({
      prospectId: id,
      startedAt: new Date().toISOString(),
      phone: "+15126531187",
    });
    // A replacement number found since (a phone lookup, a hand edit).
    (ledger as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db
      .prepare("UPDATE prospects SET phone = ? WHERE id = ?")
      .run("+15126539999", id);
    recordCall(id, { outcome: "wrong_number", callId: old });
    expect(ledger.getProspectById(id)!.phone).toBe("+15126539999");
    expect(ledger.phoneForCall(id).phone).toBe("+15126539999");
    // The number that rang the wrong person, written raw, is cleared.
    const other = ledger.upsertProspect({ name: "E", email: "e@x.test", phone: "(512) 653-1188" });
    recordCall(other, { outcome: "wrong_number" });
    expect(ledger.getProspectById(other)!.phone).toBeNull();
  });

  it("a preview that finishes after the cadence moved on stores nothing", async () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    responses.push(BRIEF_JSON);
    duringComplete = () => recordCall(id, { outcome: "no_answer" });
    await expect(callBriefFor({ prospectId: id, playName: PLAY })).rejects.toThrow(
      PREVIEW_STEP_MOVED,
    );
    expect(ledger.getCadenceDraft({ prospectId: id, playName: PLAY })).toBeNull();
    expect(cadence(id).current_step).toBe(2);
  });

  it("an on-demand brief is reused only for the play it was written for", async () => {
    callsOn();
    const id = ledger.upsertProspect({ name: "Dana Smith", email: "d@x.test" });
    responses.push(BRIEF_JSON, BRIEF_JSON);
    await callBriefFor({ prospectId: id });
    await callBriefFor({ prospectId: id });
    expect(prompts).toHaveLength(1);
    await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts).toHaveLength(2);
    expect(ledger.getCallBrief(id)!.playName).toBe(PLAY);
  });

  it("the list limit counts only rows that pass the company list and have a number", () => {
    callsOn();
    cfg = { ...cfg, doNotContact: { domains: ["blocked.test"] } };
    // Equal touches rank newest prospect first: the three blocked ones, made
    // last, fill the first page and a half.
    const open: number[] = [];
    for (let i = 0; i < 6; i++) {
      const blocked = i >= 3;
      const id = ledger.upsertProspect({
        name: `P${i}`,
        email: `p${i}@${blocked ? "blocked" : "open"}.test`,
        phone: `+1512653${1100 + i}`,
      });
      if (!blocked) open.push(id);
    }
    const out = listCalls(new Date(), { limit: 2, pageSize: 2 });
    expect(out.list.map((r) => r.prospectId)).toEqual([open[2], open[1]]);
    expect(out.list).toHaveLength(2);
  });

  it("PRIOR EMAILS and the emailed opener read email sends only, never a LinkedIn message", async () => {
    callsOn();
    const id = enroll();
    ledger.recordSequenceEvent({
      prospectId: id,
      playName: PLAY,
      stepIndex: 1,
      channel: "linkedin",
      status: "sent",
      metadata: { label: "LinkedIn message", body: "Saw your post on renewals." },
    });
    responses.push("{}");
    const prospect = ledger.getProspectById(id)!;
    const coldBrief = await buildCallBrief({ prospect, playName: PLAY, cfg: cfg as never });
    expect(prompts[0]).not.toContain("PRIOR EMAILS");
    expect(coldBrief.opener).toContain("30 seconds");
    ledger.recordSequenceEvent({
      prospectId: id,
      playName: PLAY,
      stepIndex: 2,
      channel: "email",
      status: "sent",
      metadata: { subject: "renewals", body: "About your renewals." },
    });
    responses.push("{}");
    const brief = await buildCallBrief({ prospect, playName: PLAY, cfg: cfg as never });
    expect(prompts[1]).toContain("About your renewals.");
    expect(prompts[1]).not.toContain("Saw your post on renewals.");
    expect(brief.opener).toContain("I emailed you recently");
  });

  it("a log on an existing call completes only its own cadence's call step", () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    // A call made in another play, whose cadence is not at a call step.
    const other = ledger.insertCall({
      prospectId: id,
      playName: "__other",
      startedAt: new Date().toISOString(),
      phone: "+15126531187",
    });
    const call = recordCall(id, { outcome: "no_answer", callId: other });
    expect(call.playName).toBe("__other");
    expect(cadence(id).current_step).toBe(1);
    expect(callEvents(id)).toEqual([]);
    // A call with no play recorded still finds the due step.
    const loose = ledger.insertCall({ prospectId: id, startedAt: new Date().toISOString() });
    recordCall(id, { outcome: "no_answer", callId: loose });
    expect(cadence(id).current_step).toBe(2);
  });

  it("a call logged do_not_contact keeps that outcome: a change is refused with 409", () => {
    callsOn();
    const id = enroll();
    const call = recordCall(id, { outcome: "do_not_contact" });
    expect(() => recordCall(id, { outcome: "interested", callId: call.id })).toThrow(
      expect.objectContaining({ status: 409 }),
    );
    expect(ledger.getCall(call.id)!.outcome).toBe("do_not_contact");
    expect(ledger.callAllowed(id)).toBe(false);
    expect(cadence(id).status).toBe("unsubscribed");
    // Logging it again as do_not_contact is a re-log.
    expect(recordCall(id, { outcome: "do_not_contact", callId: call.id }).outcome).toBe(
      "do_not_contact",
    );
  });

  it("wrong_number lands on the number dialled, not on one stored since", () => {
    const id = ledger.upsertProspect({ name: "D", email: "d@x.test", phone: "+15126539999" });
    // Dialled the old number; the stored one changed before the outcome was logged.
    const call = recordCall(id, { outcome: "wrong_number", phone: "(512) 653-1187" });
    expect(ledger.callPhone(call.id)).toBe("+15126531187");
    expect(ledger.getProspectById(id)!.phone).toBe("+15126539999");
    expect(ledger.phoneForCall(id).phone).toBe("+15126539999");
    expect(ledger.wrongNumbersFor([id]).get(id)).toEqual(new Set(["+15126531187"]));
  });

  it("the fallback offer drops trailing dots and spaces from the product line", () => {
    const brief = parseCallBrief("{}", {
      firstName: null,
      fullName: null,
      founderName: null,
      product: "Widgets renewals. . ",
      offer: null,
      emailAvailable: true,
      emailed: false,
    });
    expect(brief.offer).toBe("Widgets renewals.");
  });

  it("an on-demand brief is written again once the sequence's offer changed", async () => {
    callsOn();
    const id = enroll();
    ledger.setCadenceOffer({
      prospectId: id,
      playName: PLAY,
      offer: { offer: "Audit your renewals", steps: "a list in a week" },
      origin: "derived",
    });
    responses.push(BRIEF_JSON, BRIEF_JSON);
    await callBriefFor({ prospectId: id, playName: PLAY });
    await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Audit your renewals");
    ledger.setCadenceOffer({
      prospectId: id,
      playName: PLAY,
      offer: { offer: "Cut one vendor this quarter", steps: "a shortlist" },
      origin: "derived",
    });
    await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Cut one vendor this quarter");
    expect(ledger.getCallBrief(id)!.brief).not.toHaveProperty("offerKey");
  });

  it("a replayed log never completes a later call step", () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    const call = recordCall(id, { outcome: "no_answer" });
    expect(cadence(id).current_step).toBe(2);
    // Another call step is current now (two in a row); the same log comes again.
    atCallStep(id);
    recordCall(id, { outcome: "no_answer", callId: call.id });
    expect(cadence(id).current_step).toBe(1);
    expect(callEvents(id)).toHaveLength(1);
  });

  it("a call made before the current call step began never completes it", () => {
    callsOn();
    const id = enroll();
    const old = ledger.insertCall({
      prospectId: id,
      playName: PLAY,
      startedAt: "2026-01-01T10:00:00.000Z",
      phone: "+15126531187",
    });
    atCallStep(id);
    recordCall(id, { outcome: "voicemail", callId: old });
    expect(cadence(id).current_step).toBe(1);
    expect(callEvents(id)).toEqual([]);
    expect(ledger.getCall(old)!.outcome).toBe("voicemail");
  });

  it("a number that does not parse is refused and never clears the stored one", () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    expect(() => recordCall(id, { outcome: "wrong_number", phone: "not a number" })).toThrow(
      expect.objectContaining({ status: 400 }),
    );
    expect(ledger.getProspectById(id)!.phone).toBe("+15126531187");
    expect(ledger.listCallsForProspect(id)).toEqual([]);
    expect(cadence(id).current_step).toBe(1);
  });

  it("a save retried with its key writes one call, and the retry changes nothing", () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    const first = recordCall(id, { outcome: "no_answer", clientKey: "k-0123456789" });
    const again = recordCall(id, { outcome: "no_answer", clientKey: "k-0123456789" });
    expect(again.id).toBe(first.id);
    expect(ledger.listCallsForProspect(id)).toHaveLength(1);
    expect(callEvents(id)).toHaveLength(1);
    expect(cadence(id).current_step).toBe(2);
    // The call landed: a different outcome under the same key is not a correction.
    expect(recordCall(id, { outcome: "voicemail", clientKey: "k-0123456789" }).outcome).toBe(
      "no_answer",
    );
    expect(ledger.listCallsForProspect(id)).toHaveLength(1);
    const other = ledger.upsertProspect({ name: "E", email: "e@x.test", phone: "+15126531188" });
    expect(() => recordCall(other, { outcome: "no_answer", clientKey: "k-0123456789" })).toThrow(
      expect.objectContaining({ status: 409 }),
    );
  });

  it("a due call's stored brief is written again once its offer was replaced", async () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    const offer = (text: string) =>
      ledger.setCadenceOffer({
        prospectId: id,
        playName: PLAY,
        offer: { offer: text, steps: "a list in a week" },
        origin: "derived",
      });
    offer("Audit your renewals");
    responses.push(BRIEF_JSON, BRIEF_JSON);
    await callBriefFor({ prospectId: id, playName: PLAY });
    await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts).toHaveLength(1);
    offer("Cut one vendor this quarter");
    await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Cut one vendor this quarter");
    await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts).toHaveLength(2);
  });

  it("a retried not_now keeps its hold deadline; a new date moves it only as a correction", () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    const heldUntil = () => (cadence(id) as unknown as { held_until: string }).held_until;
    const logged = new Date();
    recordCall(id, { outcome: "not_now", clientKey: "k-notnow-0001" }, logged);
    const first = heldUntil();
    recordCall(
      id,
      { outcome: "not_now", clientKey: "k-notnow-0001" },
      new Date(logged.getTime() + DAY),
    );
    expect(heldUntil()).toBe(first);
    // The same save sent again is not a correction: a date on it moves nothing.
    const later = new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10);
    const replayed = recordCall(id, {
      outcome: "not_now",
      clientKey: "k-notnow-0001",
      holdUntil: later,
    });
    expect(heldUntil()).toBe(first);
    // A correction, by the call's id, moves it.
    recordCall(id, { outcome: "not_now", callId: replayed.id, holdUntil: later });
    expect(heldUntil().slice(0, 10)).toBe(later);
    expect(ledger.listCallsForProspect(id)).toHaveLength(1);
  });

  it("a create sent again after a correction does not put its notes or hold back", () => {
    callsOn();
    const id = enroll();
    const heldUntil = () => (cadence(id) as unknown as { held_until: string }).held_until;
    const create = {
      outcome: "not_now" as const,
      clientKey: "k-create-0001",
      note: "First note",
      objection: "Price",
      nextStep: "Send terms",
      holdUntil: new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10),
    };
    const call = recordCall(id, create);
    // Its answer was lost. Meanwhile the call is corrected from its history.
    const corrected = new Date(Date.now() + 40 * DAY).toISOString().slice(0, 10);
    recordCall(id, {
      outcome: "not_now",
      callId: call.id,
      note: "Corrected note",
      objection: "Timing",
      nextStep: null,
      holdUntil: corrected,
      read: { objection: "Price", nextStep: "Send terms" },
    });
    const again = recordCall(id, create);
    expect(again.id).toBe(call.id);
    expect(again).toMatchObject({
      outcome: "not_now",
      note: "Corrected note",
      objection: "Timing",
    });
    expect(again).not.toHaveProperty("nextStep");
    expect(heldUntil().slice(0, 10)).toBe(corrected);
    expect(ledger.listCallsForProspect(id)).toHaveLength(1);
  });

  it("a correction that keeps the outcome touches the call alone; a changed outcome still acts", () => {
    callsOn();
    const id = enroll();
    const old = recordCall(id, { outcome: "interested", playName: PLAY, note: "First note" });
    expect(cadence(id).status).not.toBe("active");
    // Later, a new cadence for the same person, nothing to do with that call.
    ledger.enrollCadence({
      prospectId: id,
      playName: OTHER_PLAY,
      nextDueAt: new Date(Date.now() + DAY).toISOString(),
    });
    const state = () => ({
      cadences: ledger.listCadencesForProspect(id),
      events: ledger.listSequenceEventsForProspectPlay(id, PLAY),
      touches: ledger.listChannelEventsForProspect(id),
    });
    const before = state();
    expect(ledger.getCadence(id, OTHER_PLAY)!.status).toBe("active");
    // The old call's note and next step are corrected; its outcome is sent back as loaded.
    const fixed = recordCall(
      id,
      { outcome: "interested", callId: old.id, note: "Corrected note", nextStep: "Send terms" },
      new Date(Date.now() + 2 * DAY),
    );
    expect(fixed).toMatchObject({ note: "Corrected note", nextStep: "Send terms" });
    expect(state()).toEqual(before);
    // The outcome itself corrected: that still stops what is live, as a reply would.
    recordCall(id, { outcome: "not_interested", callId: old.id });
    expect(ledger.getCadence(id, OTHER_PLAY)!.status).not.toBe("active");
  });

  it("a create sent again does not put its outcome back over a correction", () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    const create = { outcome: "no_answer" as const, playName: PLAY, clientKey: "k-create-0002" };
    const call = recordCall(id, create);
    expect(cadence(id).current_step).toBe(2);
    // Its answer was lost. They did pick up after all: corrected, with what was said.
    recordCall(id, {
      outcome: "interested",
      callId: call.id,
      note: "Wants a pilot",
      objection: "Timing",
      nextStep: "Send terms",
    });
    const state = () => ({
      cadence: cadence(id),
      events: ledger.listSequenceEventsForProspectPlay(id, PLAY),
      touches: ledger.listChannelEventsForProspect(id),
    });
    const before = state();
    // The first save arrives again, a day later, with a longer call time.
    const again = recordCall(id, { ...create, durationSec: 600 }, new Date(Date.now() + DAY));
    expect(again).toMatchObject({
      id: call.id,
      outcome: "interested",
      note: "Wants a pilot",
      objection: "Timing",
      nextStep: "Send terms",
      durationSec: call.durationSec,
    });
    // Nothing else moved: not the cadence, its step record or the touch.
    expect(state()).toEqual(before);
    expect(ledger.listCallsForProspect(id)).toHaveLength(1);
  });

  it("a new log completes only the step its row was opened on", () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    // Opened on step 0; the cadence is on its call step (1) now.
    const late = recordCall(id, { outcome: "no_answer", playName: PLAY, currentStep: 0 });
    expect(late.playName).toBe(PLAY);
    expect(cadence(id).current_step).toBe(1);
    expect(callEvents(id)).toEqual([]);
    // Opened from the call list, with no step due.
    recordCall(id, { outcome: "no_answer", currentStep: null });
    expect(cadence(id).current_step).toBe(1);
    // Opened on the same step number of an earlier enrolment (a stop and re-enrol since).
    recordCall(id, {
      outcome: "no_answer",
      playName: PLAY,
      currentStep: 1,
      enrolledAt: "2026-01-01T00:00:00.000Z",
    });
    expect(cadence(id).current_step).toBe(1);
    expect(callEvents(id)).toEqual([]);
    // Opened on the call step itself, as the due row names it.
    const row = listCalls().due.find((r) => r.prospectId === id)!;
    expect(row).toMatchObject({ currentStep: 1, enrolledAt: cadence(id).enrolled_at });
    const due = recordCall(id, {
      outcome: "voicemail",
      playName: PLAY,
      currentStep: row.currentStep,
      enrolledAt: row.enrolledAt!,
    });
    expect(cadence(id).current_step).toBe(2);
    expect(JSON.parse(callEvents(id)[0]!.metadata_json!)).toMatchObject({ callId: due.id });
  });

  it("a bridged call logged from its due row completes that step only while it is current", () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    const bridged = () =>
      ledger.insertCall({
        prospectId: id,
        playName: PLAY,
        startedAt: new Date().toISOString(),
        provider: "bridge",
        callRef: "CA1",
        status: "ended",
      });
    // Opened on step 0, logged once the cadence was on its call step: the call only.
    const stale = bridged();
    const log = (callId: number, currentStep: number, key: string) =>
      recordCall(id, { outcome: "no_answer", callId, playName: PLAY, currentStep, clientKey: key });
    expect(log(stale, 0, "k-stale-0001")).toMatchObject({ id: stale, outcome: "no_answer" });
    expect(cadence(id).current_step).toBe(1);
    // The right step of another enrolment (a stop and re-enrol since): the call only.
    const reEnrolled = bridged();
    recordCall(id, {
      outcome: "no_answer",
      callId: reEnrolled,
      playName: PLAY,
      currentStep: 1,
      enrolledAt: "2020-01-01T00:00:00.000Z",
    });
    expect(cadence(id).current_step).toBe(1);
    const due = bridged();
    recordCall(id, {
      outcome: "no_answer",
      callId: due,
      playName: PLAY,
      currentStep: 1,
      enrolledAt: cadence(id).enrolled_at,
      clientKey: "k-due-00001",
    });
    // A retried save of the same bridged call writes nothing new.
    log(due, 1, "k-due-00001");
    expect(cadence(id).current_step).toBe(2);
    expect(callEvents(id)).toHaveLength(1);
    expect(ledger.listCallsForProspect(id)).toHaveLength(3);
  });

  it("a changed outcome on a call whose cadence moved on marks that call's step, not the latest email", () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    const call = recordCall(id, { outcome: "no_answer" });
    expect(cadence(id).current_step).toBe(2);
    ledger.recordSequenceEvent({
      prospectId: id,
      playName: PLAY,
      stepIndex: 3,
      channel: "email",
      status: "sent",
      metadata: { subject: "s", body: "b" },
    });
    recordCall(id, { outcome: "interested", callId: call.id });
    const [event] = callEvents(id);
    expect(event).toMatchObject({ status: "replied" });
    expect(JSON.parse(event!.metadata_json!)).toMatchObject({ outcome: "interested" });
    const email = ledger
      .listSequenceEventsForProspectPlay(id, PLAY)
      .find((e) => e.channel === "email");
    expect(email!.status).toBe("sent");
    expect(cadence(id).status).toBe("replied");
    // Corrected to an outcome that is no reply: the step is a plain call again.
    recordCall(id, { outcome: "voicemail", callId: call.id });
    expect(callEvents(id)[0]).toMatchObject({ status: "sent", replied_at: null });
    expect(JSON.parse(callEvents(id)[0]!.metadata_json!)).toMatchObject({ outcome: "voicemail" });
  });

  it("a preview whose plan step was replaced meanwhile stores nothing", async () => {
    callsOn();
    const id = enroll();
    atCallStep(id);
    responses.push(BRIEF_JSON);
    duringComplete = () => {
      // A settings change puts an email where the call was, same index.
      const c = cadence(id);
      const plan = ledger.getCadencePlan(id, PLAY, c.enrolled_at)!;
      plan[c.current_step] = { id: "base:2", dayOffset: 3, channel: "email", label: "touch 2" };
      ledger.saveCadencePlan(id, PLAY, c.enrolled_at, plan);
    };
    await expect(callBriefFor({ prospectId: id, playName: PLAY })).rejects.toThrow(
      PREVIEW_STEP_MOVED,
    );
    expect(ledger.getCadenceDraft({ prospectId: id, playName: PLAY })).toBeNull();
  });

  it("a repeated meeting_booked log records the meeting once", () => {
    const id = ledger.upsertProspect({ name: "D", email: "d@x.test", phone: "+15126531187" });
    const call = recordCall(id, { outcome: "meeting_booked" });
    recordCall(id, { outcome: "meeting_booked", callId: call.id });
    expect(ledger.listDealOutcomesForProspect(id)).toHaveLength(1);
  });

  describe("the breakup email stays the last step a call step is placed around", () => {
    const BREAKUP = "__calls_breakup";
    beforeEach(() => {
      registerSequence({
        playName: BREAKUP,
        steps: ["follow-up 1", "follow-up 2", "breakup"].map((label, i) => ({
          dayOffset: i * 3,
          channel: "email" as const,
          label,
          breakOnReply: true,
          builder: async () => ({ kind: "email" as const, subject: "s", body: "b" }),
        })),
      });
    });

    it("a call at position 2 leaves the breakup last", () => {
      callsOn(2);
      const seq = effectiveSequence(BREAKUP)!;
      // Position 2: right after the intro, before every follow-up.
      expect(shape(seq)).toEqual(["call", "follow-up 1", "follow-up 2", "breakup"]);
      expect(isBreakupStepAt(seq, 3)).toBe(true);
      expect(threadsIntoIntro(seq, 3)).toBe(false);
    });

    it("a call set past the last email goes just before the breakup", () => {
      callsOn(9);
      const seq = effectiveSequence(BREAKUP)!;
      expect(shape(seq)).toEqual(["follow-up 1", "follow-up 2", "call", "breakup"]);
      expect(isBreakupStepAt(seq, 3)).toBe(true);
      expect(threadsIntoIntro(seq, 1)).toBe(true);
      // A sequence without a breakup may end on the call.
      expect(shape(effectiveSequence(PLAY)!)).toEqual(["touch 1", "touch 2", "touch 3", "call"]);
    });

    it("with the LinkedIn continuation, the call stays among the emails", () => {
      callsOn(9);
      cfg = { ...cfg, linkedinContinuation: true };
      const seq = effectiveSequence(BREAKUP)!;
      expect(shape(seq)).toEqual([
        "follow-up 1",
        "follow-up 2",
        "call",
        "breakup",
        "linkedin",
        "linkedin",
        "linkedin",
      ]);
      // The last email still starts its own thread; LinkedIn after it does not count.
      expect(threadsIntoIntro(seq, 3)).toBe(false);
      expect(threadsIntoIntro(seq, 1)).toBe(true);
    });
  });

  it("listCalls reads the due cadences' plans once, not once per row", () => {
    callsOn();
    const ids = [enroll(), enroll("+15126531188", "two@acme.test")];
    for (const id of ids) atCallStep(id);
    const perRow = vi.spyOn(ledger, "getCadencePlan");
    const batch = vi.spyOn(ledger, "cadencePlansFor");
    const getCadence = vi.spyOn(ledger, "getCadence");
    expect(
      listCalls()
        .due.map((r) => r.prospectId)
        .toSorted(),
    ).toEqual(ids.toSorted());
    expect(batch).toHaveBeenCalledTimes(1);
    expect(perRow).not.toHaveBeenCalled();
    expect(getCadence).not.toHaveBeenCalled();
  });
});

describe("the offer a call keeps", () => {
  const STEPS = "a list in a week";
  const RETURN = "renewals signed on time";
  const EVIDENCE = ["40 vendors renew yearly"];
  const offer = (id: number, text: string, evidence = EVIDENCE) =>
    ledger.setCadenceOffer({
      prospectId: id,
      playName: PLAY,
      offer: { offer: text, steps: STEPS, return: RETURN, evidence },
      origin: "derived",
    });
  const snapshot = (text: string, evidence = EVIDENCE) => {
    const kept = {
      key: ledger.offerVersionKey({ offer: text, steps: STEPS, return: RETURN })!,
      offer: text,
      steps: STEPS,
      return: RETURN,
      evidence,
    };
    return { ...kept, ref: offerSnapshotRef(kept) };
  };
  /** The hash a brief stored before offer snapshots carries. */
  const legacyKey = (text: string) =>
    createHash("sha256").update(`${text}\n${STEPS}`).digest("hex").slice(0, 16);

  it("a brief carries the offer it was written from, on demand and as a call step's preview", async () => {
    callsOn();
    const id = enroll();
    offer(id, "Audit your renewals");
    responses.push(BRIEF_JSON, BRIEF_JSON, BRIEF_JSON);
    const onDemand = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(onDemand.offerSnapshot).toEqual(snapshot("Audit your renewals"));
    expect(ledger.getCallBrief(id)!.brief.offerSnapshot).toEqual(snapshot("Audit your renewals"));
    atCallStep(id);
    const due = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(due.offerSnapshot).toEqual(snapshot("Audit your renewals"));
    const stored = ledger.getCadenceDraft({ prospectId: id, playName: PLAY })!.payload as {
      brief: { offerSnapshot?: unknown };
      offerKey?: string;
    };
    expect(stored.brief.offerSnapshot).toEqual(snapshot("Audit your renewals"));
    expect(stored).not.toHaveProperty("offerKey");
    // Someone with no offer: the brief says so, where an older brief says nothing.
    const bare = ledger.upsertProspect({ name: "Lee Park", email: "lee@acme.test" });
    expect((await callBriefFor({ prospectId: bare })).offerSnapshot).toBeNull();
  });

  it("a call made from a brief written with no offer keeps none, whatever is added since", async () => {
    callsOn();
    const id = enroll();
    responses.push(BRIEF_JSON);
    const read = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(read.offerSnapshot).toBeNull();
    // An offer is written for them while the call is on.
    offer(id, "Audit your renewals");
    const call = recordCall(id, { outcome: "voicemail", playName: PLAY, noOffer: true });
    expect(call).not.toHaveProperty("offer");
    expect(ledger.getCallOffer(call.id)).toBeNull();
    // A log that names no brief at all (an older dashboard, no brief loaded)
    // takes the offer in force too, marked: there is no brief to check it against.
    const unnamed = recordCall(id, { outcome: "voicemail", playName: PLAY });
    expect(ledger.getCallOffer(unnamed.id)).toEqual({
      ...snapshot("Audit your renewals"),
      unverified: true,
    });
    // The brief read kept no record of its offer: the one in force, marked as only that.
    const older = recordCall(id, { outcome: "voicemail", playName: PLAY, offerUnrecorded: true });
    expect(ledger.getCallOffer(older.id)).toEqual({
      ...snapshot("Audit your renewals"),
      unverified: true,
    });
  });

  it("a logged call takes the offer of the brief the dashboard showed, else the current one", async () => {
    callsOn();
    const id = enroll();
    offer(id, "Audit your renewals");
    responses.push(BRIEF_JSON);
    const shown = (await callBriefFor({ prospectId: id, playName: PLAY })).offerSnapshot!;
    // The offer is switched while the panel still shows the brief written from the first.
    offer(id, "Cut one vendor this quarter");
    const current = snapshot("Cut one vendor this quarter");
    const matching = recordCall(id, { outcome: "no_answer", playName: PLAY, offerKey: shown.key });
    expect(matching.offer).toEqual({ key: shown.key, offer: "Audit your renewals" });
    expect(ledger.getCallOffer(matching.id)).toEqual(snapshot("Audit your renewals"));
    // A key no brief of theirs carried: the current offer, marked as only that.
    const mismatching = recordCall(id, {
      outcome: "no_answer",
      playName: PLAY,
      offerKey: "f".repeat(16),
    });
    expect(ledger.getCallOffer(mismatching.id)).toEqual({ ...current, unverified: true });
    expect(mismatching.offer).toEqual({
      key: current.key,
      offer: current.offer,
      unverified: true,
    });
    // No brief named at all: the current offer, said to be only that.
    const absent = recordCall(id, { outcome: "voicemail", playName: PLAY });
    expect(absent.offer).toEqual({ key: current.key, offer: current.offer, unverified: true });
    // The current offer named before any brief showed it is still that offer.
    const unshown = recordCall(id, {
      outcome: "voicemail",
      playName: PLAY,
      offerRef: current.ref,
      offerKey: current.key,
    });
    expect(ledger.getCallOffer(unshown.id)).toEqual(current);
    // No play named: the live cadence's offer, as the brief reads it.
    expect(ledger.getCallOffer(recordCall(id, { outcome: "no_answer" }).id)).toEqual({
      ...current,
      unverified: true,
    });
    // Nobody's brief and no offer of their own: none is recorded.
    const bare = ledger.upsertProspect({ name: "Lee Park", email: "lee@acme.test" });
    const none = recordCall(bare, { outcome: "no_answer", offerKey: shown.key });
    expect(none).not.toHaveProperty("offer");
    expect(ledger.getCallOffer(none.id)).toBeNull();
  });

  it("a call takes the offer its caller read after an offer edit dropped that brief", async () => {
    callsOn();
    const id = enroll();
    offer(id, "Audit your renewals");
    atCallStep(id);
    responses.push(BRIEF_JSON);
    const read = (await callBriefFor({ prospectId: id, playName: PLAY })).offerSnapshot!;
    expect(read).toEqual(snapshot("Audit your renewals"));
    // Edited while the call is on: the step's stored brief goes with the old offer.
    offer(id, "Cut one vendor this quarter");
    expect(ledger.getCadenceDraft({ prospectId: id, playName: PLAY })).toBeNull();
    expect(ledger.getCallBrief(id)).toBeNull();
    const logged = recordCall(id, {
      outcome: "no_answer",
      playName: PLAY,
      currentStep: null,
      offerRef: read.ref,
      offerKey: read.key,
    });
    expect(ledger.getCallOffer(logged.id)).toEqual(read);
    // The key alone still finds it (a dashboard that sends no ref).
    const byKey = recordCall(id, {
      outcome: "no_answer",
      playName: PLAY,
      currentStep: null,
      offerKey: read.key,
    });
    expect(ledger.getCallOffer(byKey.id)).toEqual(read);
  });

  it("tells two briefs of one offer apart by their evidence", async () => {
    callsOn();
    const id = enroll();
    offer(id, "Audit your renewals");
    responses.push(BRIEF_JSON, BRIEF_JSON);
    const first = (await callBriefFor({ prospectId: id, playName: PLAY })).offerSnapshot!;
    // The same offer, steps and return, written again from other evidence.
    offer(id, "Audit your renewals", ["12 vendors lapsed last year"]);
    const second = (await callBriefFor({ prospectId: id, playName: PLAY, regenerate: true }))
      .offerSnapshot!;
    expect(second).toEqual(snapshot("Audit your renewals", ["12 vendors lapsed last year"]));
    expect(second.key).toBe(first.key);
    expect(second.ref).not.toBe(first.ref);
    // The caller read the first brief: its evidence is what the call keeps.
    const call = recordCall(id, {
      outcome: "voicemail",
      playName: PLAY,
      offerRef: first.ref,
      offerKey: first.key,
    });
    expect(ledger.getCallOffer(call.id)).toEqual(first);
    // A key with no ref means the latest brief of that offer.
    const latest = recordCall(id, { outcome: "voicemail", playName: PLAY, offerKey: first.key });
    expect(ledger.getCallOffer(latest.id)).toEqual(second);
  });

  it("looks for the exact brief everywhere before settling for another brief of the same offer", () => {
    callsOn();
    const id = enroll();
    offer(id, "Audit your renewals");
    // The brief the caller read is still stored, but its shown-offer row is
    // gone (pruned); a later brief of the same offer, other evidence, is kept.
    const read = snapshot("Audit your renewals", ["12 vendors lapsed last year"]);
    const later = snapshot("Audit your renewals");
    expect(later.key).toBe(read.key);
    ledger.saveCallBrief({
      prospectId: id,
      playName: PLAY,
      brief: { ...JSON.parse(BRIEF_JSON), offerSnapshot: read },
    });
    ledger.recordOfferShown({ prospectId: id, playName: PLAY, offer: later });
    const named = { outcome: "voicemail" as const, playName: PLAY, offerKey: read.key };
    const call = recordCall(id, { ...named, offerRef: read.ref });
    expect(ledger.getCallOffer(call.id)).toEqual(read);
    // The same from a due call step's stored preview.
    atCallStep(id);
    const preview = snapshot("Audit your renewals", ["7 vendors auto-renewed"]);
    const payload = {
      kind: "call",
      toPhone: "+15126531187",
      brief: { ...JSON.parse(BRIEF_JSON), offerSnapshot: preview },
    };
    ledger.setCadenceDraft({
      prospectId: id,
      playName: PLAY,
      draft: { subject: "Call brief", body: "b", flags: [], payload },
    });
    const due = recordCall(id, { ...named, currentStep: null, offerRef: preview.ref });
    expect(ledger.getCallOffer(due.id)).toEqual(preview);
    // A ref found nowhere falls back to the key: the shown rows first.
    const byKey = recordCall(id, { ...named, currentStep: null, offerRef: "f".repeat(16) });
    expect(ledger.getCallOffer(byKey.id)).toEqual(later);
  });

  it("a save retry keeps the offer the call already has", () => {
    callsOn();
    const id = enroll();
    offer(id, "Audit your renewals");
    const save = { outcome: "voicemail" as const, playName: PLAY, clientKey: "save-key-0001" };
    const first = recordCall(id, save);
    offer(id, "Cut one vendor this quarter");
    const retried = recordCall(id, { ...save, offerKey: "f".repeat(16) });
    expect(retried.id).toBe(first.id);
    expect(ledger.getCallOffer(first.id)).toEqual({
      ...snapshot("Audit your renewals"),
      unverified: true,
    });
  });

  it("an offer switch after the call never changes what the call recorded", () => {
    callsOn();
    const id = enroll();
    offer(id, "Audit your renewals");
    const call = recordCall(id, { outcome: "not_now", playName: PLAY });
    expect(offer(id, "Cut one vendor this quarter")).toBe(true);
    // Logged again, naming the new offer: the call keeps the one it was made with.
    const again = recordCall(id, {
      outcome: "interested",
      callId: call.id,
      offerKey: snapshot("Cut one vendor this quarter").key,
    });
    expect(again.offer).toEqual({
      key: snapshot("Audit your renewals").key,
      offer: "Audit your renewals",
      unverified: true,
    });
    expect(ledger.getCallOffer(call.id)).toEqual({
      ...snapshot("Audit your renewals"),
      unverified: true,
    });
  });

  it("a brief stored under the older offer hash stays valid until its offer changes", async () => {
    callsOn();
    const id = enroll();
    offer(id, "Audit your renewals");
    ledger.saveCallBrief({
      prospectId: id,
      playName: PLAY,
      brief: { ...JSON.parse(BRIEF_JSON), offerKey: legacyKey("Audit your renewals") },
    });
    const served = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts).toHaveLength(0);
    expect(served).not.toHaveProperty("offerSnapshot");
    // It names no offer to the dashboard, so a call logged from it takes the current one.
    const call = recordCall(id, { outcome: "no_answer", playName: PLAY });
    expect(call.offer?.offer).toBe("Audit your renewals");
    offer(id, "Cut one vendor this quarter");
    responses.push(BRIEF_JSON);
    const rewritten = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts).toHaveLength(1);
    expect(rewritten.offerSnapshot).toEqual(snapshot("Cut one vendor this quarter"));
  });

  it("a brief stored under the older hash is rewritten once a call was logged", async () => {
    callsOn();
    const id = enroll();
    offer(id, "Audit your renewals");
    const legacy = { ...JSON.parse(BRIEF_JSON), offerKey: legacyKey("Audit your renewals") };
    ledger.saveCallBrief({ prospectId: id, playName: PLAY, brief: legacy });
    expect(await callBriefFor({ prospectId: id, playName: PLAY })).not.toHaveProperty("contextKey");
    // It was written before this call: served again, it would never mention it.
    recordCall(id, { outcome: "voicemail", playName: PLAY, note: "Left a message about renewals" });
    responses.push(BRIEF_JSON, BRIEF_JSON);
    const onDemand = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Left a message about renewals");
    expect(onDemand.contextKey).toBeTruthy();
    // The same for a due call step's stored preview.
    atCallStep(id);
    const payload = { kind: "call", toPhone: "+15126531187", brief: JSON.parse(BRIEF_JSON) };
    expect(
      ledger.setCadenceDraft({
        prospectId: id,
        playName: PLAY,
        draft: {
          subject: "Call brief",
          body: "b",
          flags: [],
          payload: { ...payload, offerKey: legacyKey("Audit your renewals") },
        },
      }),
    ).toBe(true);
    const due = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Left a message about renewals");
    expect(due.contextKey).toBeTruthy();
  });

  it("a due call step's brief stored under the older hash is served as it is", async () => {
    callsOn();
    const id = enroll();
    offer(id, "Audit your renewals");
    atCallStep(id);
    const brief = JSON.parse(BRIEF_JSON);
    const payload = {
      kind: "call",
      toPhone: "+15126531187",
      brief,
      offerKey: legacyKey("Audit your renewals"),
    };
    expect(
      ledger.setCadenceDraft({
        prospectId: id,
        playName: PLAY,
        draft: { subject: "Call brief", body: "b", flags: [], payload },
      }),
    ).toBe(true);
    expect(await callBriefFor({ prospectId: id, playName: PLAY })).toEqual(brief);
    expect(prompts).toHaveLength(0);
  });
});

describe("confirmed call notes", () => {
  it("saves the founder's objection, current process and next step with the outcome", () => {
    const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
    const call = recordCall(id, {
      outcome: "not_interested",
      objection: "  They built it\tin-house ",
      currentProcess: "A weekly export",
      nextStep: "  ",
    });
    expect(call).toMatchObject({
      objection: "They built it\tin-house",
      currentProcess: "A weekly export",
    });
    expect(call).not.toHaveProperty("nextStep");
    expect(ledger.listCallsForProspect(id)[0]).toMatchObject({
      objection: "They built it\tin-house",
    });
  });

  it("a later save clears a note sent null or blank and keeps one it does not send", () => {
    const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
    const call = recordCall(id, {
      outcome: "interested",
      objection: "Price",
      currentProcess: "A spreadsheet",
      nextStep: "Send two examples",
    });
    const saved = recordCall(id, {
      outcome: "interested",
      callId: call.id,
      objection: null,
      currentProcess: "   ",
      read: { objection: "Price", currentProcess: "A spreadsheet" },
    });
    expect(saved).toMatchObject({ nextStep: "Send two examples" });
    expect(saved).not.toHaveProperty("objection");
    expect(saved).not.toHaveProperty("currentProcess");
    // Text replaces what is there.
    const replaced = recordCall(id, {
      outcome: "interested",
      callId: call.id,
      nextStep: "Call",
      read: { nextStep: "Send two examples" },
    });
    expect(replaced.nextStep).toBe("Call");
  });

  it("drops a suggested note that arrives after the recording was deleted", () => {
    const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
    const bridged = ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-17T10:00:00Z",
      provider: "oneshot",
      callRef: "CA1",
      status: "ended",
    });
    ledger.markRecordingDiscard(bridged);
    // A panel opened before the deletion still holds the transcript's words.
    const saved = recordCall(id, {
      outcome: "not_now",
      callId: bridged,
      objection: "Read off the transcript",
      currentProcess: "Suggested, then edited",
      nextStep: "Typed by the member",
      suggestedNotes: ["objection", "currentProcess"],
    });
    expect(saved).toMatchObject({ outcome: "not_now", nextStep: "Typed by the member" });
    expect(saved).not.toHaveProperty("objection");
    expect(saved).not.toHaveProperty("currentProcess");
  });

  it("drops a note the transcript wrote when it arrives after the recording was deleted", () => {
    const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
    const bridged = (ref: string) =>
      ledger.insertCall({
        prospectId: id,
        startedAt: "2026-11-17T10:00:00Z",
        provider: "oneshot",
        callRef: ref,
        status: "ended",
        note: "Typed while they talked",
      });
    const save = { outcome: "not_now" as const, note: "Summary read off the transcript" };
    const deleted = bridged("CA1");
    ledger.markRecordingDiscard(deleted);
    expect(recordCall(id, { ...save, callId: deleted, noteSuggested: true }).note).toBe(
      "Typed while they talked",
    );
    // The member's own note is still saved, and a suggested one while the recording stands.
    expect(recordCall(id, { ...save, callId: deleted, note: "Mine" }).note).toBe("Mine");
    const kept = bridged("CA2");
    expect(recordCall(id, { ...save, callId: kept, noteSuggested: true }).note).toBe(save.note);
  });

  describe("a save over a call changed since it was read", () => {
    const logged = (id: number) =>
      recordCall(id, { outcome: "interested", objection: "Price", nextStep: "Send terms" });
    const refused = (id: number, req: Parameters<typeof recordCall>[1]) => {
      try {
        recordCall(id, req);
      } catch (err) {
        return err as { message: string; status: number; code?: string };
      }
      return null;
    };

    it("is refused whole when a note it changes was changed elsewhere", () => {
      const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
      const call = logged(id);
      // Another panel rewrote the objection after this one read "Price".
      recordCall(id, {
        outcome: "interested",
        callId: call.id,
        objection: "Timing",
        read: { objection: "Price" },
      });
      const stale = {
        outcome: "meeting_booked" as const,
        callId: call.id,
        note: "From the stale panel",
        objection: "Price, mostly",
        currentProcess: "A spreadsheet",
        read: { outcome: "interested" as const, objection: "Price", currentProcess: null },
      };
      expect(refused(id, stale)).toMatchObject({
        status: 409,
        code: "call_changed",
        message: "this call was changed elsewhere; reload it and save again",
      });
      // Nothing of it landed: not the outcome, the note or the field that did not conflict.
      const after = ledger.getCall(call.id)!;
      expect(after).toMatchObject({ outcome: "interested", objection: "Timing", note: null });
      expect(after).not.toHaveProperty("currentProcess");
      // Read again, the same save goes through.
      const reread = { ...stale, read: { ...stale.read, objection: "Timing" } };
      expect(recordCall(id, reread)).toMatchObject({
        outcome: "meeting_booked",
        objection: "Price, mostly",
        currentProcess: "A spreadsheet",
        nextStep: "Send terms",
      });
    });

    it("passes a retry of a save that landed, a note it does not change, and a save that read nothing", () => {
      const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
      const call = logged(id);
      const save = {
        outcome: "not_now" as const,
        callId: call.id,
        objection: null,
        nextStep: "Call in March",
        read: { outcome: "interested" as const, objection: "Price", nextStep: "Send terms" },
      };
      expect(recordCall(id, save)).toMatchObject({ outcome: "not_now", nextStep: "Call in March" });
      // The answer was lost and the dashboard sends it again: it finds its own values.
      expect(refused(id, save)).toBeNull();
      // The objection changed elsewhere, but this save only touches the next step.
      recordCall(id, { outcome: "not_now", callId: call.id, objection: "Budget" });
      const other = {
        outcome: "not_now" as const,
        callId: call.id,
        nextStep: "Call in April",
        read: { outcome: "not_now" as const, nextStep: "Call in March" },
      };
      expect(recordCall(id, other)).toMatchObject({
        objection: "Budget",
        nextStep: "Call in April",
      });
      // No `read` (an older dashboard), on a note the call has none of: written as before.
      expect(
        recordCall(id, { outcome: "not_now", callId: call.id, currentProcess: "Old" })
          .currentProcess,
      ).toBe("Old");
    });

    it("checks only what it will write: not a suggested note after the recording was deleted", () => {
      const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
      const bridged = ledger.insertCall({
        prospectId: id,
        startedAt: "2026-11-17T10:00:00Z",
        provider: "oneshot",
        callRef: "CA1",
        status: "ended",
      });
      recordCall(id, { outcome: "interested", callId: bridged, objection: "Timing" });
      ledger.markRecordingDiscard(bridged);
      // A panel that read no objection holds a suggested one, and the member's own next step.
      const stale = {
        outcome: "interested" as const,
        callId: bridged,
        objection: "Read off the transcript",
        nextStep: "Send terms",
        suggestedNotes: ["objection" as const],
        read: { outcome: null, objection: null, nextStep: null },
      };
      // The objection will not be written, so its change elsewhere refuses nothing.
      expect(
        recordCall(id, { ...stale, read: { ...stale.read, outcome: "interested" } }),
      ).toMatchObject({
        objection: "Timing",
        nextStep: "Send terms",
      });
      // Cleared by an outcome where nobody spoke, it is written, and so checked.
      expect(
        refused(id, {
          ...stale,
          outcome: "voicemail",
          read: { ...stale.read, outcome: "interested" },
        }),
      ).toMatchObject({ status: 409, code: "call_changed" });
    });

    it("is refused when it would clear or replace a saved note it sent no read for", () => {
      const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
      const call = logged(id);
      const required = {
        status: 409,
        code: "call_read_required",
        message:
          "this call has saved notes this page has not loaded; reload the page and save again",
      };
      // An older page that never loaded the notes corrects the outcome to one that clears them.
      expect(refused(id, { outcome: "no_answer", callId: call.id })).toMatchObject(required);
      // It replaces one, or nulls one: the same.
      const edit = { outcome: "interested" as const, callId: call.id };
      expect(refused(id, { ...edit, objection: "Budget" })).toMatchObject(required);
      expect(refused(id, { ...edit, nextStep: null })).toMatchObject(required);
      // Two notes touched, only one of them read.
      const both = { ...edit, objection: "Budget", nextStep: null };
      expect(refused(id, { ...both, read: { objection: "Price" } })).toMatchObject(required);
      expect(ledger.getCall(call.id)).toMatchObject({
        outcome: "interested",
        objection: "Price",
        nextStep: "Send terms",
      });
      // What touches no saved note needs none: another outcome where they spoke,
      // a note the call has none of, the value it already has.
      expect(refused(id, { outcome: "meeting_booked", callId: call.id })).toBeNull();
      const untouched = { outcome: "meeting_booked" as const, callId: call.id };
      expect(refused(id, { ...untouched, currentProcess: "A CRM", objection: "Price" })).toBeNull();
      // Read in full, the edit goes through.
      const read = { objection: "Price", nextStep: "Send terms" };
      expect(recordCall(id, { ...both, outcome: "meeting_booked", read })).toMatchObject({
        objection: "Budget",
        currentProcess: "A CRM",
      });
      // A call with no saved notes is corrected as before, with no read at all.
      const bare = recordCall(id, { outcome: "interested", note: "Only a note" });
      expect(recordCall(id, { outcome: "no_answer", callId: bare.id }).outcome).toBe("no_answer");
    });

    it("covers the free-text note once the save says what it read of it", () => {
      const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
      const call = recordCall(id, { outcome: "interested", note: "First" });
      const noted = () => ledger.getCall(call.id)!.note;
      // A teammate rewrites the note after this panel read "First".
      recordCall(id, { outcome: "interested", callId: call.id, note: "Second" });
      const mine = { outcome: "interested" as const, callId: call.id, note: "Mine" };
      expect(refused(id, { ...mine, read: { note: "First" } })).toMatchObject({
        status: 409,
        code: "call_changed",
      });
      expect(noted()).toBe("Second");
      // A save that sends no note never trips on it, whatever it read.
      expect(refused(id, { outcome: "interested", callId: call.id, read: { note: "First" } })).toBe(
        null,
      );
      expect(noted()).toBe("Second");
      // Read again, it is written; sent again after it landed, it passes.
      expect(recordCall(id, { ...mine, read: { note: "Second" } }).note).toBe("Mine");
      expect(refused(id, { ...mine, read: { note: "Second" } })).toBeNull();
      // An older client says nothing of what it read: its note is written, as before.
      expect(recordCall(id, { ...mine, note: "Older client" }).note).toBe("Older client");
      expect(recordCall(id, { ...mine, note: "With other reads", read: {} }).note).toBe(
        "With other reads",
      );
    });

    it("covers the confirmed promises once the save says what it read of them", () => {
      const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
      const callId = ledger.insertCall({
        prospectId: id,
        startedAt: "2026-11-01T10:00:00Z",
        provider: "oneshot",
        callRef: "CA-promises",
        status: "ended",
      });
      const promised = () => ledger.getCall(callId)!.commitments;
      const both = ["Send terms", "Call Friday"];
      const save = { outcome: "interested" as const, callId };
      recordCall(id, { ...save, commitments: both });
      // A correction of a field sends no promises: the stored ones stay.
      recordCall(id, { ...save, objection: "Price" });
      expect(promised()).toEqual(both);
      // A teammate drops one after this panel read both; this panel drops the other.
      recordCall(id, { ...save, commitments: ["Send terms"] });
      const mine = { ...save, commitments: ["Call Friday"] };
      expect(refused(id, { ...mine, read: { commitments: both } })).toMatchObject({
        status: 409,
        code: "call_changed",
      });
      expect(promised()).toEqual(["Send terms"]);
      // Read again, it is written; sent again after it landed, it passes.
      expect(
        recordCall(id, { ...mine, read: { commitments: ["Send terms"] } }).commitments,
      ).toEqual(["Call Friday"]);
      expect(refused(id, { ...mine, read: { commitments: ["Send terms"] } })).toBeNull();
      // An older client says nothing of what it read: its list is written, as before.
      expect(recordCall(id, { ...save, commitments: [] }).commitments).toEqual([]);
    });

    it("answers with the hold a not-now call left, and covers it once the save says what it read", () => {
      callsOn();
      const id = enroll();
      const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
      const iso = (n: number) => `${day(n)}T00:00:00.000Z`;
      const create = { outcome: "not_now" as const, clientKey: "k-hold-0001", holdUntil: day(10) };
      const call = recordCall(id, create);
      expect(call.holdUntil).toBe(iso(10));
      // Corrected elsewhere to a later date; the first save, sent again, is answered with that one.
      const save = { outcome: "not_now" as const, callId: call.id };
      recordCall(id, { ...save, holdUntil: day(40) });
      expect(recordCall(id, create).holdUntil).toBe(iso(40));
      // A date set over a hold changed since it was read is refused.
      const stale = { ...save, holdUntil: day(60), read: { holdUntil: iso(10) } };
      expect(refused(id, stale)).toMatchObject({ status: 409, code: "call_changed" });
      expect(recordCall(id, { ...save }).holdUntil).toBe(iso(40));
      // Read again, it is set; an older client's date is set as before.
      expect(recordCall(id, { ...stale, read: { holdUntil: iso(40) } }).holdUntil).toBe(iso(60));
      expect(recordCall(id, { ...save, holdUntil: day(70) }).holdUntil).toBe(iso(70));
      // A call that is not held says nothing of a hold.
      expect(recordCall(id, { outcome: "voicemail" })).not.toHaveProperty("holdUntil");
    });

    it("a new date on a logged call moves the hold of the call's own cadence alone, once it says what it read", () => {
      callsOn();
      const id = enroll();
      enrollInCadence({ prospectId: id, playName: OTHER_PLAY });
      const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
      const iso = (n: number) => `${day(n)}T00:00:00.000Z`;
      const held = (play: string) =>
        (ledger.getCadence(id, play) as unknown as { held_until: string }).held_until;
      // The first log holds every active cadence the person is in.
      const call = recordCall(id, { outcome: "not_now", playName: PLAY, holdUntil: day(10) });
      expect([held(PLAY), held(OTHER_PLAY)]).toEqual([iso(10), iso(10)]);
      const save = { outcome: "not_now" as const, callId: call.id };
      // A correction that read the call's hold moves that one: the answer and the check name it.
      const moved = recordCall(id, { ...save, holdUntil: day(40), read: { holdUntil: iso(10) } });
      expect(moved.holdUntil).toBe(iso(40));
      expect([held(PLAY), held(OTHER_PLAY)]).toEqual([iso(40), iso(10)]);
      // An older-shape correction, with nothing read, holds every one as before.
      recordCall(id, { ...save, holdUntil: day(50) });
      expect([held(PLAY), held(OTHER_PLAY)]).toEqual([iso(50), iso(50)]);

      // A call with no cadence of its own answers with the longest not-now hold
      // the person has, and a correction moves that cadence.
      const bare = recordCall(id, { outcome: "not_now", holdUntil: day(55) });
      expect(bare.playName).toBeNull();
      expect(bare.holdUntil).toBe(iso(55));
      recordCall(id, { ...save, holdUntil: day(60), read: { holdUntil: iso(55) } });
      const read = { holdUntil: iso(60) };
      const edit = { outcome: "not_now" as const, callId: bare.id, holdUntil: day(70), read };
      expect(recordCall(id, edit).holdUntil).toBe(iso(70));
      expect([held(PLAY), held(OTHER_PLAY)]).toEqual([iso(70), iso(55)]);
    });

    it("a new date on a call whose own cadence has ended is set nowhere, and the answer says so", () => {
      callsOn();
      const id = enroll();
      enrollInCadence({ prospectId: id, playName: OTHER_PLAY });
      const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
      const iso = (n: number) => `${day(n)}T00:00:00.000Z`;
      const held = (play: string) =>
        (ledger.getCadence(id, play) as unknown as { held_until: string | null }).held_until;
      const call = recordCall(id, { outcome: "not_now", playName: PLAY, holdUntil: day(10) });
      const save = { outcome: "not_now" as const, callId: call.id };
      const moved = recordCall(id, { ...save, holdUntil: day(20), read: { holdUntil: iso(10) } });
      expect(moved).not.toHaveProperty("holdNotSet");
      // The call's cadence ends; the person is still in another one.
      ledger.setCadenceStatus({ prospectId: id, playName: PLAY, status: "completed" });
      const read = { holdUntil: recordCall(id, save).holdUntil ?? null };
      const unset = recordCall(id, { ...save, holdUntil: day(40), read });
      expect(unset.holdNotSet).toEqual({ elsewhere: true });
      expect(held(OTHER_PLAY)).toBe(iso(10));
      expect(held(PLAY)).not.toBe(iso(40));
      // With no other active cadence it says that too.
      ledger.setCadenceStatus({ prospectId: id, playName: OTHER_PLAY, status: "completed" });
      expect(recordCall(id, { ...save, holdUntil: day(50), read }).holdNotSet).toEqual({
        elsewhere: false,
      });
    });

    it("a call with no cadence of its own holds an active one, never one that has ended", () => {
      callsOn();
      const id = enroll();
      enrollInCadence({ prospectId: id, playName: OTHER_PLAY });
      const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
      const iso = (n: number) => `${day(n)}T00:00:00.000Z`;
      const held = (play: string) =>
        (ledger.getCadence(id, play) as unknown as { held_until: string | null }).held_until;
      const bare = recordCall(id, { outcome: "not_now", holdUntil: day(10) });
      expect(bare.playName).toBeNull();
      // The other cadence is held longer, then ends: it is no longer the one a correction moves.
      const longer = { prospectId: id, playName: OTHER_PLAY, until: iso(50), reason: "not-now" };
      ledger.holdCadence(longer);
      const save = { outcome: "not_now" as const, callId: bare.id };
      expect(recordCall(id, save).holdUntil).toBe(iso(50));
      ledger.setCadenceStatus({ prospectId: id, playName: OTHER_PLAY, status: "completed" });
      expect(recordCall(id, save).holdUntil).toBe(iso(10));
      const moved = recordCall(id, { ...save, holdUntil: day(30), read: { holdUntil: iso(10) } });
      expect(moved).toMatchObject({ holdUntil: iso(30) });
      expect(moved).not.toHaveProperty("holdNotSet");
      expect(held(PLAY)).toBe(iso(30));
    });

    it("an outcome corrected to not now holds every active cadence, as a first log does", () => {
      callsOn();
      const id = enroll();
      enrollInCadence({ prospectId: id, playName: OTHER_PLAY });
      const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
      const iso = (n: number) => `${day(n)}T00:00:00.000Z`;
      const held = (play: string) =>
        (ledger.getCadence(id, play) as unknown as { held_until: string | null }).held_until;
      const missed = recordCall(id, { outcome: "voicemail", playName: PLAY });
      expect([held(PLAY), held(OTHER_PLAY)]).toEqual([null, null]);
      // A new decision about the person, whatever the save read of the hold.
      const corrected = recordCall(id, {
        outcome: "not_now",
        callId: missed.id,
        holdUntil: day(20),
        read: { outcome: "voicemail", holdUntil: null },
      });
      expect([held(PLAY), held(OTHER_PLAY)]).toEqual([iso(20), iso(20)]);
      // The answer names the call's own cadence's hold; a later date on it moves that one alone.
      expect(corrected.holdUntil).toBe(iso(20));
      const save = { outcome: "not_now" as const, callId: missed.id };
      recordCall(id, { ...save, holdUntil: day(30), read: { holdUntil: iso(20) } });
      expect([held(PLAY), held(OTHER_PLAY)]).toEqual([iso(30), iso(20)]);
    });

    it("is refused when the outcome it replaces is not the one it read", () => {
      const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
      const call = logged(id);
      recordCall(id, { outcome: "not_interested", callId: call.id });
      // A panel still showing "interested" saves a note: it would put the old outcome back.
      const stale = {
        outcome: "interested" as const,
        callId: call.id,
        read: { outcome: "interested" as const },
      };
      expect(refused(id, stale)).toMatchObject({ status: 409, code: "call_changed" });
      expect(ledger.getCall(call.id)!.outcome).toBe("not_interested");
      // Picking the stored outcome is no conflict.
      expect(refused(id, { ...stale, outcome: "not_interested" })).toBeNull();
    });

    it("is refused when it would clear, by its outcome, a note changed since it was read", () => {
      const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
      const call = logged(id);
      recordCall(id, {
        outcome: "interested",
        callId: call.id,
        nextStep: "Call Friday",
        read: { nextStep: "Send terms" },
      });
      // Corrected to a voicemail from a panel that read the older next step.
      const read = { outcome: "interested" as const, objection: "Price", currentProcess: null };
      const stale = { outcome: "voicemail" as const, callId: call.id };
      expect(refused(id, { ...stale, read: { ...read, nextStep: "Send terms" } })).toMatchObject({
        status: 409,
        code: "call_changed",
      });
      expect(ledger.getCall(call.id)).toMatchObject({
        outcome: "interested",
        nextStep: "Call Friday",
      });
      const cleared = recordCall(id, { ...stale, read: { ...read, nextStep: "Call Friday" } });
      expect(cleared.outcome).toBe("voicemail");
      expect(cleared).not.toHaveProperty("nextStep");
    });
  });

  it("only the member who placed a call, or an owner, writes its confirmed notes", () => {
    const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
    const at = new Date();
    const jo = recordCall(id, { outcome: "interested", objection: "Price" }, at, "jo@acme.test");
    const asSam = (req: Parameters<typeof recordCall>[1]) => {
      try {
        recordCall(id, req, at, "sam@acme.test");
      } catch (err) {
        return err as { message: string; status: number };
      }
      return null;
    };
    const edit = { outcome: "interested" as const, callId: jo.id, read: { objection: "Price" } };
    // A teammate sets, replaces or clears none of them, by the field or by an outcome where nobody spoke.
    for (const req of [
      { ...edit, nextStep: "Send terms" },
      { ...edit, objection: "Budget" },
      { ...edit, objection: null },
      { ...edit, outcome: "no_answer" as const },
    ])
      expect(asSam(req)).toMatchObject({
        status: 403,
        message:
          "only the member who placed this call, or an owner, can change its objection, current process or next step",
      });
    expect(ledger.getCall(jo.id)).toMatchObject({ outcome: "interested", objection: "Price" });
    expect(ledger.getCall(jo.id)).not.toHaveProperty("nextStep");
    // The outcome and the note stay a teammate's to correct, and a note sent as it stands.
    expect(asSam({ ...edit, outcome: "meeting_booked", note: "Booked", objection: "Price" })).toBe(
      null,
    );
    expect(ledger.getCall(jo.id)).toMatchObject({
      outcome: "meeting_booked",
      note: "Booked",
      objection: "Price",
    });
    // The caller, however their email is cased, and an owner may.
    const own = { ...edit, outcome: "meeting_booked" as const, objection: "Budget" };
    expect(recordCall(id, own, at, "Jo@Acme.test").objection).toBe("Budget");
    const byOwner = { outcome: "meeting_booked" as const, callId: jo.id, nextStep: "Call" };
    expect(recordCall(id, byOwner, at, "ann@acme.test", "owner").nextStep).toBe("Call");
  });

  it("a call with no recorded member is the owner's: a member writes none of its confirmed notes", () => {
    const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
    const at = new Date();
    // The local owner's own log: a single-user install, or before members were added.
    const own = recordCall(id, { outcome: "interested", objection: "Price" });
    expect(ledger.getCall(own.id)!.member ?? null).toBeNull();
    const edit = { outcome: "interested" as const, callId: own.id, read: { objection: "Price" } };
    for (const req of [
      { ...edit, nextStep: "Send terms" },
      { ...edit, objection: "Budget" },
      { ...edit, objection: null },
      { ...edit, outcome: "no_answer" as const },
    ])
      expect(() => recordCall(id, req, at, "sam@acme.test")).toThrow(
        expect.objectContaining({
          status: 403,
          message:
            "only the member who placed this call, or an owner, can change its objection, current process or next step",
        }),
      );
    expect(ledger.getCall(own.id)).toMatchObject({ outcome: "interested", objection: "Price" });
    // The outcome is still a member's to correct.
    expect(
      recordCall(id, { ...edit, outcome: "meeting_booked" }, at, "sam@acme.test").outcome,
    ).toBe("meeting_booked");
    // The local owner, with no members configured, edits as before; so does a listed owner.
    const mine = { ...edit, outcome: "meeting_booked" as const };
    expect(recordCall(id, { ...mine, objection: "Budget" }).objection).toBe("Budget");
    expect(
      recordCall(id, { ...mine, read: {}, nextStep: "Call" }, at, "ann@acme.test", "owner")
        .nextStep,
    ).toBe("Call");
    expect(
      recordCall(id, {
        outcome: "no_answer",
        callId: own.id,
        read: { objection: "Budget", nextStep: "Call" },
      }),
    ).not.toHaveProperty("objection");
  });

  it("keeps none for a call where nobody was reached", () => {
    const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
    const missed = recordCall(id, { outcome: "no_answer", objection: "Too busy" });
    expect(missed).not.toHaveProperty("objection");
    const spoke = recordCall(id, { outcome: "interested", nextStep: "Send two examples" });
    // Corrected to a voicemail: what was confirmed of a conversation goes.
    const corrected = recordCall(id, {
      outcome: "voicemail",
      callId: spoke.id,
      read: { nextStep: "Send two examples" },
    });
    expect(corrected).not.toHaveProperty("nextStep");
  });
});

describe("demo briefs", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reads a saved brief and never generates an absent or regenerated one", async () => {
    vi.stubEnv("ONESHOT_GTM_DEMO", "1");
    callsOn();
    const id = ledger.upsertProspect({ name: "Dana", email: "dana@acme.test" });
    await expect(callBriefFor({ prospectId: id })).rejects.toThrow("No saved call brief");
    ledger.saveCallBrief({ prospectId: id, playName: null, brief: JSON.parse(BRIEF_JSON) });
    expect(await callBriefFor({ prospectId: id })).toEqual(JSON.parse(BRIEF_JSON));
    await expect(callBriefFor({ prospectId: id, regenerate: true })).rejects.toThrow(
      "No saved call brief",
    );
    expect(prompts).toHaveLength(0);
  });

  it("serves a saved brief whose context has since changed", async () => {
    vi.stubEnv("ONESHOT_GTM_DEMO", "1");
    callsOn();
    const id = ledger.upsertProspect({ name: "Dana", email: "dana@acme.test" });
    const stale = { ...JSON.parse(BRIEF_JSON), contextKey: "an-earlier-context" };
    ledger.saveCallBrief({ prospectId: id, playName: null, brief: stale });
    expect(await callBriefFor({ prospectId: id })).toEqual(stale);
    expect(prompts).toHaveLength(0);
  });

  it("does not generate a missing cadence call preview", async () => {
    vi.stubEnv("ONESHOT_GTM_DEMO", "1");
    callsOn();
    const id = enroll();
    atCallStep(id);
    await expect(callBriefFor({ prospectId: id, playName: PLAY })).rejects.toThrow(
      "No saved call brief",
    );
    expect(prompts).toHaveLength(0);
  });
});

describe("call script techniques", () => {
  it("deterministically splits prospects across scriptArms and honors a pinned scriptStyle", async () => {
    const { callTechniqueFor } = await import("../src/_call-technique.ts");
    const splitCfg = { calls: { enabled: true, scriptStyle: "split" as const } };
    const seen = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const key = `person-${i}@example.test`;
      const arm = callTechniqueFor(splitCfg, key);
      expect(callTechniqueFor(splitCfg, key)).toBe(arm);
      seen.add(arm);
    }
    expect(seen.size).toBe(6);
    expect(
      callTechniqueFor({ calls: { enabled: true, scriptStyle: "dos" } }, "any@example.test"),
    ).toBe("dos");
    const subset = new Set<string>();
    for (let i = 0; i < 30; i++) {
      subset.add(
        callTechniqueFor(
          { calls: { enabled: true, scriptStyle: "split", scriptArms: ["dos", "callout"] } },
          `sub-${i}@example.test`,
        ),
      );
    }
    expect([...subset].toSorted()).toEqual(["callout", "dos"]);
  });

  it("parses DOS beats, does not flag 'mind if I' on phone openers, and attributes logged calls", async () => {
    callsOn(undefined, { scriptStyle: "dos" });
    const id = ledger.upsertProspect({ name: "Dana Smith", email: "dana@acme.test" });
    responses.push(
      JSON.stringify({
        ...JSON.parse(BRIEF_JSON),
        opener:
          "Hey Dana, it's Sam over at Widgets. I know I'm catching you out of the blue, do you mind if I grab half a minute?",
        interrupt: "Remind me, are renewals still in your swim lane?",
        contract: "Feel free to cut me off if this isn't in your wheelhouse.",
        background: "Quick background on us, we automate renewal checks.",
        postBookQuestion: "Last thing so we make that chat useful, what breaks most today?",
      }),
    );
    const brief = await callBriefFor({ prospectId: id });
    expect(brief.technique).toBe("dos");
    expect(brief.interrupt).toContain("swim lane");
    expect(brief.contract).toContain("cut me off");
    expect(brief.background).toContain("Quick background");
    expect(brief.postBookQuestion).toContain("make that chat useful");
    expect(prompts[0]).toContain("TECHNIQUE: dos");
    expect(callBriefFlags(brief)).not.toContain("banned-cta:mind-if-i");

    // Logging without an explicit scriptTechnique inherits the cached brief's technique for the same play.
    const logged = recordCall(id, { outcome: "interested", durationSec: 120 });
    expect(logged.scriptTechnique).toBe("dos");

    // A different play does not inherit another play's cached brief technique.
    const otherPlay = recordCall(id, { outcome: "interested", playName: "other-play" });
    expect(otherPlay.scriptTechnique).toBeUndefined();

    // Explicit scriptTechnique overrides cache when supplied.
    const explicit = recordCall(id, {
      outcome: "meeting_booked",
      durationSec: 210,
      scriptTechnique: "callout",
    });
    expect(explicit.scriptTechnique).toBe("callout");
  });

  it("lets a caller switch technique per prospect and keeps the manual pick on reopen", async () => {
    callsOn(undefined, { scriptStyle: "dos" });
    const id = ledger.upsertProspect({ name: "Melisa Reed", email: "melisa@acme.test" });
    responses.push(BRIEF_JSON, BRIEF_JSON, BRIEF_JSON, BRIEF_JSON);

    const initial = await callBriefFor({ prospectId: id });
    expect(initial.technique).toBe("dos");
    expect(initial.techniqueOverride).toBeUndefined();
    expect(prompts).toHaveLength(1);

    const switched = await callBriefFor({ prospectId: id, technique: "callout" });
    expect(switched.technique).toBe("callout");
    expect(switched.techniqueOverride).toBe(true);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("TECHNIQUE: callout");

    const reopened = await callBriefFor({ prospectId: id });
    expect(reopened.technique).toBe("callout");
    expect(reopened.techniqueOverride).toBe(true);
    expect(prompts).toHaveLength(2);
    expect(recordCall(id, { outcome: "interested" }).scriptTechnique).toBe("callout");

    // Inheriting an override across an automatic rebuild keeps techniqueOverride even if the
    // workspace default temporarily matches it.
    callsOn(undefined, { scriptStyle: "callout" });
    ledger.upsertProspect({ name: "Melisa Reed", email: "melisa@acme.test", title: "VP Ops" });
    const rebuilt = await callBriefFor({ prospectId: id });
    expect(rebuilt.technique).toBe("callout");
    expect(rebuilt.techniqueOverride).toBe(true);
    expect(prompts).toHaveLength(3);

    callsOn(undefined, { scriptStyle: "dos" });
    const stillOverridden = await callBriefFor({ prospectId: id });
    expect(stillOverridden.technique).toBe("callout");
    expect(stillOverridden.techniqueOverride).toBe(true);
    expect(prompts).toHaveLength(3);

    const backToDefault = await callBriefFor({ prospectId: id, technique: "dos" });
    expect(backToDefault.technique).toBe("dos");
    expect(backToDefault.techniqueOverride).toBeUndefined();
    expect(prompts).toHaveLength(4);
  });
});

/** A captured prompt without its first line, the system prompt's stand-in. */
const userOf = (prompt: string) => prompt.slice(prompt.indexOf("\n") + 1);

describe("the call guide on a named offer and approved terms", () => {
  const NAMED = {
    id: "vendor-renewals",
    name: "Vendor renewals",
    problem: "vendor contracts renew unread because nobody owns the dates",
    question: "when a vendor contract comes up for renewal, who reads it first?",
    work: "review an agreed batch of renewals and flag the ones worth renegotiating",
    verify: "renewals renegotiated, counted against last year's contract prices",
  };
  const PILOT = "A four-week pilot on one agreed batch at $2,000.";
  const GUIDE = {
    discovery: "So, uh, when one of your vendor contracts comes up, who actually reads it first?",
    ifConfirmed:
      "Then what I'd suggest is we take one batch of renewals and flag the ones worth another look. We'd agree up front what counts as renegotiated.",
    exit: "Totally fair, sounds like you have it covered. What does that review look like today?",
  };
  const brief = (extra: Record<string, unknown>) =>
    JSON.stringify({ ...JSON.parse(BRIEF_JSON), ...GUIDE, ...extra });
  /** The fitted offer on the cadence, under the named offer's current version. */
  const fit = (id: number, extra: Record<string, unknown> = {}, named = NAMED) =>
    ledger.setCadenceOffer({
      prospectId: id,
      playName: PLAY,
      offer: {
        offer: "Renegotiate the renewals due this quarter",
        steps: "a list in a week",
        return: "renewals signed at a lower price",
        evidence: ["40 vendors renew yearly"],
        level: "researched",
        named: { id: named.id, version: ledger.ensureNamedOfferVersion(named) },
        value: "could cut what the renewals due this quarter cost",
        stall: "nobody may own the renewal dates since finance was reorganised",
        verify: "renewals renegotiated, counted against last year's prices",
        terms: PILOT,
        hypotheses: ["renewal dates live in one person's calendar"],
        ...extra,
      },
      origin: "derived",
    });

  it("adds nothing to the brief while neither is configured", async () => {
    callsOn();
    const id = enroll();
    ledger.setCadenceOffer({
      prospectId: id,
      playName: PLAY,
      offer: { offer: "Audit your renewals", steps: "a list in a week", evidence: ["a fact"] },
      origin: "derived",
    });
    // A reply carrying the guide's lines anyway: none is read.
    const funded = "Yeah, so quick background, we raised a $40M Series B last year.";
    responses.push(
      brief({ pricing: "It's $500 a month.", background: funded }),
      brief({ background: funded }),
    );
    const plain = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts[0]).toMatch(/^prompt:call-brief\n/);
    expect(prompts[0]).not.toMatch(/NAMED OFFER|OFFER FIT|APPROVED TERMS/);
    for (const key of ["discovery", "ifConfirmed", "exit", "pricing"])
      expect(plain).not.toHaveProperty(key);
    // No guide, no price check: the brief's flags are what they always were.
    expect(plain.flags).not.toContain("price-not-approved");
    // With approved terms the same inputs gain one block, and nothing else moves.
    cfg = { ...cfg, approvedTerms: [PILOT] };
    const guided = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(guided.contextKey).not.toBe(plain.contextKey);
    expect(prompts[1]).toMatch(/^prompt:call-brief\+call-guide\n/);
    const block = `\n\nAPPROVED TERMS (the only commercial terms and prices to say, exactly as written):\n- ${PILOT}`;
    expect(userOf(prompts[1]!)).toContain(block);
    expect(userOf(prompts[1]!).replace(block, "")).toBe(userOf(prompts[0]!));
    expect(guided.flags).toContain("price-not-approved");
  });

  it("feeds the named offer as it was fitted, the fit and the terms, and reads the four lines", async () => {
    callsOn();
    cfg = { ...cfg, offers: [NAMED], approvedTerms: [PILOT] };
    const id = enroll();
    fit(id);
    // Edited since the offer was fitted: the call tests the wording it was fitted from.
    cfg = { ...cfg, offers: [{ ...NAMED, question: "who owns renewals?" }] };
    responses.push(brief({ pricing: `Sure, so it's simple. ${PILOT}` }));
    const out = await callBriefFor({ prospectId: id, playName: PLAY });
    // Read again, served from the stored brief.
    await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts[0]).toContain(
      [
        "NAMED OFFER (the offer this call tests; its problem is a hypothesis until they confirm it):",
        `- Problem to test: ${NAMED.problem}`,
        `- Discovery question: ${NAMED.question}`,
        `- Work if they confirm: ${NAMED.work}`,
        `- How they verify success: ${NAMED.verify}`,
        "",
        "OFFER FIT (this firm; the research line is fact, every other line a hypothesis to test, never to state):",
        "- Shown by research: 40 vendors renew yearly",
        "- Could recover: could cut what the renewals due this quarter cost",
        "- May have stalled because: nobody may own the renewal dates since finance was reorganised",
        "- They would verify by: renewals renegotiated, counted against last year's prices",
        "- Still to test: renewal dates live in one person's calendar",
        `- Terms it would run under: ${PILOT}`,
        "",
        "APPROVED TERMS (the only commercial terms and prices to say, exactly as written):",
        `- ${PILOT}`,
      ].join("\n"),
    );
    // The pricing line is the term as the founder wrote it, never the model's sentence.
    expect(out).toMatchObject({ ...GUIDE, pricing: PILOT });
    expect(out.flags).not.toContain("price-not-approved");
    // Reading a brief writes nothing: the edit is a version once an offer is fitted from it.
    expect(ledger.getNamedOfferVersion({ id: NAMED.id, version: 2 })).toBeNull();
  });

  it("is written again when the terms change or a conversation is confirmed", async () => {
    callsOn();
    cfg = { ...cfg, offers: [NAMED], approvedTerms: [PILOT] };
    const id = enroll();
    fit(id);
    responses.push(brief({}), brief({}), brief({}));
    const first = await callBriefFor({ prospectId: id, playName: PLAY });
    expect((await callBriefFor({ prospectId: id, playName: PLAY })).contextKey).toBe(
      first.contextKey,
    );
    cfg = { ...cfg, approvedTerms: [PILOT, "Month to month after the pilot."] };
    const termed = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(termed.contextKey).not.toBe(first.contextKey);
    recordCall(id, {
      outcome: "not_now",
      playName: PLAY,
      objection: "Finance signs every renewal already",
      currentProcess: "A shared calendar of renewal dates",
      nextStep: "Call back after the audit",
    });
    const after = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(after.contextKey).not.toBe(termed.contextKey);
    // The confirmed notes reach the guide through the prior-calls block, once.
    expect(prompts[2]).toContain("  Objection: Finance signs every renewal already");
    expect(prompts[2]).toContain("  Current process: A shared calendar of renewal dates");
    expect(prompts[2]!.match(/Current process:/g)).toHaveLength(1);
  });

  it("the shipped guide reads the latest confirmed conversation from PRIOR CALLS", async () => {
    const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
    const guide = actual.loadPrompt("call-brief", { sections: ["call-guide"] });
    expect(guide).toContain(
      "When PRIOR CALLS lists a conversation, ask what its latest Objection, Current process and Next step leave open",
    );
    expect(guide).toContain('"discovery":"","ifConfirmed":"","exit":"","pricing":""');
    expect(actual.loadPrompt("call-brief")).not.toMatch(/ifConfirmed|NAMED OFFER|APPROVED TERMS/);
  });

  it("a pricing question with no approved terms gets the deferral, whatever the model wrote", async () => {
    callsOn();
    cfg = { ...cfg, offers: [NAMED] };
    const id = enroll();
    fit(id, { terms: undefined });
    responses.push(
      brief({ pricing: "Usually it's about 2k a month." }),
      brief({ pricing: "Honestly, let's scope it first." }),
      brief({ pricing: "" }),
    );
    expect(prompts[0] ?? "").not.toContain("APPROVED TERMS");
    for (const regenerate of [false, true, true]) {
      const out = await callBriefFor({ prospectId: id, playName: PLAY, regenerate });
      expect(out.pricing).toBe(PRICING_DEFERRAL);
      expect(out.flags).not.toContain("price-not-approved");
    }
    expect(PRICING_DEFERRAL).not.toMatch(/\d/);
  });

  it("with approved terms the pricing line is one entry as written: the model only picks which", async () => {
    callsOn();
    const MONTHLY = "Month to month after the pilot, 1,500 per month.";
    cfg = { ...cfg, offers: [NAMED], approvedTerms: [PILOT, MONTHLY] };
    const id = enroll();
    fit(id);
    const picked = async (pricing: string) => {
      responses.push(brief({ pricing }));
      const out = await callBriefFor({ prospectId: id, playName: PLAY, regenerate: true });
      expect(out.flags).not.toContain("price-not-approved");
      return out.pricing;
    };
    // Named whole, in other case and spacing.
    expect(await picked(MONTHLY)).toBe(MONTHLY);
    expect(await picked("month to month after the pilot,  1,500 per month")).toBe(MONTHLY);
    // Wrapped in a sentence, reworded, invented or missing: the offer's own term.
    expect(await picked(`Sure, so. ${MONTHLY} That's it.`)).toBe(PILOT);
    expect(await picked("It's two grand, so $2,000 all in, or 20% off if you sign now.")).toBe(
      PILOT,
    );
    expect(await picked("")).toBe(PILOT);
    // No pick and no term on the offer: the deferral, never a term nobody chose.
    fit(id, { terms: undefined, offer: "Renegotiate next quarter's renewals" });
    expect(await picked("about 2k a month")).toBe(PRICING_DEFERRAL);
    expect(await picked(PILOT)).toBe(PILOT);
  });

  it("a price in a spoken line that is not an approved term raises price-not-approved", async () => {
    callsOn();
    cfg = { ...cfg, offers: [NAMED], approvedTerms: [PILOT] };
    const id = enroll();
    fit(id);
    responses.push(
      brief({ ifConfirmed: "We'd do one batch at about 2k a month and agree what counts first." }),
      brief({ offer: `So basically we take one batch. ${PILOT}` }),
    );
    const flagged = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(flagged.flags).toContain("price-not-approved");
    // The approved term as written, in any line, is not a flagged price.
    const quoted = await callBriefFor({ prospectId: id, playName: PLAY, regenerate: true });
    expect(quoted.flags).not.toContain("price-not-approved");
    // The check itself: on with the guide (even with no terms), off without it.
    const spoken = parseCallBrief(brief({}), {
      firstName: "Dana",
      fullName: "Dana Smith",
      founderName: "Sam",
      product: null,
      offer: null,
      emailed: false,
    });
    const priced = { ...spoken, offer: `So basically. ${PILOT}` };
    expect(callBriefFlags(priced, [PILOT])).not.toContain("price-not-approved");
    expect(callBriefFlags(priced, [])).toContain("price-not-approved");
    expect(callBriefFlags(priced)).not.toContain("price-not-approved");
  });

  it("hears a price in the ways one is said with a digit, and not in a count or a year", () => {
    const said = [
      "it's $500",
      "that's € 40 each",
      "USD 500 to start",
      "around 500 dollars",
      "about 2k a month",
      "1.5k per seat",
      "1,500 per month",
      "40/user",
      "20% off the first quarter",
      "10 percent off",
      "we could do a discount",
      "there's a free trial",
      "It is about 500 a month",
      "We do it for 2,000 flat",
      "first month free",
      "a free month to start",
      "dollars 500 would cover it",
    ];
    for (const line of said) expect(saysUnapprovedPrice(line, []), line).toBe(true);
    const unsaid = [
      "you have 40 vendors and 3 sites",
      "since 2020 you've grown to 1,200 staff",
      "give me 30 seconds",
      "10 to 15 minutes, maybe 2 calls a month",
      "about 20% of renewals slip",
      "a team of 5 m and a",
      "24/7 cover",
      "a flat structure of 3 teams",
      // Number words are not parsed.
      "five hundred dollars",
    ];
    for (const line of unsaid) expect(saysUnapprovedPrice(line, []), line).toBe(false);
    // An approved term is exempt only as written, whole.
    expect(saysUnapprovedPrice(`Sure. ${PILOT}`, [PILOT])).toBe(false);
    expect(saysUnapprovedPrice("A four-week pilot at $2,000.", [PILOT])).toBe(true);
    expect(saysUnapprovedPrice(`${PILOT} Or $1,800 if you sign today.`, [PILOT])).toBe(true);
    // The approved amount with another billing unit after it is another price.
    const flat = "$2,000 for the pilot";
    expect(saysUnapprovedPrice("It's $2,000 for the pilot.", [flat])).toBe(false);
    expect(saysUnapprovedPrice("It's $2,000 per month.", [flat])).toBe(true);
    const bare = "A pilot at $2,000";
    expect(saysUnapprovedPrice(`${bare} to start.`, [bare])).toBe(false);
    expect(saysUnapprovedPrice(`${bare} per month.`, [bare])).toBe(true);
    // A currency code or word with a billing unit after it is one price.
    expect(saysUnapprovedPrice("It's 100 USD to start.", ["100 USD"])).toBe(false);
    expect(saysUnapprovedPrice("It's 100 USD per month.", ["100 USD"])).toBe(true);
    expect(saysUnapprovedPrice("So 2,000 dollars a year.", ["2,000 dollars"])).toBe(true);
    expect(saysUnapprovedPrice("So 2,000 dollars a year.", ["2,000 dollars a year"])).toBe(false);
    // One approved term inside another, in either order: the longer one is still exempt whole.
    const inner = "one agreed batch at $2,000";
    for (const terms of [
      [inner, PILOT],
      [PILOT, inner],
    ]) {
      expect(saysUnapprovedPrice(`Sure. ${PILOT}`, terms), terms[0]).toBe(false);
      expect(saysUnapprovedPrice(`${PILOT} Or $1,800 today.`, terms), terms[0]).toBe(true);
    }
  });

  it("a play that makes no offer gets no guide, whatever is configured", async () => {
    callsOn();
    const id = enroll();
    ledger.upsertProspect({ name: "Lee Park", email: "lee@acme.test", phone: "+15126531199" });
    responses.push(BRIEF_JSON, brief({}), brief({}), brief({}));
    const before = await callBriefFor({ prospectId: id, playName: PLAY });
    cfg = { ...cfg, offers: [NAMED], approvedTerms: [PILOT], noOfferPlays: [PLAY] };
    const off = await callBriefFor({ prospectId: id, playName: PLAY });
    // The same prompt and the same key as with nothing configured: nothing is rewritten.
    expect(off.contextKey).toBe(before.contextKey);
    expect(prompts).toHaveLength(1);
    expect(off).not.toHaveProperty("pricing");
    // A shipped no-offer play, and a prospect in no play at all.
    registerSequence({ playName: "multiplier", steps: effectiveSequence(PLAY)!.steps });
    const other = ledger.upsertProspect({ name: "Ari Cole", email: "ari@acme.test" });
    enrollInCadence({ prospectId: other, playName: "multiplier" });
    for (const input of [
      { prospectId: other, playName: "multiplier" },
      { prospectId: ledger.upsertProspect({ name: "Lee Park", email: "lee@acme.test" }) },
    ]) {
      const out = await callBriefFor(input);
      expect(out).not.toHaveProperty("pricing");
      expect(out).not.toHaveProperty("discovery");
    }
    expect(prompts.slice(1).join("\n")).not.toMatch(/APPROVED TERMS|call-guide/);
    // The play makes offers again: the guide is back.
    cfg = { ...cfg, noOfferPlays: [] };
    expect((await callBriefFor({ prospectId: id, playName: PLAY })).pricing).toBe(PRICING_DEFERRAL);
  });

  it("writes no named-offer block when the version the offer was fitted from cannot be read", async () => {
    callsOn();
    cfg = { ...cfg, offers: [NAMED] };
    const id = enroll();
    // Fitted from a version this ledger never stored, as on a row moved from another workspace.
    ledger.setCadenceOffer({
      prospectId: id,
      playName: PLAY,
      offer: {
        offer: "Renegotiate the renewals due this quarter",
        steps: "a list in a week",
        evidence: ["40 vendors renew yearly"],
        named: { id: NAMED.id, version: 9 },
        hypotheses: ["renewal dates live in one person's calendar"],
      },
      origin: "derived",
    });
    responses.push(BRIEF_JSON);
    const out = await callBriefFor({ prospectId: id, playName: PLAY });
    // Today's wording is not shown under the older version's name.
    expect(prompts[0]).not.toContain("NAMED OFFER (");
    expect(prompts[0]).not.toContain(NAMED.question);
    expect(out).not.toHaveProperty("discovery");
    expect(prompts[0]).toContain("- Still to test: renewal dates live in one person's calendar");
    expect(out.offerSnapshot?.named).toEqual({ id: NAMED.id, version: 9 });
  });

  it("calls an offer's evidence fact only for an offer written from research", async () => {
    callsOn();
    cfg = { ...cfg, offers: [NAMED], approvedTerms: [PILOT] };
    const id = enroll();
    fit(id);
    responses.push(brief({}), brief({}));
    const researched = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts[0]).toContain("- Shown by research: 40 vendors renew yearly");
    expect(researched.facts).toEqual(["40 vendors renew yearly"]);
    // Written from the role: its evidence was never checked against the research.
    fit(id, { level: "role" });
    const role = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(prompts[1]).not.toContain("Shown by research");
    expect(prompts[1]).toContain("- Still to test: renewal dates live in one person's calendar");
    expect(role).not.toHaveProperty("facts");
    // The call still keeps the offer whole, its evidence included.
    expect(role.offerSnapshot?.evidence).toEqual(["40 vendors renew yearly"]);
  });

  it("writes the brief again when the facts it lists change, and keeps it while they do not", async () => {
    callsOn();
    // No named offers or approved terms: the facts reach no prompt, only the panel.
    const id = enroll();
    const researched = (evidence: string[]) =>
      ledger.setCadenceOffer({
        prospectId: id,
        playName: PLAY,
        offer: {
          offer: "Audit your renewals",
          steps: "a list in a week",
          evidence,
          level: "researched",
        },
        origin: "derived",
      });
    researched(["40 vendors renew yearly"]);
    responses.push(BRIEF_JSON, BRIEF_JSON);
    const first = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(first.facts).toEqual(["40 vendors renew yearly"]);
    // The same evidence saved again: the stored brief stands.
    researched(["40 vendors renew yearly"]);
    expect((await callBriefFor({ prospectId: id, playName: PLAY })).contextKey).toBe(
      first.contextKey,
    );
    expect(prompts).toHaveLength(1);
    // Other evidence under the same offer text: a new brief, listing it.
    researched(["52 vendors renew yearly"]);
    const next = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(next.contextKey).not.toBe(first.contextKey);
    expect(next.facts).toEqual(["52 vendors renew yearly"]);
    expect(prompts[1]).toBe(prompts[0]);
  });

  it("asks the named offer's own question when the model gives none", async () => {
    callsOn();
    cfg = { ...cfg, offers: [NAMED] };
    const id = enroll();
    fit(id, { terms: undefined });
    responses.push(BRIEF_JSON);
    const out = await callBriefFor({ prospectId: id, playName: PLAY });
    expect(out.discovery).toBe(NAMED.question);
    expect(out).not.toHaveProperty("ifConfirmed");
    expect(out).not.toHaveProperty("exit");
  });

  it("a call logged by ref after its brief was replaced still carries the named offer", async () => {
    callsOn();
    cfg = { ...cfg, offers: [NAMED], approvedTerms: [PILOT] };
    const id = enroll();
    atCallStep(id);
    fit(id);
    responses.push(brief({}), brief({}));
    const read = (await callBriefFor({ prospectId: id, playName: PLAY })).offerSnapshot!;
    // Refitted while the call is on: the same offer text, another version and assumption.
    const edited = { ...NAMED, work: "review every renewal" };
    cfg = { ...cfg, offers: [edited] };
    fit(id, { hypotheses: ["finance already reads each renewal"] }, edited);
    const next = (await callBriefFor({ prospectId: id, playName: PLAY })).offerSnapshot!;
    // Same version key, so only the ref tells the brief read from the one that replaced it.
    expect(next.key).toBe(read.key);
    expect(next.ref).not.toBe(read.ref);
    expect(next.named).toEqual({ id: NAMED.id, version: 2 });
    const logged = recordCall(id, {
      outcome: "no_answer",
      playName: PLAY,
      currentStep: null,
      offerRef: read.ref,
      offerKey: read.key,
    });
    expect(ledger.getCallOffer(logged.id)).toEqual(read);
    expect(ledger.getCallOffer(logged.id)).toMatchObject({
      named: { id: NAMED.id, version: 1 },
      hypotheses: ["renewal dates live in one person's calendar"],
      terms: PILOT,
    });
    expect(ledger.getCallOffer(logged.id)).not.toHaveProperty("unverified");
  });

  it("a logged call keeps the named offer version and the fit it was made with", async () => {
    callsOn();
    cfg = { ...cfg, offers: [NAMED], approvedTerms: [PILOT] };
    const id = enroll();
    fit(id);
    responses.push(brief({}));
    const shown = (await callBriefFor({ prospectId: id, playName: PLAY })).offerSnapshot!;
    expect(shown).toMatchObject({
      named: { id: NAMED.id, version: 1 },
      evidence: ["40 vendors renew yearly"],
      hypotheses: ["renewal dates live in one person's calendar"],
      terms: PILOT,
    });
    const call = recordCall(id, { outcome: "not_now", playName: PLAY, offerKey: shown.key });
    // The named offer is edited and the prospect's offer switched: the call is unchanged.
    const edited = { ...NAMED, work: "review every renewal" };
    cfg = { ...cfg, offers: [edited] };
    expect(fit(id, { offer: "Cut one vendor this quarter", hypotheses: [] }, edited)).toBe(true);
    expect(ledger.getCadence(id, PLAY)!.offer_json).toContain('"version":2');
    expect(ledger.getCallOffer(call.id)).toEqual(shown);
    expect(ledger.getNamedOfferVersion(shown.named!)?.body.work).toBe(NAMED.work);
  });
});

const { sequenceOffer } = await import("../src/_cadence.ts");
const { callOfferView, FIRST_CALL_CORRECTION_NOTICE, FIRST_CALL_OPT_OUT_NOTE } =
  await import("../src/_calls.ts");
const { applyFirstCallDefault, firstCallRefusal, linkFirstCallProspect } =
  await import("../src/_first-call.ts");

describe("a call as the first touch", () => {
  const PHONE = "+15126531187";
  const OFFERS = [
    {
      offer: "Audit your renewals",
      steps: "a list in a week",
      return: "renewals signed on time",
      evidence: ["40 vendors renew yearly"],
    },
    { offer: "Cut one vendor this quarter", steps: "one review call", evidence: [] },
  ];
  let k = 0;
  /** A queue row whose payload names a person, as a finder leaves it. */
  function queued(payload: Record<string, unknown> = {}, play = PLAY): number {
    k++;
    return ledger.enqueueTarget({
      playName: play,
      dedupeKey: `first-${k}`,
      source: "test",
      payload: {
        name: "Dana Smith",
        email: `dana${k}@acme.test`,
        company: "Acme",
        title: "COO",
        phone: PHONE,
        ...payload,
      },
    })!;
  }
  /** The row put on the call channel and approved, its prospect linked as the approval does. */
  function firstCall(payload: Record<string, unknown> = {}, play = PLAY) {
    const id = queued(payload, play);
    ledger.setQueueChannel(id, "call");
    ledger.setQueueStatus({ id, status: "approved" });
    return { id, prospectId: linkFirstCallProspect(id)! };
  }
  const row = (id: number) => ledger.getQueueRow(id)!;
  const events = (prospectId: number) => ledger.listSequenceEventsForProspect(prospectId);

  it("needs calls on and a phone on the row", () => {
    expect(firstCallRefusal({ phone: PHONE }, {})).toBe("calls are off for this workspace");
    callsOn();
    expect(firstCallRefusal({ email: "dana@acme.test" })).toBe("this person has no phone number");
    expect(firstCallRefusal({ phone: PHONE })).toBeNull();
  });

  it("an approved call row gets its prospect and is listed under first, with nothing sent", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    expect(ledger.getProspectById(prospectId)).toMatchObject({
      name: "Dana Smith",
      company: "Acme",
      title: "COO",
      source: PLAY,
    });
    const out = listCalls();
    expect(out.first).toMatchObject([
      {
        prospectId,
        queueId: id,
        playName: PLAY,
        phone: PHONE,
        section: "first",
        reason: `first call · ${PLAY}`,
        title: "COO",
        currentStep: null,
        lastCall: null,
      },
    ]);
    // Not listed twice: the call list leaves a first call out.
    expect(out.list).toEqual([]);
    expect(out.due).toEqual([]);
    expect(row(id)).toMatchObject({ status: "approved", channel: "call", last_draft_json: null });
    expect(events(prospectId)).toEqual([]);
    expect(ledger.listCadencesForProspect(prospectId)).toEqual([]);
  });

  it("lists no first call for a pending row, a blocked company, an opt-out or an ICP reject", () => {
    callsOn();
    const pending = queued();
    ledger.setQueueChannel(pending, "call");
    expect(linkFirstCallProspect(pending)).toBeNull();
    expect(listCalls().first).toEqual([]);

    const { prospectId } = firstCall({ email: "dana@blocked.test" });
    expect(listCalls().first).toHaveLength(1);
    cfg = { ...cfg, doNotContact: { domains: ["blocked.test"] } };
    expect(listCalls()).toMatchObject({ first: [], list: [] });
    cfg = { ...cfg, doNotContact: undefined };
    ledger.setProspectIcpVerdict(prospectId, "reject", "a student");
    expect(listCalls().first).toEqual([]);
    ledger.setProspectIcpVerdict(prospectId, "pass", null);
    // A role filter that leaves them out keeps them out of the call list too.
    expect(listCalls(new Date(), { role: "finance" })).toMatchObject({ first: [], list: [] });
    ledger.insertCall({
      prospectId,
      playName: null,
      startedAt: new Date().toISOString(),
      durationSec: null,
      outcome: "do_not_contact",
      note: null,
      phone: PHONE,
      provider: "tel",
    });
    expect(listCalls().first).toEqual([]);
  });

  it("reading the page links nothing: a row with no prospect is left out until it is linked", () => {
    callsOn();
    const id = queued();
    ledger.setQueueChannel(id, "call");
    ledger.setQueueStatus({ id, status: "approved" });
    expect(listCalls().first).toEqual([]);
    expect(row(id).prospect_id).toBeNull();
    const prospectId = linkFirstCallProspect(id)!;
    expect(listCalls().first).toMatchObject([{ queueId: id, prospectId }]);
  });

  it.each(["no_answer", "voicemail", "gatekeeper", "wrong_person"] as const)(
    "%s sends the row back to review as an email row, with no step recorded",
    (outcome) => {
      callsOn();
      const { id, prospectId } = firstCall();
      const call = recordCall(prospectId, { outcome, firstTouchQueueId: id });
      expect(call).toMatchObject({ outcome, playName: PLAY, firstTouchQueueId: id });
      expect(call).not.toHaveProperty("notice");
      // The approval is withdrawn: the intro is reviewed before anything sends it.
      expect(row(id)).toMatchObject({
        status: "pending",
        channel: "email",
        prospect_id: prospectId,
        reviewed_at: null,
        sent_at: null,
      });
      expect(ledger.dequeueApproved({ playName: PLAY })).toEqual([]);
      // Nothing says they were contacted: the intro email is still their first touch.
      expect(events(prospectId)).toEqual([]);
      expect(ledger.prospectHasFirstTouch(prospectId)).toBe(false);
      expect(ledger.listCadencesForProspect(prospectId)).toEqual([]);
      // Approved again, it is the drain's.
      ledger.setQueueStatus({ id, status: "approved" });
      expect(ledger.dequeueApproved({ playName: PLAY }).map((r) => r.id)).toEqual([id]);
      // No longer a first call; they stay callable from the call list.
      const out = listCalls();
      expect(out.first).toEqual([]);
      expect(out.list.map((r) => r.prospectId)).toEqual([prospectId]);
    },
  );

  it("wrong_number does the same and clears the number", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    recordCall(prospectId, { outcome: "wrong_number", phone: PHONE, firstTouchQueueId: id });
    expect(row(id)).toMatchObject({ status: "pending", channel: "email" });
    expect(ledger.phoneForCall(prospectId).phone).toBeNull();
    expect(listCalls()).toMatchObject({ first: [], list: [] });
  });

  it("a row with no email address stays a first call when nobody is reached", () => {
    callsOn();
    const { id, prospectId } = firstCall({ email: undefined });
    recordCall(prospectId, { outcome: "no_answer", firstTouchQueueId: id });
    expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
    expect(listCalls().first).toMatchObject([{ prospectId, phone: PHONE }]);
    // A wrong number leaves it listed without one, so a new number can be looked up.
    recordCall(prospectId, { outcome: "wrong_number", phone: PHONE, firstTouchQueueId: id });
    expect(row(id).channel).toBe("call");
    expect(listCalls().first).toMatchObject([{ prospectId, phone: null, queueId: id }]);
  });

  it.each([
    ["interested", "replied"],
    ["meeting_booked", "replied"],
    ["not_interested", "replied"],
    ["not_now", "sent"],
  ] as const)(
    "%s marks the row sent with a step-0 call event and starts no cadence",
    (outcome, status) => {
      callsOn();
      const { id, prospectId } = firstCall();
      const save = { outcome, note: "spoke", clientKey: "save-key-1", firstTouchQueueId: id };
      const call = recordCall(prospectId, save);
      expect(call.playName).toBe(PLAY);
      expect(row(id)).toMatchObject({ status: "sent", channel: "call", prospect_id: prospectId });
      expect(row(id).sent_at).not.toBeNull();
      const [event, ...rest] = events(prospectId);
      expect(rest).toEqual([]);
      expect(event).toMatchObject({ step_index: 0, channel: "call", play_name: PLAY, status });
      expect(JSON.parse(event!.metadata_json!)).toMatchObject({
        outcome,
        callId: call.id,
        queueId: id,
        label: "first call",
      });
      expect(ledger.listCadencesForProspect(prospectId)).toEqual([]);
      expect(ledger.listDealOutcomesForProspect(prospectId)).toMatchObject(
        outcome === "meeting_booked" ? [{ play_name: PLAY }] : [],
      );
      // No intro email can follow: the play's step 0 is taken, and no email was sent.
      expect(ledger.prospectHasFirstTouch(prospectId)).toBe(true);
      expect(ledger.latestSentPlayForProspect(prospectId)).toBeNull();
      expect(ledger.dequeueApproved({ playName: PLAY })).toEqual([]);
      expect(listCalls().first).toEqual([]);
      // The same save again changes nothing.
      recordCall(prospectId, save);
      expect(events(prospectId)).toHaveLength(1);
      expect(ledger.listCallsForProspect(prospectId)).toHaveLength(1);
    },
  );

  it("do_not_contact rejects the row it names, and no other row", () => {
    callsOn();
    const { id, prospectId } = firstCall({ email: "dana@acme.test" });
    const other = queued({ email: "dana@acme.test" }, OTHER_PLAY);
    ledger.setQueueChannel(other, "call");
    ledger.setQueueStatus({ id: other, status: "approved" });
    linkFirstCallProspect(other);
    recordCall(prospectId, { outcome: "do_not_contact", firstTouchQueueId: id });
    expect(row(id)).toMatchObject({
      status: "rejected",
      decision: "reject",
      decided_by: "human",
      decision_reason: "other",
    });
    expect(row(id).notes).toContain(FIRST_CALL_OPT_OUT_NOTE);
    expect(row(other)).toMatchObject({ status: "approved", channel: "call" });
    expect(events(prospectId)).toEqual([]);
    // The opt-out itself is on every channel, and final.
    expect(ledger.contactSuppressionFor("dana@acme.test")).not.toBeNull();
    expect(ledger.callAllowed(prospectId)).toBe(false);
    expect(listCalls()).toMatchObject({ first: [], list: [] });
    expect(() => recordCall(prospectId, { outcome: "interested", callId: 1 })).toThrow(/stays/);
  });

  /** A bridged call as its start writes it: no outcome yet, with what the start chose. */
  function bridged(prospectId: number, firstTouchChoice?: number | null): number {
    return ledger.insertCall({
      prospectId,
      playName: PLAY,
      startedAt: new Date().toISOString(),
      durationSec: null,
      outcome: null,
      note: null,
      phone: PHONE,
      provider: "oneshot",
      ...(firstTouchChoice !== undefined ? { firstTouchChoice } : {}),
    });
  }

  it("a bridged call settles the row its start chose, whatever page saves it", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    const callId = bridged(prospectId, id);
    // Not settled yet: the start's choice is kept apart from a settlement.
    expect(ledger.getCall(callId)!.firstTouchQueueId).toBeUndefined();
    expect(ledger.callFirstTouchChoice(callId)).toBe(id);
    // Saved from a panel that names no row: the start's choice stands.
    const save = { callId, playName: PLAY, currentStep: null, firstTouchQueueId: null };
    const call = recordCall(prospectId, { outcome: "interested", ...save });
    expect(call.firstTouchQueueId).toBe(id);
    expect(row(id).status).toBe("sent");
    expect(events(prospectId)).toMatchObject([
      { step_index: 0, channel: "call", status: "replied" },
    ]);
    // The outcome corrected afterwards stays on the same step-0 event.
    recordCall(prospectId, { outcome: "not_now", ...save });
    expect(events(prospectId)).toMatchObject([{ step_index: 0, channel: "call", status: "sent" }]);
    expect(row(id).status).toBe("sent");
  });

  it("a bridged call whose chosen row is back in review is saved without settling it, and says so", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    const callId = bridged(prospectId, id);
    // While the call rings, the row's approval is withdrawn.
    ledger.setQueueStatus({ id, status: "pending" });
    const call = recordCall(prospectId, { outcome: "interested", callId, firstTouchQueueId: id });
    expect(call.outcome).toBe("interested");
    expect(call.firstTouchQueueId).toBeUndefined();
    expect(call.notice).toBe(
      "This call was not linked to their queue row: it is back in review, on call.",
    );
    expect(row(id)).toMatchObject({ status: "pending", channel: "call" });
    expect(events(prospectId)).toEqual([]);
    // The same save sent again (its answer was lost) says so again.
    const again = recordCall(prospectId, { outcome: "interested", callId });
    expect(again.notice).toBe(call.notice);
    expect(row(id)).toMatchObject({ status: "pending", channel: "call" });
    // The choice stays on record; a correction settles nothing, since nothing was settled.
    expect(ledger.callFirstTouchChoice(callId)).toBe(id);
    ledger.setQueueStatus({ id, status: "approved" });
    const fixed = recordCall(prospectId, { outcome: "not_now", callId, firstTouchQueueId: id });
    expect(fixed).not.toHaveProperty("notice");
    expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
  });

  it("a bridged call whose row left the call channel has no row, even with the row back on Call under the same approval", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    const callId = bridged(prospectId, id);
    const approvedAt = row(id).reviewed_at;
    expect(ledger.callFirstTouchChoice(callId)).toBe(id);
    // While the call rings, the row is moved to email and back.
    ledger.setQueueChannel(id, "email");
    expect(ledger.callFirstTouchChoice(callId)).toBeNull();
    ledger.setQueueChannel(id, "call");
    const before = row(id);
    expect(before).toMatchObject({ status: "approved", channel: "call", reviewed_at: approvedAt });
    for (const outcome of ["no_answer", "interested"] as const) {
      const call = recordCall(prospectId, { outcome, callId, firstTouchQueueId: id });
      expect(call.firstTouchQueueId).toBeUndefined();
      expect(call).not.toHaveProperty("notice");
      expect(row(id)).toEqual(before);
    }
    expect(events(prospectId)).toEqual([]);
    // A call already logged keeps the record of what its start chose.
    const other = firstCall();
    const logged = bridged(other.prospectId, other.id);
    ledger.setQueueStatus({ id: other.id, status: "pending" });
    recordCall(other.prospectId, { outcome: "no_answer", callId: logged });
    ledger.setQueueChannel(other.id, "email");
    expect(ledger.callFirstTouchChoice(logged)).toBe(other.id);
  });

  it("a bridged call started from Due or the Call list settles nothing, even saved from a first-call panel", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    const callId = bridged(prospectId, null);
    expect(ledger.callFirstTouchChoice(callId)).toBeNull();
    const call = recordCall(prospectId, { outcome: "interested", callId, firstTouchQueueId: id });
    expect(call.firstTouchQueueId).toBeUndefined();
    expect(call).not.toHaveProperty("notice");
    expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
    expect(events(prospectId)).toEqual([]);
  });

  it("a bridged call whose start recorded no choice settles nothing", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    const callId = bridged(prospectId);
    expect(ledger.callFirstTouchChoice(callId)).toBeUndefined();
    for (const outcome of ["no_answer", "interested"] as const) {
      const call = recordCall(prospectId, { outcome, callId, firstTouchQueueId: id });
      expect(call.firstTouchQueueId).toBeUndefined();
      expect(call).not.toHaveProperty("notice");
    }
    expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
  });

  it("a bridged call does not settle a row approved for a call again after it was placed", async () => {
    callsOn();
    const { id, prospectId } = firstCall();
    const callId = bridged(prospectId, id);
    // While it rings, the row's approval is withdrawn and given again.
    await new Promise((r) => setTimeout(r, 5));
    ledger.setQueueStatus({ id, status: "pending" });
    ledger.setQueueStatus({ id, status: "approved" });
    const before = row(id);
    const call = recordCall(prospectId, { outcome: "interested", callId });
    expect(call.firstTouchQueueId).toBeUndefined();
    expect(call.notice).toBe(
      "This call was not linked to their queue row: it waits for a first call again.",
    );
    expect(row(id)).toEqual(before);
    expect(events(prospectId)).toEqual([]);
  });

  // One rule: a call settles a row only when its save names it and the row
  // is this prospect's and still waits for its first call.
  it("a save that names no row settles none: an older page, the Due list, the Call list", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    for (const firstTouchQueueId of [undefined, null]) {
      for (const outcome of ["no_answer", "interested", "do_not_contact"] as const) {
        if (outcome === "do_not_contact" && firstTouchQueueId === undefined) continue;
        const call = recordCall(prospectId, {
          outcome,
          ...(firstTouchQueueId === null ? { firstTouchQueueId } : {}),
        });
        expect(call.firstTouchQueueId).toBeUndefined();
        expect(call).not.toHaveProperty("notice");
        expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
      }
    }
    expect(events(prospectId)).toEqual([]);
  });

  it("a save settles exactly the row it names, never another waiting row of theirs", () => {
    callsOn();
    const one = firstCall({ email: "dana@acme.test" });
    const other = queued({ email: "dana@acme.test" }, OTHER_PLAY);
    ledger.setQueueChannel(other, "call");
    ledger.setQueueStatus({ id: other, status: "approved" });
    expect(linkFirstCallProspect(other)).toBe(one.prospectId);
    // The newest waiting row is the other play's; the page showed this one,
    // and names no play: the call and its meeting are the named row's play's.
    const call = recordCall(one.prospectId, {
      outcome: "meeting_booked",
      firstTouchQueueId: one.id,
    });
    expect(call).toMatchObject({ firstTouchQueueId: one.id, playName: PLAY });
    expect(ledger.listDealOutcomesForProspect(one.prospectId)).toMatchObject([{ play_name: PLAY }]);
    expect(row(one.id)).toMatchObject({ status: "sent", channel: "call" });
    expect(row(other)).toMatchObject({ status: "approved", channel: "call" });
  });

  it("a save that names a waiting row and another play is refused; the row's own play is fine", () => {
    callsOn(2);
    const { id, prospectId } = firstCall();
    // They are also in another play's cadence, with a call step due there.
    registerSequence({
      playName: OTHER_PLAY,
      steps: [1, 2].map((i) => ({
        dayOffset: i,
        channel: "email" as const,
        label: `touch ${i}`,
        breakOnReply: true,
        builder: async () => ({ kind: "email" as const, subject: "hello", body: "hello" }),
      })),
    });
    enrollInCadence({ prospectId, playName: OTHER_PLAY });
    const other = ledger.getCadence(prospectId, OTHER_PLAY)!;
    expect(effectiveSequence(OTHER_PLAY, prospectId)!.steps[other.current_step]!.channel).toBe(
      "call",
    );
    for (const outcome of ["no_answer", "meeting_booked"] as const) {
      const mismatched = {
        outcome,
        firstTouchQueueId: id,
        playName: OTHER_PLAY,
        currentStep: other.current_step,
        enrolledAt: other.enrolled_at,
      };
      expect(() => recordCall(prospectId, mismatched)).toThrow(
        expect.objectContaining({
          status: 400,
          message: `This call was opened from their ${PLAY} row: it belongs to that play, not ${OTHER_PLAY}.`,
        }),
      );
    }
    // Nothing was written: no call, no step on the other play, no meeting, the row untouched.
    expect(ledger.listCallsForProspect(prospectId)).toEqual([]);
    expect(ledger.getCadence(prospectId, OTHER_PLAY)!.current_step).toBe(other.current_step);
    expect(ledger.listDealOutcomesForProspect(prospectId)).toEqual([]);
    expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
    // With no play named, the due step of the other play is not this call's either.
    const call = recordCall(prospectId, { outcome: "meeting_booked", firstTouchQueueId: id });
    expect(call.playName).toBe(PLAY);
    expect(ledger.getCadence(prospectId, OTHER_PLAY)!.current_step).toBe(other.current_step);
    expect(
      ledger
        .listSequenceEventsForProspectPlay(prospectId, OTHER_PLAY)
        .filter((e) => e.channel === "call"),
    ).toEqual([]);
    expect(ledger.listDealOutcomesForProspect(prospectId)).toMatchObject([{ play_name: PLAY }]);
    // The row's own play, named, is accepted.
    const same = firstCall({ email: "lee@acme.test" });
    const named = recordCall(same.prospectId, {
      outcome: "interested",
      firstTouchQueueId: same.id,
      playName: PLAY,
    });
    expect(named).toMatchObject({ playName: PLAY, firstTouchQueueId: same.id });
    expect(row(same.id).status).toBe("sent");
  });

  it("a create sent again after its row was not linked answers with the same notice, and changes nothing", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    recordCall(prospectId, {
      outcome: "no_answer",
      firstTouchQueueId: id,
      clientKey: "first-key-1",
    });
    const save = {
      outcome: "interested" as const,
      firstTouchQueueId: id,
      clientKey: "second-key-1",
    };
    const first = recordCall(prospectId, save);
    expect(first.notice).toMatch(/not linked to their queue row: it is back in review/);
    const before = { calls: ledger.listCallsForProspect(prospectId), row: row(id) };
    const again = recordCall(prospectId, save);
    expect(again.id).toBe(first.id);
    expect(again.notice).toBe(first.notice);
    expect(ledger.listCallsForProspect(prospectId)).toEqual(before.calls);
    expect(row(id)).toEqual(before.row);
    expect(events(prospectId)).toEqual([]);
    // A create that did settle its row is acknowledged with no notice.
    const settled = recordCall(prospectId, {
      outcome: "no_answer",
      firstTouchQueueId: id,
      clientKey: "first-key-1",
    });
    expect(settled).not.toHaveProperty("notice");
  });

  it("a later conversation leaves the row a missed call sent back to review", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    recordCall(prospectId, { outcome: "no_answer", firstTouchQueueId: id });
    // Rung again from the call list, and from an older page: they talk, and opt out.
    for (const outcome of ["meeting_booked", "do_not_contact"] as const) {
      const call = recordCall(prospectId, { outcome, firstTouchQueueId: null });
      expect(call.firstTouchQueueId).toBeUndefined();
      expect(call.playName).toBeNull();
      expect(row(id)).toMatchObject({ status: "pending", channel: "email" });
    }
    expect(events(prospectId)).toEqual([]);
  });

  it("says so when the row a save names no longer waits for a first call, and settles nothing", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    recordCall(prospectId, { outcome: "no_answer", firstTouchQueueId: id });
    // The panel still open on the row: they are reached on a second call.
    const back = recordCall(prospectId, { outcome: "interested", firstTouchQueueId: id });
    expect(back.firstTouchQueueId).toBeUndefined();
    expect(back.notice).toBe(
      "This call was not linked to their queue row: it is back in review, on email. Reject the row in the queue if the intro should not go out.",
    );
    expect(row(id)).toMatchObject({ status: "pending", channel: "email" });
    ledger.setQueueStatus({ id, status: "approved" });
    expect(recordCall(prospectId, { outcome: "no_answer", firstTouchQueueId: id }).notice).toBe(
      "This call was not linked to their queue row: it is approved to go out by email. Reject the row in the queue if the intro should not go out.",
    );
    ledger.setQueueStatus({ id, status: "sent" });
    expect(recordCall(prospectId, { outcome: "interested", firstTouchQueueId: id }).notice).toBe(
      "This call was not linked to their queue row: its intro was already sent.",
    );
    // A row that is someone else's, or gone.
    const stranger = firstCall({ email: "lee@acme.test" });
    for (const firstTouchQueueId of [stranger.id, 99_999]) {
      const call = recordCall(prospectId, { outcome: "interested", firstTouchQueueId });
      expect(call.firstTouchQueueId).toBeUndefined();
      expect(call.notice).toBe(
        "This call was not linked to their queue row: that row is no longer this person's.",
      );
    }
    expect(row(stranger.id)).toMatchObject({ status: "approved", channel: "call" });
    expect(events(prospectId)).toEqual([]);
  });

  it("a missed call saved again never moves a row put back on the call channel since", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    const save = {
      outcome: "no_answer" as const,
      clientKey: "missed-key-1",
      firstTouchQueueId: id,
    };
    const call = recordCall(prospectId, save);
    // The founder wants to ring again: the row goes back to Call and is approved.
    ledger.setQueueChannel(id, "call");
    ledger.setQueueStatus({ id, status: "approved" });
    recordCall(prospectId, { outcome: "no_answer", callId: call.id, note: "typo fixed" });
    recordCall(prospectId, { outcome: "voicemail", callId: call.id, firstTouchQueueId: id });
    recordCall(prospectId, save);
    expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
    // A new call that names the row is its first touch again.
    const second = recordCall(prospectId, { outcome: "no_answer", firstTouchQueueId: id });
    expect(second.firstTouchQueueId).toBe(id);
    expect(row(id)).toMatchObject({ status: "pending", channel: "email" });
  });

  it("a correction of a call bound to no row settles none, whatever it names", () => {
    callsOn();
    const { id, prospectId } = firstCall();
    const old = recordCall(prospectId, { outcome: "no_answer", firstTouchQueueId: null });
    for (const outcome of ["gatekeeper", "interested", "do_not_contact"] as const) {
      const call = recordCall(prospectId, { outcome, callId: old.id, firstTouchQueueId: id });
      expect(call.firstTouchQueueId).toBeUndefined();
      expect(call).not.toHaveProperty("notice");
    }
    expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
  });

  it("a changed outcome is saved on the call only: the row stays as the first outcome left it", () => {
    callsOn();
    // A missed call corrected to a conversation: the row stays in review.
    const missed = firstCall();
    const one = recordCall(missed.prospectId, {
      outcome: "no_answer",
      firstTouchQueueId: missed.id,
    });
    const pending = row(missed.id);
    expect(pending).toMatchObject({ status: "pending", channel: "email" });
    const fixed = recordCall(missed.prospectId, { outcome: "interested", callId: one.id });
    expect(fixed).toMatchObject({ outcome: "interested", firstTouchQueueId: missed.id });
    expect(fixed.notice).toBe(FIRST_CALL_CORRECTION_NOTICE);
    expect(row(missed.id)).toEqual(pending);
    expect(events(missed.prospectId)).toEqual([]);
    // A conversation corrected to a missed call: the row stays closed.
    const reached = firstCall();
    const two = recordCall(reached.prospectId, {
      outcome: "interested",
      firstTouchQueueId: reached.id,
    });
    const closed = row(reached.id);
    expect(closed).toMatchObject({ status: "sent", channel: "call" });
    const undone = recordCall(reached.prospectId, { outcome: "no_answer", callId: two.id });
    expect(undone.outcome).toBe("no_answer");
    expect(undone.notice).toBe(FIRST_CALL_CORRECTION_NOTICE);
    expect(row(reached.id)).toEqual(closed);
    // Corrected to do not contact: the opt-out is theirs on every channel, the row is not written.
    const out = recordCall(missed.prospectId, { outcome: "do_not_contact", callId: one.id });
    expect(out.notice).toBe(FIRST_CALL_CORRECTION_NOTICE);
    expect(row(missed.id)).toEqual(pending);
    expect(ledger.callAllowed(missed.prospectId)).toBe(false);
    // The same outcome saved again is no change: nothing is said.
    const same = recordCall(reached.prospectId, { outcome: "no_answer", callId: two.id });
    expect(same).not.toHaveProperty("notice");
    expect(row(reached.id)).toEqual(closed);
  });

  it("the call list leaves out anyone with a row waiting for its first call, read or not", () => {
    callsOn();
    const waiting = [firstCall(), firstCall(), firstCall()];
    const plain = ledger.upsertProspect({ name: "Lee Park", email: "lee@plain.test" });
    ledger.updateProspectIdentity(plain, { phone: "+15126531190" });
    // The first-call read stops at one row; the other two are still not on the call list.
    const out = listCalls(new Date(), { limit: 1 });
    expect(out.first).toHaveLength(1);
    expect(out.list.map((r) => r.prospectId)).toEqual([plain]);
    expect(ledger.listCallCandidates({ limit: 50 }).map((c) => c.prospectId)).toEqual([plain]);
    // Once their row leaves the call channel they are a regular candidate again.
    const [first] = waiting;
    recordCall(first!.prospectId, { outcome: "no_answer", firstTouchQueueId: first!.id });
    expect(
      ledger
        .listCallCandidates({ limit: 50 })
        .map((c) => c.prospectId)
        .toSorted(),
    ).toEqual([first!.prospectId, plain].toSorted());
  });

  it("the first-call limit counts rows that pass the filter, and says when its read was cut", () => {
    callsOn();
    for (let i = 0; i < 3; i++) firstCall({ title: "COO" });
    const finance = firstCall({ title: "CFO" });
    // One row a page: the three operations rows come first and are read past.
    const out = listCalls(new Date(), { role: "finance", limit: 1, pageSize: 1 });
    expect(out.first!.map((r) => r.queueId)).toEqual([finance.id]);
    expect(out).not.toHaveProperty("firstScanCapped");
    expect(listCalls(new Date(), { limit: 2, pageSize: 1 }).first).toHaveLength(2);
    // More rows than the read reaches, none matching: the answer says so.
    for (let i = 0; i < 30; i++) firstCall({ title: "COO" });
    const capped = listCalls(new Date(), { role: "technology", limit: 1, pageSize: 1 });
    expect(capped).toMatchObject({ first: [], firstScanCapped: true });
  });

  it("with calls.firstTouch call, a row that gets a phone becomes a first call once", () => {
    callsOn(3, { firstTouch: "call" });
    const id = queued({ phone: undefined });
    ledger.setQueueStatus({ id, status: "approved" });
    // No phone yet: nothing to call.
    expect(applyFirstCallDefault(id)).toBe(false);
    const at = new Date().toISOString();
    expect(ledger.setQueuePhoneLookup(id, { phone: PHONE, lookup: { status: "done", at } })).toBe(
      "written",
    );
    expect(applyFirstCallDefault(id)).toBe(true);
    expect(row(id)).toMatchObject({ status: "approved", channel: "call" });
    const prospectId = row(id).prospect_id!;
    expect(listCalls().first).toMatchObject([{ prospectId, queueId: id }]);
    // Their first call reached nobody: the row goes to email and is never put back.
    recordCall(prospectId, { outcome: "voicemail", firstTouchQueueId: id });
    expect(row(id)).toMatchObject({ status: "pending", channel: "email" });
    expect(applyFirstCallDefault(id)).toBe(false);
    expect(row(id).channel).toBe("email");
  });

  it("the default leaves rows alone when it is off, and never links a pending row", () => {
    callsOn();
    const off = queued();
    expect(applyFirstCallDefault(off)).toBe(false);
    expect(row(off).channel).toBe("email");
    callsOn(3, { firstTouch: "call" });
    const pending = queued();
    expect(applyFirstCallDefault(pending)).toBe(true);
    expect(row(pending)).toMatchObject({ status: "pending", channel: "call", prospect_id: null });
    // A sent row keeps the channel it went out on.
    const sent = queued();
    ledger.setQueueStatus({ id: sent, status: "sent" });
    expect(applyFirstCallDefault(sent)).toBe(false);
    // A row moved to LinkedIn and drafted after the default read it as an email row stays as it is.
    const raced = queued({ linkedinUrl: "https://www.linkedin.com/in/dana-raced" });
    const stale = row(raced);
    ledger.setQueueChannel(raced, "linkedin");
    ledger.setQueueDraft({
      id: raced,
      draft: { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true },
    });
    vi.spyOn(ledger, "getQueueRow").mockReturnValueOnce(stale);
    expect(applyFirstCallDefault(raced)).toBe(false);
    expect(row(raced).channel).toBe("linkedin");
    expect(row(raced).last_draft_json).not.toBeNull();
    // So does a row on LinkedIn: only the email gives way to a call.
    const invite = queued({ linkedinUrl: "https://www.linkedin.com/in/dana-smith" });
    ledger.setQueueChannel(invite, "linkedin");
    expect(applyFirstCallDefault(invite)).toBe(false);
    expect(row(invite).channel).toBe("linkedin");
  });

  it("the brief and the call read the offer on the queue row before any cadence exists", async () => {
    callsOn();
    const { id, prospectId } = firstCall({ offer: OFFERS[0], offerCandidates: OFFERS });
    const prospect = ledger.getProspectById(prospectId)!;
    expect(sequenceOffer(prospect, PLAY)).toMatchObject({ offer: "Audit your renewals" });
    expect(sequenceOffer(prospect, OTHER_PLAY)).toBeNull();
    const view = callOfferView(prospectId, PLAY)!;
    expect(view).toMatchObject({
      at: "queue",
      queueId: id,
      playName: PLAY,
      fixed: false,
      offer: { offer: "Audit your renewals", return: "renewals signed on time" },
      candidates: [
        { offer: "Audit your renewals", active: true },
        { offer: "Cut one vendor this quarter", active: false },
      ],
    });
    responses.push(BRIEF_JSON);
    // With no play named (the call list), the row's own play is used.
    const brief = await callBriefFor({ prospectId });
    expect(prompts.at(-1)).toContain("Audit your renewals");
    expect(brief.offerSnapshot).toMatchObject({
      key: view.offer!.key,
      offer: "Audit your renewals",
    });
    expect(ledger.getCallBrief(prospectId)!.playName).toBe(PLAY);
  });

  it("switching the offer before dialling rewrites the brief, and the call keeps the new one", async () => {
    callsOn();
    const { id, prospectId } = firstCall({ offer: OFFERS[0], offerCandidates: OFFERS });
    responses.push(BRIEF_JSON, BRIEF_JSON);
    const before = await callBriefFor({ prospectId, playName: PLAY });
    // What POST /api/queue/:id/offer {select: 1} writes.
    expect(ledger.patchLiveQueuePayload({ id, patch: { offer: OFFERS[1] } })).toBe(true);
    expect(callOfferView(prospectId, PLAY)!.candidates.map((c) => c.active)).toEqual([false, true]);
    const after = await callBriefFor({ prospectId, playName: PLAY });
    expect(after.contextKey).not.toBe(before.contextKey);
    expect(after.offerSnapshot!.offer).toBe("Cut one vendor this quarter");
    expect(prompts.at(-1)).toContain("Cut one vendor this quarter");
    const call = recordCall(prospectId, {
      outcome: "interested",
      playName: PLAY,
      offerKey: after.offerSnapshot!.key,
    });
    expect(call.offer).toEqual({
      key: after.offerSnapshot!.key,
      offer: "Cut one vendor this quarter",
    });
  });

  it("a first call keeps the offer of the brief read at the dial, by its ref, across a switch", async () => {
    callsOn();
    const { id, prospectId } = firstCall({ offer: OFFERS[0], offerCandidates: OFFERS });
    responses.push(BRIEF_JSON, BRIEF_JSON);
    const read = (await callBriefFor({ prospectId, playName: PLAY })).offerSnapshot!;
    expect(read.ref).toMatch(/^[0-9a-f]+$/);
    // The offer is switched on the queue row while the panel still shows the first brief.
    ledger.patchLiveQueuePayload({ id, patch: { offer: OFFERS[1] } });
    const dialled = recordCall(prospectId, {
      outcome: "no_answer",
      playName: PLAY,
      offerRef: read.ref,
      offerKey: read.key,
    });
    expect(dialled.offer).toEqual({ key: read.key, offer: "Audit your renewals" });
    // The brief written after the switch is the picked offer's, and a call dialled from it carries it.
    const picked = (await callBriefFor({ prospectId, playName: PLAY })).offerSnapshot!;
    expect(picked.ref).not.toBe(read.ref);
    const next = recordCall(prospectId, {
      outcome: "voicemail",
      playName: PLAY,
      offerRef: picked.ref,
      offerKey: picked.key,
    });
    expect(next.offer).toEqual({ key: picked.key, offer: "Cut one vendor this quarter" });
    // Dialled before the new brief loaded, the call names none: it takes the
    // offer in force, the picked one, and says it was not matched to a brief.
    const unnamed = recordCall(prospectId, { outcome: "gatekeeper", playName: PLAY });
    expect(unnamed.offer).toEqual({
      key: picked.key,
      offer: "Cut one vendor this quarter",
      unverified: true,
    });
  });

  it("after a conversation closed the row, the next brief and call still read its offer", async () => {
    callsOn();
    const { id, prospectId } = firstCall({ offer: OFFERS[0], offerCandidates: OFFERS });
    responses.push(BRIEF_JSON, BRIEF_JSON);
    const first = (await callBriefFor({ prospectId, playName: PLAY })).offerSnapshot!;
    recordCall(prospectId, {
      outcome: "interested",
      offerRef: first.ref,
      offerKey: first.key,
      firstTouchQueueId: id,
    });
    expect(row(id)).toMatchObject({ status: "sent", channel: "call" });
    expect(ledger.listCadencesForProspect(prospectId)).toEqual([]);

    const prospect = ledger.getProspectById(prospectId)!;
    expect(sequenceOffer(prospect, PLAY)).toMatchObject({ offer: "Audit your renewals" });
    // The second call is opened from the call list, with no play named.
    const second = await callBriefFor({ prospectId, regenerate: true });
    expect(prompts.at(-1)).toContain("Audit your renewals");
    expect(second.offerSnapshot).toMatchObject({ key: first.key, offer: "Audit your renewals" });
    const later = recordCall(prospectId, {
      outcome: "meeting_booked",
      offerRef: second.offerSnapshot!.ref,
      offerKey: second.offerSnapshot!.key,
    });
    expect(later.offer).toEqual({ key: first.key, offer: "Audit your renewals" });
    // The picker shows it, and that it no longer changes: the row is closed.
    expect(callOfferView(prospectId)).toMatchObject({
      at: "queue",
      queueId: id,
      playName: PLAY,
      fixed: true,
      closed: true,
      offer: { offer: "Audit your renewals" },
      candidates: [{ active: true }, { active: false }],
    });
    expect(ledger.patchLiveQueuePayload({ id, patch: { offer: OFFERS[1] } })).toBe(false);
  });

  it("a row sent by email is never where the offer is read", () => {
    callsOn();
    const id = queued({ offer: OFFERS[0], offerCandidates: OFFERS });
    const prospectId = ledger.upsertProspect({ name: "Dana Smith", email: `dana${k}@acme.test` });
    ledger.setQueueProspectId(id, prospectId);
    ledger.setQueueStatus({ id, status: "approved" });
    expect(sequenceOffer(ledger.getProspectById(prospectId)!, PLAY)).toMatchObject({
      offer: "Audit your renewals",
    });
    ledger.setQueueStatus({ id, status: "sent" });
    expect(sequenceOffer(ledger.getProspectById(prospectId)!, PLAY)).toBeNull();
    expect(callOfferView(prospectId, PLAY)).toBeNull();
    // Nor is a call row an older writer marked sent without a call closing it.
    expect(ledger.callClosedRowFor(prospectId)).toBeNull();
  });

  it("a cadence's own offer wins once one exists, and one the intro carried is fixed", () => {
    callsOn();
    const id = enroll();
    const linked = queued({ email: "dana@acme.test", offer: OFFERS[1], offerCandidates: OFFERS });
    ledger.setQueueProspectId(linked, id);
    expect(sequenceOffer(ledger.getProspectById(id)!, PLAY)).toBeNull();
    ledger.setCadenceOffer({
      prospectId: id,
      playName: PLAY,
      offer: OFFERS[0]!,
      candidates: OFFERS,
      origin: "intro",
    });
    expect(callOfferView(id, PLAY)).toMatchObject({
      at: "cadence",
      queueId: null,
      fixed: true,
      offer: { offer: "Audit your renewals" },
    });
    // Someone with no play has no offer to pick.
    const bare = ledger.upsertProspect({ name: "Lee Park", email: "lee@acme.test" });
    expect(callOfferView(bare)).toBeNull();
  });

  it("with no call rows and no default, the Calls page and a logged call are as before", () => {
    callsOn();
    const id = queued();
    ledger.setQueueStatus({ id, status: "approved" });
    const prospectId = ledger.upsertProspect({ name: "Dana Smith", email: "dana@plain.test" });
    ledger.updateProspectIdentity(prospectId, { phone: PHONE });
    ledger.setQueueProspectId(id, prospectId);
    expect(listCalls()).toMatchObject({ first: [], list: [{ prospectId, section: "list" }] });
    recordCall(prospectId, { outcome: "interested" });
    // An email row is the drain's: a call never settles it.
    expect(row(id)).toMatchObject({ status: "approved", channel: "email" });
    expect(events(prospectId)).toEqual([]);
  });

  // Named offers and approved terms meet the first call: the offer is the
  // queue row's own, with no cadence to carry it.
  const NAMED = {
    id: "vendor-renewals",
    name: "Vendor renewals",
    problem: "vendor contracts renew unread because nobody owns the dates",
    question: "when a vendor contract comes up for renewal, who reads it first?",
    work: "review an agreed batch of renewals and flag the ones worth renegotiating",
    verify: "renewals renegotiated, counted against last year's contract prices",
  };
  const TERM = "A four-week pilot on one agreed batch at $2,000.";

  it("writes the call guide for a first call from the row's fitted offer", async () => {
    callsOn();
    cfg = { ...cfg, offers: [NAMED], approvedTerms: [TERM] };
    const fitted = {
      ...OFFERS[0]!,
      level: "researched",
      named: { id: NAMED.id, version: ledger.ensureNamedOfferVersion(NAMED) },
      value: "could cut what this year's renewals cost",
      hypotheses: ["renewal dates live in one person's calendar"],
      terms: TERM,
    };
    const { prospectId } = firstCall({ offer: fitted, offerCandidates: [fitted] });
    expect(ledger.listCadencesForProspect(prospectId)).toEqual([]);
    const lines = {
      discovery: "So when one of your vendor contracts comes up, who reads it first?",
      ifConfirmed: "Then we take one batch of renewals and agree up front what counts.",
      exit: "Sounds like you have it covered. What does that review look like today?",
    };
    responses.push(JSON.stringify({ ...JSON.parse(BRIEF_JSON), ...lines }));
    const out = await callBriefFor({ prospectId });
    expect(prompts[0]).toMatch(/^prompt:call-brief\+call-guide\n/);
    expect(prompts[0]).toContain(`- Discovery question: ${NAMED.question}`);
    expect(prompts[0]).toContain("- Shown by research: 40 vendors renew yearly");
    expect(prompts[0]).toContain("- Still to test: renewal dates live in one person's calendar");
    expect(out).toMatchObject({ ...lines, pricing: TERM });
    // What the dial panel lists before the call: the facts, apart from what is assumed.
    expect(out.offerSnapshot).toMatchObject({
      named: { id: NAMED.id, version: 1 },
      evidence: ["40 vendors renew yearly"],
      hypotheses: fitted.hypotheses,
      value: fitted.value,
    });
  });

  it("refitting a call row's offer under new named offers leaves its status and channel", async () => {
    callsOn();
    const {
      activeOfferPatch,
      ensureOfferSet,
      offerInputHash,
      offerProductHash,
      offerResearchText,
      OFFER_PROMPT_VERSION,
    } = await import("../src/_prospect-offer.ts");
    cfg = {
      ...cfg,
      productOneLiner: "Acme reads vendor contracts",
      productBrief:
        "Acme reads each contract, compares it with last year's price and drafts the counter.",
    };
    const facts = { signal: "forty vendor contracts renew each spring" };
    const { id, prospectId } = firstCall(facts);
    // Written before any named offer, and current until one is added.
    const stored = {
      offer: "cut the spring renewal bill",
      steps: "reads each contract, drafts the counter",
      evidence: [],
      stage: "",
      level: "role",
      relevance: "relevant",
      angles: [],
      version: OFFER_PROMPT_VERSION,
      inputHash: offerInputHash(offerResearchText(JSON.parse(row(id).payload_json)), cfg as never),
      productHash: offerProductHash(cfg as never),
      derivedAt: "2026-12-01T00:00:00.000Z",
    };
    expect(ledger.patchLiveQueuePayload({ id, patch: { offer: stored } })).toBe(true);
    const target = () => JSON.parse(row(id).payload_json) as Record<string, unknown>;
    expect(await ensureOfferSet({ target: target(), playName: PLAY })).toMatchObject({
      changed: false,
    });
    cfg = { ...cfg, offers: [NAMED] };
    responses.push(
      JSON.stringify({
        offers: [
          {
            offer: "renegotiate the forty vendor contracts renewing this spring",
            steps: "reads each contract, compares it with last year's price and drafts the counter",
            evidence: [facts.signal],
            stage: "established company",
            level: "researched",
            return: "renewals signed at a lower price, counted against last year's contracts",
            named: NAMED.id,
            hypotheses: ["nobody reads a contract before it renews"],
          },
        ],
      }),
      JSON.stringify({ judgements: [{ offer: 1, label: "relevant", why: "ok" }] }),
      JSON.stringify({ angles: [] }),
    );
    const set = await ensureOfferSet({ target: target(), playName: PLAY });
    if (!set || !("offer" in set)) throw new Error("no refitted offer");
    expect(set.changed).toBe(true);
    // The write the queue makes for a refitted offer: the payload only.
    const patch = activeOfferPatch(stored, set.offer, set.candidates);
    expect(ledger.patchLiveQueuePayload({ id, patch })).toBe(true);
    expect(target()["offer"]).toMatchObject({ named: { id: NAMED.id, version: 1 } });
    expect(row(id)).toMatchObject({ status: "approved", channel: "call", last_draft_json: null });
    expect(listCalls().first?.map((r) => [r.prospectId, r.queueId])).toEqual([[prospectId, id]]);
  });
});
