import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sendEmailMock = vi.fn();
const upsertProspectMock = vi.fn(() => 99);
const recordSequenceEventMock = vi.fn();
const findProspectByEmailMock = vi.fn<(email: string) => { id: number } | null>();
const listSequenceEventsForProspectPlayMock =
  vi.fn<(pid: number, play: string) => Array<{ step_index: number }>>();
const prospectHasFirstTouchMock = vi.fn<(pid: number) => boolean>();
const getProspectByIdMock = vi.fn<(pid: number) => Record<string, unknown> | null>();
const setProspectIcpVerdictMock = vi.fn();
const skippedCountryMock = vi.fn<() => string | null>(() => null);
const logEventMock = vi.fn<(kind: string, ctx?: Record<string, unknown>, level?: string) => void>();
let countriesConfig: { skip?: string[] } | undefined;

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    loadConfig: () => ({
      walletMode: "cdp",
      llmProvider: "anthropic",
      llmModel: "test",
      telemetryEnabled: false,
      founderName: "J",
      founderEmail: "j@x.dev",
      productOneLiner: "TestProduct",
      productDomain: null,
      sendingDomain: null,
      icpOneLiner: null,
      cadenceOverrides: null,
      founderCredentials: null,
      productPortfolio: null,
      partners: null,
      mobileSignature: false,
      clientId: null,
      ...(countriesConfig ? { countries: countriesConfig } : {}),
    }),
    logEvent: (kind: string, ctx?: Record<string, unknown>, level?: string) =>
      logEventMock(kind, ctx, level),
    sendEmail: (...args: unknown[]) => sendEmailMock(...args),
    getLedger: () => ({
      upsertProspect: upsertProspectMock,
      recordSequenceEvent: recordSequenceEventMock,
      hasSentSequenceEvent: () => false,
      skippedCountry: () => skippedCountryMock(),
      findProspectByEmail: findProspectByEmailMock,
      // sendDraftedEmail reads the stored ICP verdict before a first touch.
      getProspectById: getProspectByIdMock,
      setProspectIcpVerdict: setProspectIcpVerdictMock,
      listSequenceEventsForProspectPlay: listSequenceEventsForProspectPlayMock,
      prospectHasFirstTouch: prospectHasFirstTouchMock,
    }),
    receiptUrlForId: (id: number) => `local://receipt/${id}`,
  };
});

const { emailMismatchHold, sendDraftedEmail } = await import("../src/_lib.ts");
const { getSharedDb } = await import("@oneshot-gtm/core");

function baseOpts(overrides: Partial<Parameters<typeof sendDraftedEmail>[0]> = {}) {
  return {
    playName: "stack-consolidation",
    to: "sam@acme.dev",
    draft: { subject: "s", body: "b" },
    flags: [] as string[],
    prospectMeta: {
      name: "Sam",
      email: "sam@acme.dev",
      company: "Acme",
      linkedin_url: null,
      phone: null,
      source: "test",
    },
    metadata: {},
    dryRun: false,
    ...overrides,
  };
}

beforeEach(() => {
  sendEmailMock.mockReset().mockResolvedValue({ receiptId: 42 });
  upsertProspectMock.mockReset().mockReturnValue(99);
  recordSequenceEventMock.mockReset();
  findProspectByEmailMock.mockReset().mockReturnValue(null);
  listSequenceEventsForProspectPlayMock.mockReset().mockReturnValue([]);
  prospectHasFirstTouchMock.mockReset().mockReturnValue(false);
  getProspectByIdMock.mockReset().mockReturnValue(null);
  setProspectIcpVerdictMock.mockReset();
  skippedCountryMock.mockReset().mockReturnValue(null);
  logEventMock.mockReset();
  countriesConfig = undefined;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("sendDraftedEmail pre-send cadence check", () => {
  it("A: prospect unknown — guard passes, sendEmail called once", async () => {
    findProspectByEmailMock.mockReturnValue(null);
    const opts = baseOpts();
    const out = await sendDraftedEmail(opts);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(recordSequenceEventMock).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ receiptIds: [42], sent: true });
    expect(opts.flags).toEqual([]);
  });

  it("keys the first touch on (play, recipient), not the draft text", async () => {
    await sendDraftedEmail(baseOpts());
    await sendDraftedEmail(baseOpts({ draft: { subject: "rewritten", body: "other" } }));
    const keys = sendEmailMock.mock.calls.map(
      (c) => (c[0] as { idempotencyKey?: string }).idempotencyKey,
    );
    expect(keys[0]).toMatch(/^gtm:[^:]+:email:stack-consolidation:sam@acme\.dev:0$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it("B: prospect found + prior step-0 send — guard fires, sendEmail NOT called", async () => {
    findProspectByEmailMock.mockReturnValue({ id: 7 });
    listSequenceEventsForProspectPlayMock.mockReturnValue([{ step_index: 0 }]);
    const opts = baseOpts();
    const out = await sendDraftedEmail(opts);
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(recordSequenceEventMock).not.toHaveBeenCalled();
    expect(out).toEqual({ receiptIds: [], sent: false });
    expect(opts.flags).toEqual(["already-enrolled"]);
  });

  it("C: prospect found but only step-≥1 events (follow-ups only, no original) — guard passes", async () => {
    findProspectByEmailMock.mockReturnValue({ id: 7 });
    listSequenceEventsForProspectPlayMock.mockReturnValue([{ step_index: 1 }, { step_index: 2 }]);
    const opts = baseOpts();
    const out = await sendDraftedEmail(opts);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(out.sent).toBe(true);
    expect(opts.flags).toEqual([]);
  });

  it("D: dryRun — guard not invoked, sendEmail not called", async () => {
    findProspectByEmailMock.mockReturnValue({ id: 7 });
    listSequenceEventsForProspectPlayMock.mockReturnValue([{ step_index: 0 }]);
    const opts = baseOpts({ dryRun: true });
    const out = await sendDraftedEmail(opts);
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(findProspectByEmailMock).not.toHaveBeenCalled();
    expect(out).toEqual({ receiptIds: [], sent: false });
    expect(opts.flags).toEqual([]);
  });

  it("E: prospect has a step-0 event marked 'replied' — guard still fires (don't re-mail a replier)", async () => {
    // listSequenceEventsForProspectPlay already filters to status IN
    // ('sent','delivered','replied') at the SQL layer, so a replied row
    // shows up here as a normal step-0 entry. The guard must treat it the
    // same as 'sent': re-sending step 0 to someone who's already replied
    // is the worst-flavor duplicate (lands as a fresh thread, in their
    // face, while they're already mid-conversation).
    findProspectByEmailMock.mockReturnValue({ id: 7 });
    listSequenceEventsForProspectPlayMock.mockReturnValue([{ step_index: 0 }]);
    const opts = baseOpts();
    const out = await sendDraftedEmail(opts);
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(out.sent).toBe(false);
    expect(opts.flags).toEqual(["already-enrolled"]);
  });

  it("F: incoming lint flags already non-empty — short-circuits before guard (existing behavior)", async () => {
    findProspectByEmailMock.mockReturnValue({ id: 7 });
    listSequenceEventsForProspectPlayMock.mockReturnValue([{ step_index: 0 }]);
    const opts = baseOpts({ flags: ["ai-vocab"] });
    const out = await sendDraftedEmail(opts);
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(findProspectByEmailMock).not.toHaveBeenCalled();
    expect(out.sent).toBe(false);
    expect(opts.flags).toEqual(["ai-vocab"]); // unchanged
  });

  it("H: prospect first-touched by ANOTHER play — cross-play guard fires, no send", async () => {
    findProspectByEmailMock.mockReturnValue({ id: 7 });
    listSequenceEventsForProspectPlayMock.mockReturnValue([]); // none for THIS play
    prospectHasFirstTouchMock.mockReturnValue(true); // but some play touched them
    const opts = baseOpts();
    const out = await sendDraftedEmail(opts);
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(out).toEqual({ receiptIds: [], sent: false });
    expect(opts.flags).toEqual(["already-contacted"]);
  });

  it("I: allowRecontact bypasses the cross-play guard (breakup-revive path)", async () => {
    findProspectByEmailMock.mockReturnValue({ id: 7 });
    listSequenceEventsForProspectPlayMock.mockReturnValue([]);
    prospectHasFirstTouchMock.mockReturnValue(true);
    const opts = baseOpts({ allowRecontact: true });
    const out = await sendDraftedEmail(opts);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(out.sent).toBe(true);
    expect(opts.flags).toEqual([]);
  });

  it("G: audit context — memo + decisionContext attached to the sendEmail call", async () => {
    findProspectByEmailMock.mockReturnValue(null);
    const opts = baseOpts();
    await sendDraftedEmail(opts);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const [, ctx] = sendEmailMock.mock.calls[0]!;
    expect(ctx).toMatchObject({
      playName: opts.playName,
      memo: `${opts.playName} step 0 → ${opts.to}`,
      decisionContext: expect.objectContaining({
        source: "play.initial",
        prospectEmail: opts.to,
        subject: opts.draft.subject,
      }),
    });
  });
});

describe("sendDraftedEmail cross-workspace override pass-through", () => {
  it("forwards allowContactedElsewhere to sendEmail only when set", async () => {
    await sendDraftedEmail(baseOpts({ allowContactedElsewhere: true }));
    expect(sendEmailMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowContactedElsewhere: true }),
      expect.anything(),
    );
    await sendDraftedEmail(baseOpts({ to: "other@acme.dev" }));
    const [lastInput] = sendEmailMock.mock.calls.at(-1) as [Record<string, unknown>];
    expect(lastInput).not.toHaveProperty("allowContactedElsewhere");
  });
});

// No first touch while another workspace's sequence with the person is live.
// The shared DB is the temp one vitest.setup.ts points ONESHOT_GTM_SHARED at.
describe("sendDraftedEmail live-elsewhere guard", () => {
  const live = (
    workspace: string,
    row: { email?: string | null; linkedinUrl?: string | null; status?: string },
  ) =>
    getSharedDb().syncCadencePresence(
      workspace,
      [
        {
          prospectId: 5,
          playName: "their-play",
          email: row.email ?? null,
          linkedinUrl: row.linkedinUrl ?? null,
          status: row.status ?? "active",
        },
      ],
      "all",
    );
  afterEach(() => {
    for (const ws of ["beta", "default"]) getSharedDb().syncCadencePresence(ws, [], "all");
  });

  it("holds the send while another workspace's cadence is live, never for an ended one", async () => {
    live("beta", { email: "sam@acme.dev" });
    const opts = baseOpts();
    expect(await sendDraftedEmail(opts)).toEqual({ receiptIds: [], sent: false });
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(opts.flags).toEqual(["live-elsewhere"]);

    live("beta", { email: "sam@acme.dev", status: "paused" });
    expect((await sendDraftedEmail(baseOpts())).sent).toBe(false);

    live("beta", { email: "sam@acme.dev", status: "completed" });
    expect((await sendDraftedEmail(baseOpts())).sent).toBe(true);
  });

  it("matches their LinkedIn profile when the address differs", async () => {
    live("beta", { linkedinUrl: "https://www.linkedin.com/in/sam-acme" });
    const opts = baseOpts({
      prospectMeta: {
        ...baseOpts().prospectMeta,
        linkedin_url: "https://linkedin.com/in/Sam-Acme/",
      },
    });
    expect((await sendDraftedEmail(opts)).sent).toBe(false);
    expect(opts.flags).toEqual(["live-elsewhere"]);
  });

  it("never holds for this workspace's own cadence, and allowRecontact bypasses it", async () => {
    live("default", { email: "sam@acme.dev" });
    expect((await sendDraftedEmail(baseOpts())).sent).toBe(true);

    live("beta", { email: "sam@acme.dev" });
    const opts = baseOpts({ allowRecontact: true });
    expect((await sendDraftedEmail(opts)).sent).toBe(true);
    expect(opts.flags).toEqual([]);
  });

  it("is not lifted by the contacted-elsewhere override", async () => {
    live("beta", { email: "sam@acme.dev" });
    const opts = baseOpts({ allowContactedElsewhere: true });
    expect((await sendDraftedEmail(opts)).sent).toBe(false);
    expect(opts.flags).toEqual(["live-elsewhere"]);
  });
});

// The person-level ICP gate on the FIRST touch. This check has always existed
// for follow-ups (_cadence.ts, status "off-icp"), but step 0 had none, so 65
// prospects carrying a `reject` verdict were emailed while only 3 cadences ever
// stopped for it.
describe("sendDraftedEmail person-level ICP gate", () => {
  it("blocks a send when the finder's fresh verdict is reject", async () => {
    const opts = baseOpts({
      icp: { verdict: "reject" as const, reason: "Account Executive — hands it to someone else" },
    });
    const out = await sendDraftedEmail(opts);
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(out).toEqual({ receiptIds: [], sent: false });
    expect(opts.flags).toEqual(["off-icp"]);
  });

  it("blocks a send when a PRIOR audit stored a reject on the prospect", async () => {
    findProspectByEmailMock.mockReturnValue({ id: 7 });
    getProspectByIdMock.mockReturnValue({
      id: 7,
      icp_verdict: "reject",
      icp_verdict_reason: "recruiter",
    });
    const opts = baseOpts();
    const out = await sendDraftedEmail(opts);
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(out.sent).toBe(false);
    expect(opts.flags).toEqual(["off-icp"]);
  });

  it("a human override (fresh pass) wins over a stored reject", async () => {
    // Approving an auto-rejected queue row rewrites its verdict to `pass`
    // (ledger-queue setQueueStatus); the fresh verdict must beat whatever an
    // earlier gate stored on the prospect, or the approval is silently skipped.
    findProspectByEmailMock.mockReturnValue({ id: 7 });
    getProspectByIdMock.mockReturnValue({ id: 7, icp_verdict: "reject", icp_verdict_reason: "AE" });
    const out = await sendDraftedEmail(
      baseOpts({ icp: { verdict: "pass" as const, reason: "human override: AE" } }),
    );
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(out.sent).toBe(true);
  });

  it("FAILS OPEN on unclear and on null — the documented contract", async () => {
    // ledger-prospects.ts's setProspectIcpVerdict doc is explicit that the
    // cadence gate tests === "reject", so `unclear` fails open exactly as
    // NULL does. This gate must not quietly narrow the funnel on an
    // undecided classifier.
    for (const verdict of ["unclear", "pass"] as const) {
      sendEmailMock.mockClear();
      const out = await sendDraftedEmail(baseOpts({ icp: { verdict, reason: "n/a" } }));
      expect(sendEmailMock).toHaveBeenCalledTimes(1);
      expect(out.sent).toBe(true);
    }
    sendEmailMock.mockClear();
    findProspectByEmailMock.mockReturnValue({ id: 7 });
    getProspectByIdMock.mockReturnValue({ id: 7, icp_verdict: null, icp_verdict_reason: null });
    expect((await sendDraftedEmail(baseOpts())).sent).toBe(true);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("persists the verdict the finder already paid to compute", async () => {
    await sendDraftedEmail(baseOpts({ icp: { verdict: "pass" as const, reason: "founder/CTO" } }));
    expect(setProspectIcpVerdictMock).toHaveBeenCalledWith(99, "pass", "founder/CTO");
  });

  it("writes nothing when the play carries no verdict", async () => {
    await sendDraftedEmail(baseOpts());
    expect(setProspectIcpVerdictMock).not.toHaveBeenCalled();
  });

  it("prefers the fresh verdict over a stale stored one", async () => {
    findProspectByEmailMock.mockReturnValue({ id: 7 });
    getProspectByIdMock.mockReturnValue({
      id: 7,
      icp_verdict: "reject",
      icp_verdict_reason: "judged off a bare event role",
    });
    const out = await sendDraftedEmail(
      baseOpts({ icp: { verdict: "pass" as const, reason: "enriched title says Co-Founder" } }),
    );
    expect(out.sent).toBe(true);
  });
});

describe("sendDraftedEmail email-mismatch hold", () => {
  it("holds the send with the email-mismatch flag", async () => {
    const opts = baseOpts({ emailMismatch: true });
    const out = await sendDraftedEmail(opts);
    expect(out).toEqual({ receiptIds: [], sent: false });
    expect(opts.flags).toEqual(["email-mismatch"]);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("records the hold on a draft its lint flags already stop, but not in a dry run", async () => {
    const opts = baseOpts({ emailMismatch: true, flags: ["em-dash"] });
    await sendDraftedEmail(opts);
    expect(opts.flags).toEqual(["em-dash", "email-mismatch"]);
    const dry = baseOpts({ emailMismatch: true, flags: ["em-dash"], dryRun: true });
    await sendDraftedEmail(dry);
    expect(dry.flags).toEqual(["em-dash"]);
  });
});

describe("emailMismatchHold", () => {
  const m = { emailDomain: "northwind.example", companies: ["Acme"] };
  it("holds until this exact address is approved", () => {
    expect(emailMismatchHold({ email: "jo@northwind.example", emailMismatch: m })).toBe(true);
    expect(
      emailMismatchHold({
        email: "Jo@Northwind.example",
        emailMismatch: m,
        emailMismatchApproved: "jo@northwind.example",
      }),
    ).toBe(false);
    expect(
      emailMismatchHold({
        email: "jo@acme.example",
        emailMismatch: m,
        emailMismatchApproved: "jo@northwind.example",
      }),
    ).toBe(true);
  });

  it("does not hold without a recorded mismatch", () => {
    expect(emailMismatchHold({ email: "jo@northwind.example" })).toBe(false);
    expect(emailMismatchHold({ email: "jo@northwind.example", emailMismatch: null })).toBe(false);
    expect(emailMismatchHold(null)).toBe(false);
  });
});

describe("sendDraftedEmail weak-offer hold", () => {
  it("holds the send with the weak-offer flag", async () => {
    const opts = baseOpts({ weakOffer: true });
    const out = await sendDraftedEmail(opts);
    expect(out).toEqual({ receiptIds: [], sent: false });
    expect(opts.flags).toEqual(["weak-offer"]);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("records the hold on a draft its lint flags already stop", async () => {
    const opts = baseOpts({ weakOffer: true, flags: ["em-dash"] });
    const out = await sendDraftedEmail(opts);
    expect(out.sent).toBe(false);
    expect(opts.flags).toEqual(["em-dash", "weak-offer"]);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("leaves a lint-flagged draft of an off-ICP person to the fit hold", async () => {
    const opts = baseOpts({
      weakOffer: true,
      flags: ["em-dash"],
      icp: { verdict: "reject" as const, reason: "AE" },
    });
    await sendDraftedEmail(opts);
    expect(opts.flags).toEqual(["em-dash"]);
  });

  it("does not record it in a dry run", async () => {
    const opts = baseOpts({ weakOffer: true, flags: ["em-dash"], dryRun: true });
    await sendDraftedEmail(opts);
    expect(opts.flags).toEqual(["em-dash"]);
  });

  it("lets a fit hold win when both apply", async () => {
    const opts = baseOpts({ weakOffer: true, icp: { verdict: "reject" as const, reason: "AE" } });
    await sendDraftedEmail(opts);
    expect(opts.flags).toEqual(["off-icp"]);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});

describe("sendDraftedEmail title-company-conflict hold", () => {
  it("holds the send, and records the hold beside other flags", async () => {
    const clean = baseOpts({ titleConflict: true });
    expect((await sendDraftedEmail(clean)).sent).toBe(false);
    expect(clean.flags).toEqual(["title-company-conflict"]);
    const linted = baseOpts({ titleConflict: true, flags: ["em-dash"] });
    await sendDraftedEmail(linted);
    expect(linted.flags).toEqual(["em-dash", "title-company-conflict"]);
  });
});

describe("sendDraftedEmail skip event redaction", () => {
  it("logs only to_domain (never the full recipient address) for play.skipped_* events", async () => {
    const email = "private.person@acme.dev";
    const expectRedacted = (kind: string) => {
      const call = logEventMock.mock.calls.find(([k]) => k === kind);
      expect(call, kind).toBeDefined();
      const ctx = call?.[1] ?? {};
      expect(ctx["to_domain"], kind).toBe("acme.dev");
      expect(ctx, kind).not.toHaveProperty("to");
      expect(JSON.stringify(ctx), kind).not.toContain("private.person");
    };

    countriesConfig = { skip: ["DE"] };
    skippedCountryMock.mockReturnValue("DE");
    await sendDraftedEmail(baseOpts({ to: email, flags: ["em-dash"] }));
    expectRedacted("play.skipped_country");

    logEventMock.mockReset();
    await sendDraftedEmail(baseOpts({ to: email }));
    expectRedacted("play.skipped_country");

    skippedCountryMock.mockReturnValue(null);
    countriesConfig = undefined;

    logEventMock.mockReset();
    await sendDraftedEmail(
      baseOpts({ to: email, icp: { verdict: "reject", reason: "wrong role" } }),
    );
    expectRedacted("play.skipped_off_icp");

    logEventMock.mockReset();
    await sendDraftedEmail(baseOpts({ to: email, emailMismatch: true }));
    expectRedacted("play.skipped_email_mismatch");

    logEventMock.mockReset();
    await sendDraftedEmail(baseOpts({ to: email, titleConflict: true }));
    expectRedacted("play.skipped_title_conflict");

    logEventMock.mockReset();
    await sendDraftedEmail(baseOpts({ to: email, weakOffer: true }));
    expectRedacted("play.skipped_weak_offer");

    logEventMock.mockReset();
    const shared = getSharedDb();
    shared.syncCadencePresence(
      "other-ws",
      [
        {
          prospectId: 5,
          playName: "show-hn",
          email,
          linkedinUrl: null,
          status: "active",
        },
      ],
      "all",
    );
    try {
      await sendDraftedEmail(baseOpts({ to: email }));
      expectRedacted("play.skipped_live_elsewhere");
    } finally {
      shared.syncCadencePresence("other-ws", [], "all");
    }
  });
});
