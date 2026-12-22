import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailIdentity } from "@oneshot-gtm/core";

// Follow-ups against their own mailbox's cap, end to end on the real ledger
// and config of the test's home: a paused (cap 0) or full mailbox leaves the
// step due with its draft and its sender. Stubbed Gmail transport and model.

let llmCalls = 0;
/** Runs while a draft is written: what changes between a play's check and its send. */
let onLlmCall: (() => void) | null = null;
const REPLY = {
  subject: "Your clinic calendar",
  body: "Hi there,\n\nWe can move your bookings over this week. Should I send the plan?",
  message: "Sorry we missed you. Want another time?",
};
vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    complete: async () => {
      llmCalls++;
      onLlmCall?.();
      return { content: JSON.stringify(REPLY) };
    },
  };
});

const paid = vi.hoisted(() => ({ sms: vi.fn(), call: vi.fn() }));
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  sendSms: paid.sms,
  voiceCall: paid.call,
}));

const core = await import("@oneshot-gtm/core");
const { getLedger, loadConfig, saveConfig } = core;
const plays = await import("../src/index.ts");
const { draftConfigKey, enrollInCadence, runCadenceStepForProspect } = plays;

const PLAY = "job-change";
const A = "gmail:a@alpha.example";
const HOUR = 3600 * 1000;
let n = 0;
let sent: string[] = [];

function mailbox(address: string, maxPerDay: number): EmailIdentity {
  return { id: `gmail:${address}`, provider: "gmail", address, maxPerDay, warmup: null };
}
function caps(a: number, b?: number): void {
  saveConfig({
    ...loadConfig(),
    founderName: "Founder",
    productOneLiner: "a scheduling tool for clinics",
    emailProvider: "gmail",
    emailIdentities: [
      mailbox("a@alpha.example", a),
      ...(b === undefined ? [] : [mailbox("b@alpha.example", b)]),
    ],
  });
}

/** A due follow-up pinned to mailbox A, with a stored preview unless `drafted` is false. */
function followUp(drafted = true): { prospectId: number; playName: string; email: string } {
  const ledger = getLedger();
  const email = `person${++n}@beta.example`;
  const prospectId = ledger.upsertProspect({ name: "Sam Roe", email });
  ledger.assignSender(email, A);
  enrollInCadence({ prospectId, playName: PLAY });
  ledger.postponeCadence({
    prospectId,
    playName: PLAY,
    nextDueAt: new Date(Date.now() - HOUR).toISOString(),
  });
  if (drafted)
    ledger.setCadenceDraft({
      prospectId,
      playName: PLAY,
      draft: {
        subject: "s",
        body: "b",
        flags: [],
        payload: { kind: "email", subject: "s", body: "b" },
        configKey: currentKey(),
      },
    });
  return { prospectId, playName: PLAY, email };
}
const currentKey = () =>
  draftConfigKey(loadConfig(), {
    surface: { channel: "email", stage: "follow_up" },
    playName: PLAY,
  });
const cadence = (f: { prospectId: number }) => getLedger().getCadence(f.prospectId, PLAY)!;

beforeEach(() => {
  vi.stubEnv("GMAIL_CLIENT_ID", "test");
  vi.stubEnv("GMAIL_CLIENT_SECRET", "test");
  for (const address of ["a@alpha.example", "b@alpha.example"])
    core.saveGmailToken(`gmail:${address}`, { refreshToken: "rt", address });
  llmCalls = 0;
  onLlmCall = null;
  sent = [];
  paid.sms.mockReset().mockResolvedValue({ result: {}, receiptId: 901 });
  paid.call.mockReset().mockResolvedValue({ result: { summary: "went well" }, receiptId: 902 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      if (u.hostname === "oauth2.googleapis.com")
        return Response.json({ access_token: "at", expires_in: 3600 });
      if (u.pathname.endsWith("/profile"))
        return Response.json({ emailAddress: "a@alpha.example" });
      if (u.pathname.endsWith("/messages/send")) {
        const { raw } = JSON.parse(String(init?.body)) as { raw: string };
        sent.push(/^To: (.+)$/m.exec(Buffer.from(raw, "base64url").toString())![1]!.trim());
        return Response.json({ id: `gm-${sent.length}-${n}`, threadId: "th" });
      }
      throw new Error(`unexpected fetch: ${u.hostname}${u.pathname}`);
    }),
  );
});

afterEach(() => {
  // Each test starts with nothing due and nothing sent today.
  const db = (getLedger() as unknown as { db: { run(sql: string): void } }).db;
  db.run("UPDATE cadence_state SET status = 'stopped'");
  db.run("DELETE FROM receipts");
  db.run("DELETE FROM send_reservations");
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("a follow-up whose mailbox can't send", () => {
  it("paused: stays due with its draft, not failed, and goes once the cap is raised", async () => {
    caps(0, 20);
    const f = followUp();
    const out = await plays.sendCadenceStep(f);
    expect(out).toMatchObject({ action: "skipped", note: expect.stringContaining("paused") });
    expect(cadence(f)).toMatchObject({ status: "active", current_step: 0, last_send_error: null });
    expect(cadence(f).next_step_draft_json).not.toBeNull();
    expect(getLedger().getSenderAssignment(f.email)).toBe(A);
    expect(sent).toEqual([]);

    caps(5, 20);
    expect((await plays.sendCadenceStep(f)).action).toBe("step-sent");
    expect(sent).toEqual([f.email]);
  });

  it("paused: the unattended runner pays for no draft", async () => {
    caps(0, 20);
    const f = followUp(false);
    const out = await runCadenceStepForProspect({ ...f, dryRun: false });
    expect(out.note).toMatch(/^deferred: .*paused/);
    expect(llmCalls).toBe(0);
  });

  it("at the cap: a batch sends what fits and leaves the rest due", async () => {
    caps(1, 20);
    const [first, second] = [followUp(), followUp()];
    const out = await plays.sendCadenceStepBatch([first, second]);
    expect(out.map((r) => r.action)).toEqual(["step-sent", "skipped"]);
    expect(out[1]!.note).toMatch(/daily cap/);
    expect(cadence(second)).toMatchObject({ status: "active", current_step: 0 });
    expect(sent).toEqual([first.email]);
  });

  it("a first email can take the last slot ahead of a due follow-up, which then waits", async () => {
    caps(1);
    const f = followUp();
    expect(core.resolveSenderSlot("new@beta.example").identity.id).toBe(A);
    const out = await plays.sendCadenceStep(f);
    expect(out).toMatchObject({ action: "skipped", note: expect.stringContaining("daily cap") });
    expect(cadence(f)).toMatchObject({ status: "active", current_step: 0 });
  });
});

describe("a run over several people", () => {
  it("breakup-revive holds the one on a paused mailbox and sends the others", async () => {
    caps(0, 20);
    const targets = [1, 2].map((i) => ({
      email: `cold${++n}@delta.example`,
      name: `Cold ${i}`,
      company: "Delta",
      daysCold: 70,
      lastEventAt: null,
    }));
    getLedger().assignSender(targets[0]!.email, A);
    getLedger().assignSender(targets[1]!.email, "gmail:b@alpha.example");
    const { drafted } = await plays.runBreakupRevive({ dryRun: false, targets: targets as never });
    expect(drafted[0]).toMatchObject({ sent: false, body: "" });
    expect(drafted[0]!.flags[0]).toMatch(/^sender-held: .*paused/);
    // Alone, as the drain runs it: the deferral reaches the caller, which keeps the row.
    await expect(
      plays.runBreakupRevive({ dryRun: false, targets: [targets[0]!] as never }),
    ).rejects.toMatchObject({ name: "SendDeferredError" });
    expect(sent).not.toContain(targets[0]!.email);
    expect(drafted[1]).toMatchObject({ sent: true, flags: [] });
    expect(sent).toEqual([targets[1]!.email]);
  });

  const B = "gmail:b@alpha.example";
  const person = (sender?: string) => {
    const email = `guest${++n}@gamma.example`;
    if (sender) getLedger().assignSender(email, sender);
    return {
      name: "Ana Ruiz",
      email,
      phone: "+15550100",
      company: "Gamma",
      missedAt: "2026-12-21",
      rescheduleLink: "https://cal.example/again",
    };
  };
  /** An email the transport took in a run that ended before recording it. */
  const alreadyOut = (play: string, to: string, step: string | number) => {
    const key = core.outboundSendKey({ play, who: to, step });
    const sends = getLedger().outboundSends;
    sends.claim({
      key,
      recipient: to,
      identityId: A,
      transport: "gmail",
      subject: "went out",
      body: "The text that went out.",
      messageId: `<${n}@alpha.example>`,
      sentEvidence: true,
    });
    sends.mark(key, "submitted");
  };
  const eventsOf = (email: string, play: string) =>
    getLedger().listSequenceEventsForProspectPlay(getLedger().findProspectByEmail(email)!.id, play);
  const heldFlag = [expect.stringMatching(/^sender-held: /)];

  it("demo-no-show keeps a text that went out when the email is then held", async () => {
    for (const others of [0, 1]) {
      caps(5, 20);
      // The second draft is the email's, after the text.
      const start = llmCalls;
      onLlmCall = () => {
        if (llmCalls === start + 2) caps(0, 20);
      };
      const targets = [person(A), ...Array.from({ length: others }, () => person(B))];
      const { outcomes } = await plays.runDemoNoShow({ dryRun: false, targets });
      expect(outcomes[0]).toMatchObject({
        sms: { sent: true },
        email: { sent: false, subject: REPLY.subject, flags: heldFlag },
        receiptIds: [901],
      });
      expect(outcomes.slice(1).map((o) => o.email.sent)).toEqual(others ? [true] : []);
    }
  });

  it("demo-no-show texts nobody else once the whole pool is out of sends", async () => {
    caps(5);
    onLlmCall = () => {
      if (llmCalls === 2) caps(0);
    };
    const { outcomes } = await plays.runDemoNoShow({
      dryRun: false,
      targets: [person(), person()],
    });
    expect(outcomes).toMatchObject([
      { sms: { sent: true }, receiptIds: [901], email: { sent: false, flags: heldFlag } },
      { sms: null, receiptIds: [], email: { sent: false, flags: heldFlag } },
    ]);
    expect(paid.sms).toHaveBeenCalledTimes(1);
  });

  it("demo-no-show held before the text sends no text", async () => {
    caps(0, 20);
    const { outcomes } = await plays.runDemoNoShow({
      dryRun: false,
      targets: [person(A), person(B)],
    });
    expect(outcomes[0]).toMatchObject({ sms: null, receiptIds: [], email: { flags: heldFlag } });
    await expect(
      plays.runDemoNoShow({ dryRun: false, targets: [person(A)] }),
    ).rejects.toMatchObject({ name: "SendDeferredError" });
    expect(paid.sms).toHaveBeenCalledTimes(1);
  });

  it("pmf-survey holds a person whose mailbox fills up mid-run and goes on", async () => {
    caps(5, 20);
    onLlmCall = () => caps(0, 20);
    const [first, second] = [person(A).email, person(B).email];
    const deploy = (cohortEmails: string[]) =>
      plays.deployPmfSurvey({
        cohortEmails,
        productName: "Slotly",
        productDescription: "a scheduling tool",
        customSurveyUrl: "https://forms.example/pmf",
        dryRun: false,
      });
    const { emailsDrafted } = await deploy([first, second]);
    expect(emailsDrafted).toMatchObject([
      { to: first, sent: false, flags: heldFlag, receiptIds: [] },
      { to: second, sent: true, flags: [] },
    ]);
    expect(sent).toEqual([second]);
    // Anything but a hold still stops the run.
    getLedger().assignSender("gone@gamma.example", "gmail:removed@alpha.example");
    await expect(deploy(["gone@gamma.example"])).rejects.toThrow();
  });

  it("pmf-survey stops when no mailbox at all can send", async () => {
    caps(5, 20);
    onLlmCall = () => caps(0, 0);
    await expect(
      plays.deployPmfSurvey({
        cohortEmails: [`new${++n}@gamma.example`, `new${++n}@gamma.example`],
        productName: "Slotly",
        productDescription: "a scheduling tool",
        customSurveyUrl: "https://forms.example/pmf",
        dryRun: false,
      }),
    ).rejects.toMatchObject({ name: "SendDeferredError" });
    expect(llmCalls).toBe(1);
  });

  it("concierge makes the call when the prep email went out before the mailbox was paused", async () => {
    caps(0, 20);
    const target = person(A);
    alreadyOut("concierge", target.email, `prep:${new Date().toISOString().slice(0, 10)}`);
    const { outcomes } = await plays.runConcierge({ dryRun: false, targets: [target] });
    expect(outcomes[0]).toMatchObject({
      prepEmail: { sent: true, subject: "went out", flags: [] },
      voice: { summary: "went well" },
      receiptIds: [expect.any(Number), 902],
    });
    expect(sent).toEqual([]);
  });

  it("concierge calls without a prep email from a paused mailbox, and holds only the summary", async () => {
    caps(0, 20);
    const targets = [person(A)];
    const { outcomes } = await plays.runConcierge({ dryRun: false, targets, skipPrepEmail: true });
    expect(outcomes[0]).toMatchObject({
      prepEmail: null,
      voice: { summary: "went well" },
      summaryEmail: { sent: false, subject: REPLY.subject, flags: heldFlag },
      receiptIds: [902],
    });
    // With a prep email first, the whole person waits.
    const withPrep = await plays.runConcierge({ dryRun: false, targets });
    expect(withPrep.outcomes[0]).toMatchObject({ prepEmail: { flags: heldFlag }, voice: null });
    expect(paid.call).toHaveBeenCalledTimes(1);
  });

  it("demo-no-show records an email that already went out, from a paused mailbox", async () => {
    caps(0, 20);
    const target = person(A);
    alreadyOut("demo-no-show", target.email, 0);
    for (const _retry of [1, 2]) {
      const { outcomes } = await plays.runDemoNoShow({ dryRun: false, targets: [target] });
      expect(outcomes[0]).toMatchObject({
        sms: null,
        email: { sent: true, subject: "went out", flags: [] },
        receiptIds: [expect.any(Number)],
      });
    }
    const events = eventsOf(target.email, "demo-no-show");
    expect(events).toHaveLength(1);
    expect(events[0]!.metadata_json).toContain("The text that went out.");
    const prospectId = getLedger().findProspectByEmail(target.email)!.id;
    expect(getLedger().getCadence(prospectId, "demo-no-show")).toMatchObject({ status: "active" });
    expect([sent, llmCalls, paid.sms.mock.calls.length]).toEqual([[], 0, 0]);
  });

  it("demo-no-show still texts about another missed demo", async () => {
    caps(5);
    const target = person(A);
    alreadyOut("demo-no-show", target.email, 0);
    await plays.runDemoNoShow({ dryRun: false, targets: [target] });
    const { outcomes } = await plays.runDemoNoShow({
      dryRun: false,
      targets: [{ ...target, missedAt: "2026-12-22" }],
    });
    expect(outcomes[0]).toMatchObject({ sms: { sent: true }, email: { sent: false } });
    expect(sent).toEqual([]);
  });

  it("pmf-survey records an invite that already went out, once, from a paused mailbox", async () => {
    caps(0, 20);
    const { email } = person(A);
    const url = "https://forms.example/pmf";
    alreadyOut("pmf-survey", email, `invite:${new Date().toISOString().slice(0, 10)}:${url}`);
    for (const _retry of [1, 2]) {
      const { emailsDrafted } = await plays.deployPmfSurvey({
        cohortEmails: [email],
        productName: "Slotly",
        productDescription: "a scheduling tool",
        customSurveyUrl: url,
        dryRun: false,
      });
      expect(emailsDrafted).toMatchObject([
        { sent: true, subject: "went out", flags: [], receiptIds: [expect.any(Number)] },
      ]);
    }
    expect(eventsOf(email, "pmf-survey")).toHaveLength(1);
    expect([sent, llmCalls]).toEqual([[], 0]);
  });

  it("concierge holds a prep email whose mailbox fills up mid-draft, uncalled, and goes on", async () => {
    caps(5, 20);
    onLlmCall = () => caps(0, 20);
    const targets = [person(A), person(B)];
    const { outcomes } = await plays.runConcierge({ dryRun: false, targets });
    expect(outcomes).toMatchObject([
      { prepEmail: { sent: false, subject: REPLY.subject, flags: heldFlag }, voice: null },
      { prepEmail: { sent: true }, voice: { summary: "went well" } },
    ]);
    expect(paid.call).toHaveBeenCalledTimes(1);
  });

  it("concierge keeps the calls made when the pool runs out, and holds the rest", async () => {
    caps(20);
    // Prep and summary for the first person, then the second one's prep.
    onLlmCall = () => {
      if (llmCalls === 3) caps(0);
    };
    const out = person();
    alreadyOut("concierge", out.email, `prep:${new Date().toISOString().slice(0, 10)}`);
    const targets = [person(), person(), person(), out];
    const { outcomes } = await plays.runConcierge({
      dryRun: false,
      targets,
    });
    expect(outcomes).toMatchObject([
      { voice: { summary: "went well" }, summaryEmail: { sent: true } },
      { prepEmail: { subject: REPLY.subject, flags: heldFlag }, voice: null },
      { prepEmail: { subject: "", flags: heldFlag }, voice: null },
      { prepEmail: { sent: true, subject: "went out" }, voice: { summary: "went well" } },
    ]);
  });
});
