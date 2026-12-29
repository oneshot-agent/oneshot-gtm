import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ledger as LedgerType } from "@oneshot-gtm/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let ledger: LedgerType;
let home: string;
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

const { Ledger, loadConfig, saveConfig } = await import("@oneshot-gtm/core");
await import("../src/post-funding.ts");
await import("../src/repo-interest.ts");
const { sendDraftedEmail } = await import("../src/_lib.ts");
const { runEmailPlay } = await import("../src/_run-play.ts");
const { recordKnownConnection, sendLinkedInInvite } =
  await import("../src/_linkedin-first-touch.ts");
const {
  advanceCadence,
  continueCadencesOntoLinkedIn,
  enrollInCadence,
  previewCadenceStep,
  previewCadenceStepBatch,
  sendCadenceStep,
  sendCadenceStepBatch,
} = await import("../src/_cadence.ts");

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

  it("run in that order when they are due", async () => {
    four();
    const order = async () =>
      (await advanceCadence({ dryRun: true })).details.map((d) => d.prospectEmail!.split("@")[0]);
    expect(await order()).toEqual(["dana", "claire", "alex", "morgan"]);
    countries({ first: ["US"] });
    expect(await order()).toEqual(["alex", "morgan", "claire", "dana"]);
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
});
