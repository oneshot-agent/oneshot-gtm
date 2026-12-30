import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ledger as LedgerType } from "@oneshot-gtm/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let ledger: LedgerType;
let home: string;
let priorConfig: string | null;
let priorShared: string | undefined;
let invitesLeft: number | null = null;
const emails: string[] = [];
const invites: string[] = [];

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    canInviteOnLinkedInNow: (invitee: Parameters<typeof actual.canInviteOnLinkedIn>[0]) =>
      actual.canInviteOnLinkedIn(invitee, {
        ledger,
        inbox: { hasConversationWith: () => false },
      }),
    invitesLeftToday: () => invitesLeft,
    sendEmail: async (input: { to: string }) => ({ receiptId: emails.push(input.to) }),
    linkedInConversationFor: () => null,
    linkedInOutreachAccount: () => ({ workspace: "default", accountId: "acct-1" }),
    hasAnySendCapacity: () => true,
    logEvent: () => {},
  };
});
vi.mock("@oneshot-gtm/intel", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel")),
  loadPrompt: () => "prompt",
  complete: async () => ({
    content: JSON.stringify({
      subject: "Quick follow-up",
      body: "I can automate vendor renewals end to end before they lapse. Your ops lead gets back the hours spent chasing signatures each week. Worth testing on one renewal?",
    }),
  }),
}));

const { _resetConfigCacheForTests, configDir, Ledger, loadConfig, saveConfig } =
  await import("@oneshot-gtm/core");
await import("../src/post-funding.ts");
await import("../src/repo-interest.ts");
const { sendDraftedEmail } = await import("../src/_lib.ts");
const { runEmailPlay } = await import("../src/_run-play.ts");
const { PLAYS } = await import("../src/registry.ts");
const { recordKnownConnection, sendLinkedInInvite } =
  await import("../src/_linkedin-first-touch.ts");
const { voidKnownConnection } = await import("../src/_linkedin-connection.ts");
const { liveLinkedInInvite } = await import("../src/_linkedin-invites.ts");
const {
  advanceCadence,
  continueCadencesOntoLinkedIn,
  enrollInCadence,
  nextStepInfo,
  previewCadenceStep,
  previewCadenceStepBatch,
  sendCadenceStep,
  sendCadenceStepBatch,
} = await import("../src/_cadence.ts");

const configPath = () => join(configDir(), "config.json");

function countries(lists: { first?: string[]; skip?: string[] }): void {
  saveConfig({
    ...loadConfig(),
    founderName: "Founder",
    founderEmail: "founder@product.example",
    productOneLiner: "a GTM workspace",
    productBrief: null,
    linkedinContinuation: true,
    linkedin: { writer: "template" },
    countries: lists,
  });
}

beforeEach(() => {
  priorConfig = existsSync(configPath()) ? readFileSync(configPath(), "utf8") : null;
  priorShared = process.env["ONESHOT_GTM_SHARED"];
  home = mkdtempSync(join(tmpdir(), "oneshot-plays-countries-"));
  process.env["ONESHOT_GTM_SHARED"] = join(home, "shared");
  ledger = new Ledger(join(home, "ledger.sqlite"));
  invitesLeft = null;
  emails.length = 0;
  invites.length = 0;
  countries({});
});

afterEach(() => {
  ledger.close();
  if (priorShared === undefined) delete process.env["ONESHOT_GTM_SHARED"];
  else process.env["ONESHOT_GTM_SHARED"] = priorShared;
  if (priorConfig === null) rmSync(configPath(), { force: true });
  else writeFileSync(configPath(), priorConfig);
  _resetConfigCacheForTests();
  rmSync(home, { recursive: true, force: true });
});

const personAt = (slug: string) => ({
  name: `${slug[0]!.toUpperCase()}${slug.slice(1)} Moreau`,
  email: `${slug}@acme.example`,
  company: "Acme",
});

function prospect(slug: string, country: string | null): number {
  const prospectId = ledger.upsertProspect({
    ...personAt(slug),
    linkedin_url: `https://www.linkedin.com/in/${slug}-moreau`,
  });
  if (country) ledger.saveCountry({ prospectId }, { country, source: "profile" });
  return prospectId;
}

function sentIntro(prospectId: number, playName: string): void {
  ledger.recordSequenceEvent({
    prospectId,
    playName,
    stepIndex: 0,
    channel: "email",
    status: "sent",
    metadata: { subject: "Intro", body: "Intro body." },
  });
}

describe("a first email", () => {
  // Both ways a first email goes out: the reviewed draft, and the drain's play run.
  async function flagsOf(slug: string, queueId: number | null): Promise<string[][]> {
    const target = personAt(slug);
    const flags: string[] = [];
    await sendDraftedEmail({
      playName: "show-hn",
      to: target.email,
      queueId,
      draft: { subject: "Quick note", body: "Hello." },
      flags,
      prospectMeta: target,
      dryRun: false,
    });
    const run = await runEmailPlay(
      {
        playName: "free-pilot",
        promptName: "free-pilot-email",
        maxBodyWords: 150,
        enrollCadence: false,
        toEmail: (t: typeof target) => t.email,
        prepare: async () => ({ dossier: "facts", receiptIds: [] }),
        buildInputBlock: (t) => `PROSPECT: ${t.name}`,
        prospectMeta: (t) => t,
      },
      { dryRun: false, queueId, targets: [target] },
    );
    return [flags, run.drafted[0]!.flags];
  }

  it("is held on the row's saved country at every gate, and the reason names that country", async () => {
    // The stored prospect says otherwise: the row's value is the one used.
    prospect("klaus", "US");
    const queueId = ledger.enqueueTarget({
      playName: "show-hn",
      payload: personAt("klaus"),
      dedupeKey: "klaus",
      source: "find:show-hn",
    })!;
    ledger.saveCountry({ queueId }, { country: "DE", source: "company" });
    countries({ skip: ["DE"] });
    const held = "skipped-country: Germany is on this workspace's list of skipped countries";
    expect(await flagsOf("klaus", queueId)).toEqual([[held], [held]]);
    expect(emails).toEqual([]);

    countries({ skip: ["US"] });
    const flags: string[] = [];
    const sent = await sendDraftedEmail({
      playName: "show-hn",
      to: personAt("klaus").email,
      queueId,
      draft: { subject: "Quick note", body: "Hello." },
      flags,
      prospectMeta: personAt("klaus"),
      dryRun: false,
    });
    expect([sent.sent, flags]).toEqual([true, []]);
  });

  it("records skipped-country even when copy lint flags are present, and enforces row country in breakup-revive", async () => {
    countries({ skip: ["DE"] });
    const target = personAt("eva");
    const queueId = ledger.enqueueTarget({
      playName: "breakup-revive",
      payload: target,
      dedupeKey: "eva",
      source: "find:breakup-revive",
    })!;
    ledger.saveCountry({ queueId }, { country: "DE", source: "profile" });

    // Copy lint flag + skipped country: skipped-country is still recorded on the first attempt.
    const flags = ["em-dash"];
    const res = await sendDraftedEmail({
      playName: "show-hn",
      to: target.email,
      queueId,
      draft: { subject: "Quick note", body: "Hello — world." },
      flags,
      prospectMeta: target,
      dryRun: false,
    });
    expect(res.sent).toBe(false);
    expect(flags).toEqual([
      "em-dash",
      "skipped-country: Germany is on this workspace's list of skipped countries",
    ]);

    // breakup-revive via PLAYS forwards queueId/queueIds and respects the row's saved country.
    prospect("eva", "US");
    const revive = await PLAYS["breakup-revive"]!.run({
      dryRun: false,
      queueIds: [queueId],
      targets: [{ ...target, daysCold: 70, lastEventAt: null }],
    });
    expect(revive.drafted[0]!.sent).toBe(false);
    expect(revive.drafted[0]!.flags).toContain(
      "skipped-country: Germany is on this workspace's list of skipped countries",
    );
    expect(emails).toEqual([]);
  });

  it("carries the queue row's saved country onto a newly created prospect across email and LinkedIn first touches", async () => {
    const emailRow = ledger.enqueueTarget({
      playName: "show-hn",
      payload: personAt("nina"),
      dedupeKey: "nina-email",
      source: "find:show-hn",
    })!;
    ledger.saveCountry({ queueId: emailRow }, { country: "FR", source: "profile" });
    const sent = await sendDraftedEmail({
      playName: "show-hn",
      to: personAt("nina").email,
      queueId: emailRow,
      draft: { subject: "Quick note", body: "Hello." },
      flags: [],
      prospectMeta: personAt("nina"),
      dryRun: false,
    });
    expect(sent.sent).toBe(true);
    const nina = ledger.findProspectByEmail(personAt("nina").email)!;
    expect(ledger.getProspectById(nina.id)).toMatchObject({
      country: "FR",
      country_source: "profile",
    });

    const liRow = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { ...personAt("omar"), linkedinUrl: "https://www.linkedin.com/in/omar-moreau" },
      dedupeKey: "omar-li",
      source: "find:show-hn",
      channel: "linkedin",
    })!;
    ledger.saveCountry({ queueId: liRow }, { country: "GB", source: "profile" });
    const liOut = await sendLinkedInInvite({
      row: {
        id: liRow,
        playName: "show-hn",
        payload: { ...personAt("omar"), linkedinUrl: "https://www.linkedin.com/in/omar-moreau" },
        notes: null,
      },
      note: "Hi",
      sender: {
        accountId: "acct-1",
        call: async () => ({ invitation_id: "inv-omar", status: "sent" }),
      },
      workspace: "default",
    });
    expect(liOut.sent).toBe(true);
    if (liOut.sent) {
      expect(ledger.getProspectById(liOut.prospectId)).toMatchObject({
        country: "GB",
        country_source: "profile",
      });
    }
  });

  it("goes by the prospect when there is no row, and is never held for an unknown country", async () => {
    countries({ skip: ["DE"] });
    prospect("anna", "DE");
    expect((await flagsOf("anna", null))[0]).toEqual([expect.stringMatching(/^skipped-country/)]);
    prospect("sam", null);
    expect((await flagsOf("sam", null))[0]).toEqual([]);
    expect(emails).toEqual(["sam@acme.example"]);
  });

  it("does not stop a sequence that is already running", async () => {
    countries({ skip: ["DE"] });
    const prospectId = prospect("anna", "DE");
    sentIntro(prospectId, "post-funding");
    ledger.enrollCadence({
      prospectId,
      playName: "post-funding",
      nextDueAt: "2026-10-05 00:00:00",
    });
    ledger.setCadenceOffer({
      prospectId,
      playName: "post-funding",
      offer: { offer: "automate vendor renewals end to end", steps: "" },
      candidates: [],
      origin: "intro",
    });
    await previewCadenceStep({ prospectId, playName: "post-funding" });
    const step = await sendCadenceStep({ prospectId, playName: "post-funding" });
    expect(step.action).toBe("step-sent");
    expect(emails).toEqual(["anna@acme.example"]);
  });
});

it("refuses a LinkedIn first touch on the queue row's country, connected or not", async () => {
  countries({ skip: ["DE"] });
  const payload = { ...personAt("klaus"), linkedinUrl: "https://www.linkedin.com/in/klaus-moreau" };
  const id = ledger.enqueueTarget({
    playName: "show-hn",
    payload,
    dedupeKey: "klaus",
    source: "find:show-hn",
    channel: "linkedin",
  })!;
  ledger.saveCountry({ queueId: id }, { country: "DE", source: "profile" });
  const row = { id, playName: "show-hn", payload, notes: null };
  const calls: unknown[] = [];
  const sender = { accountId: "acct-1", call: async (op: unknown) => calls.push(op) };
  const common = { row, sender, workspace: "default" };
  const invited = await sendLinkedInInvite({ ...common, note: "Hi" });
  const connected = recordKnownConnection({ ...common, connection: { readAt: "2026-12-01" } });
  for (const out of [invited, connected])
    expect(out).toMatchObject({ sent: false, guard: "skipped-country" });
  expect(calls).toEqual([]);
});

describe("LinkedIn requests on Cadences", () => {
  const playName = "repo-interest";

  /** A sequence whose email went out and whose next step is the connection request. */
  function due(slug: string, country: string | null, day: number) {
    const prospectId = prospect(slug, country);
    sentIntro(prospectId, playName);
    enrollInCadence({ prospectId, playName });
    const nextDueAt = `2000-01-0${day}T00:00:00.000Z`;
    ledger.advanceCadence({ prospectId, playName, newStep: 1, nextDueAt });
    return { prospectId, playName };
  }
  const four = () => [
    due("dana", null, 1),
    due("claire", "FR", 2),
    due("morgan", "US", 4),
    due("alex", "US", 3),
  ];
  const linkedIn = async (_workspace: string, op: unknown) => {
    const { kind, profile } = op as { kind: string; profile?: string };
    if (kind === "account")
      return { limits: { invites: { limit: 25, remaining: 20, resets_at: null } } };
    if (kind !== "invite") throw new Error(`unexpected op: ${kind}`);
    invites.push(profile!.replace(/^.*\/in\/|-moreau$/g, ""));
    return { invitation_id: `inv-${invites.length}`, status: "sent" };
  };

  it.each([
    [{}, ["dana", "claire", "morgan", "alex"]],
    [{ first: ["US"] }, ["alex", "morgan", "claire", "dana"]],
  ])("go out in order for %j", async (lists, order) => {
    const items = four();
    countries(lists);
    await previewCadenceStepBatch(items);
    await sendCadenceStepBatch(items, undefined, linkedIn);
    expect(invites).toEqual(order);
  });

  it("give the invites left today to first countries", async () => {
    const items = four();
    invitesLeft = 2;
    const kept = async () =>
      (await previewCadenceStepBatch(items)).filter((r) => r.ok).map((r) => r.prospectId);
    expect(await kept()).toEqual([items[0]!.prospectId, items[1]!.prospectId]);
    countries({ first: ["US"] });
    expect(await kept()).toEqual([items[2]!.prospectId, items[3]!.prospectId]);
  });

  it("ranks voided-connection replacement requests with continuation invites by countries.first", async () => {
    const clairePayload = {
      ...personAt("claire"),
      linkedinUrl: "https://www.linkedin.com/in/claire-moreau",
    };
    const claireRow = ledger.enqueueTarget({
      playName,
      payload: clairePayload,
      dedupeKey: "claire-voided",
      source: "find:repo-interest",
      channel: "linkedin",
    })!;
    ledger.saveCountry({ queueId: claireRow }, { country: "FR", source: "profile" });
    const rec = recordKnownConnection({
      row: { id: claireRow, playName, payload: clairePayload, notes: null },
      connection: { readAt: "2026-12-01" },
      sender: { accountId: "acct-1" },
      workspace: "default",
    });
    expect(rec.sent).toBe(true);
    if (!rec.sent) throw new Error("expected known connection to record");
    const frVoidedId = rec.prospectId;
    voidKnownConnection({
      prospectId: frVoidedId,
      playName,
      invite: liveLinkedInInvite(frVoidedId, playName)!,
      linkedinUrl: clairePayload.linkedinUrl,
    });
    ledger.advanceCadence({
      prospectId: frVoidedId,
      playName,
      newStep: 0,
      nextDueAt: "2000-01-01T00:00:00.000Z",
    });
    const frReplacement = { prospectId: frVoidedId, playName };
    const usContinuation = due("alex", "US", 2);

    invitesLeft = 1;
    const plain = await previewCadenceStepBatch([frReplacement, usContinuation]);
    expect(plain.map((r) => r.heldBack ?? false)).toEqual([false, false]);
    for (const { prospectId } of [frReplacement, usContinuation]) {
      ledger.clearCadenceDraft({ prospectId, playName });
    }

    countries({ first: ["US"] });
    const held = await previewCadenceStepBatch([frReplacement, usContinuation]);
    expect(held.find((r) => r.prospectId === usContinuation.prospectId)?.ok).toBe(true);
    expect(held.find((r) => r.prospectId === frReplacement.prospectId)).toMatchObject({
      ok: false,
      heldBack: true,
    });

    invitesLeft = null;
    await previewCadenceStepBatch([frReplacement, usContinuation]);
    await sendCadenceStepBatch([frReplacement, usContinuation], undefined, linkedIn);
    expect(invites).toEqual(["alex", "claire"]);
  });

  it("run in that order when they are due", async () => {
    four();
    const order = async () =>
      (await advanceCadence({ dryRun: true })).details.map((d) => d.prospectEmail!.split("@")[0]);
    expect(await order()).toEqual(["dana", "claire", "alex", "morgan"]);
    countries({ first: ["US"] });
    expect(await order()).toEqual(["alex", "morgan", "claire", "dana"]);
  });

  it("does not abort sendCadenceStepBatch on an unregistered saved step", async () => {
    const claire = due("claire", "FR", 2);
    const alex = due("alex", "US", 3);
    const brokenProspect = prospect("broken", "FR");
    sentIntro(brokenProspect, playName);
    ledger.enrollCadence({
      prospectId: brokenProspect,
      playName,
      nextDueAt: "2000-01-01T00:00:00.000Z",
    });
    const enrolledAt = ledger.getCadence(brokenProspect, playName)!.enrolled_at;
    ledger.saveCadencePlan(brokenProspect, playName, enrolledAt, [
      { id: "removed:step", dayOffset: 2, channel: "email", label: "removed" },
    ]);
    countries({ first: ["US"] });

    expect(() => nextStepInfo(playName, 0, brokenProspect)).toThrow(/no longer registered/);

    const items = [{ prospectId: brokenProspect, playName }, claire, alex];
    const previews = await previewCadenceStepBatch(items);
    expect(previews.find((r) => r.prospectId === brokenProspect)).toMatchObject({
      ok: false,
      error: expect.stringContaining("no longer registered"),
    });
    expect(previews.find((r) => r.prospectId === alex.prospectId)).toMatchObject({ ok: true });
    expect(previews.find((r) => r.prospectId === claire.prospectId)).toMatchObject({ ok: true });

    const batch = await sendCadenceStepBatch(items, undefined, linkedIn);
    expect(batch.find((r) => r.prospectId === brokenProspect)).toMatchObject({
      ok: false,
      error: expect.stringContaining("no longer registered"),
    });
    expect(batch.find((r) => r.prospectId === alex.prospectId)).toMatchObject({ ok: true });
    expect(batch.find((r) => r.prospectId === claire.prospectId)).toMatchObject({ ok: true });
    expect(invites).toEqual(["alex", "claire"]);
  });

  it("are scheduled in that order by continue-cadences", () => {
    const people = [
      ["dana", null],
      ["claire", "FR"],
      ["alex", "US"],
      ["morgan", "US"],
    ] as const;
    const slugs = new Map<number, string>();
    const plan = [{ id: "base:1", dayOffset: 4, channel: "email" as const, label: "follow-up" }];
    for (const [i, [slug, country]] of people.entries()) {
      const prospectId = prospect(slug, country);
      slugs.set(prospectId, slug);
      sentIntro(prospectId, playName);
      ledger.enrollCadence({ prospectId, playName, nextDueAt: "2026-09-10 00:00:00" });
      const enrolledAt = `2026-09-0${i + 1} 00:00:00`;
      const { db } = ledger as unknown as {
        db: { query: (sql: string) => { run: (...args: unknown[]) => void } };
      };
      db.query("UPDATE cadence_state SET enrolled_at = ? WHERE prospect_id = ?").run(
        enrolledAt,
        prospectId,
      );
      ledger.saveCadencePlan(prospectId, playName, enrolledAt, plan);
      ledger.setCadenceStatus({ prospectId, playName, status: "completed" });
    }
    const order = () =>
      continueCadencesOntoLinkedIn({ perDay: 1 }).extended.map((e) => slugs.get(e.prospectId));
    expect(order()).toEqual(["morgan", "alex", "claire", "dana"]);
    countries({ first: ["US"] });
    expect(order()).toEqual(["alex", "morgan", "claire", "dana"]);
    countries({ skip: ["US"] });
    expect(order()).toEqual(["claire", "dana"]);
  });

  it.each([
    ["DE", ["morgan"]],
    ["US", []],
  ])("skipping %s goes by the queue row's US, not the prospect's DE", async (skip, sent) => {
    const prospectId = prospect("morgan", "DE");
    const queueId = ledger.enqueueTarget({
      playName,
      payload: personAt("morgan"),
      dedupeKey: "morgan-skip-row",
      source: "find:repo-interest",
    })!;
    ledger.saveCountry({ queueId }, { country: "US", source: "company" });
    ledger.setQueueProspectId(queueId, prospectId);
    sentIntro(prospectId, playName);
    enrollInCadence({ prospectId, playName, queueId });
    const nextDueAt = "2000-01-02T00:00:00.000Z";
    ledger.advanceCadence({ prospectId, playName, newStep: 1, nextDueAt });
    const batch = [{ prospectId, playName }];
    // Drafted before the setting, so the send path's own guard decides too.
    await previewCadenceStepBatch(batch);
    countries({ skip: [skip] });
    await sendCadenceStepBatch(batch, undefined, linkedIn);
    expect(invites).toEqual(sent);
  });

  it("prefers the cadence's linked queue row country over the prospect's country when ranking", async () => {
    const rowCountryProspect = prospect("morgan", "FR");
    const queueId = ledger.enqueueTarget({
      playName,
      payload: personAt("morgan"),
      dedupeKey: "morgan-row-country",
      source: "find:repo-interest",
    })!;
    // Company-sourced US on the row stays US even after linking to a profile-sourced FR prospect.
    ledger.saveCountry({ queueId }, { country: "US", source: "company" });
    ledger.setQueueProspectId(queueId, rowCountryProspect);
    sentIntro(rowCountryProspect, playName);
    enrollInCadence({ prospectId: rowCountryProspect, playName, queueId });
    ledger.advanceCadence({
      prospectId: rowCountryProspect,
      playName,
      newStep: 1,
      nextDueAt: "2000-01-02T00:00:00.000Z",
    });

    const frEarlier = due("claire", "FR", 1);
    countries({ first: ["US"] });
    const batch = [frEarlier, { prospectId: rowCountryProspect, playName }];
    await previewCadenceStepBatch(batch);
    await sendCadenceStepBatch(batch, undefined, linkedIn);
    expect(invites).toEqual(["morgan", "claire"]);

    // continueCadencesOntoLinkedIn applies the same queue-row precedence.
    const plan = [{ id: "base:1", dayOffset: 4, channel: "email" as const, label: "follow-up" }];
    const pRow = prospect("alex", "FR");
    const qRow = ledger.enqueueTarget({
      playName: "post-funding",
      payload: personAt("alex"),
      dedupeKey: "alex-row-country",
      source: "find:post-funding",
    })!;
    ledger.saveCountry({ queueId: qRow }, { country: "US", source: "company" });
    ledger.setQueueProspectId(qRow, pRow);
    sentIntro(pRow, "post-funding");
    ledger.enrollCadence({
      prospectId: pRow,
      playName: "post-funding",
      nextDueAt: "2026-09-10 00:00:00",
      queueId: qRow,
    });
    const pOther = prospect("dana", "FR");
    sentIntro(pOther, "post-funding");
    ledger.enrollCadence({
      prospectId: pOther,
      playName: "post-funding",
      nextDueAt: "2026-09-10 00:00:00",
    });
    const { db } = ledger as unknown as {
      db: { query: (sql: string) => { run: (...args: unknown[]) => void } };
    };
    db.query("UPDATE cadence_state SET enrolled_at = ? WHERE prospect_id = ?").run(
      "2026-09-01 00:00:00",
      pOther,
    );
    db.query("UPDATE cadence_state SET enrolled_at = ? WHERE prospect_id = ?").run(
      "2026-09-02 00:00:00",
      pRow,
    );
    ledger.saveCadencePlan(pOther, "post-funding", "2026-09-01 00:00:00", plan);
    ledger.saveCadencePlan(pRow, "post-funding", "2026-09-02 00:00:00", plan);
    ledger.setCadenceStatus({ prospectId: pOther, playName: "post-funding", status: "completed" });
    ledger.setCadenceStatus({ prospectId: pRow, playName: "post-funding", status: "completed" });

    const extended = continueCadencesOntoLinkedIn({ perDay: 1 }).extended.map((e) => e.prospectId);
    expect(extended).toEqual([pRow, pOther]);
  });
});
