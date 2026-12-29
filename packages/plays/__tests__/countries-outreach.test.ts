import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CountriesConfig, Ledger as LedgerType } from "@oneshot-gtm/core";
import { SKIPPED_COUNTRY_FLAG } from "@oneshot-gtm/shared-types";

let ledger: LedgerType;
let home: string;
let prevHome: string | undefined;
let countriesCfg: CountriesConfig | undefined;
const sentEmails: Array<{ to: string; subject: string }> = [];
const sentInvites: string[] = [];

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    currentWorkspaceName: () => "alpha",
    loadConfig: () => ({
      ...actual.loadConfig(),
      founderName: "Founder",
      founderEmail: "founder@product.example",
      productOneLiner: "a GTM workspace",
      productBrief: "We automate vendor renewals.",
      linkedinContinuation: true,
      linkedin: { writer: "template" },
      ...(countriesCfg ? { countries: countriesCfg } : {}),
    }),
    sendEmail: async (input: { to: string; subject: string }) => {
      sentEmails.push({ to: input.to, subject: input.subject });
      return { receiptId: sentEmails.length };
    },
    listInbox: async () => ({ emails: [], has_more: false }),
    linkedInConversationFor: () => null,
    linkedInOutreachAccount: () => ({ workspace: "alpha", accountId: "acct-1" }),
    hasAnySendCapacity: () => true,
    logEvent: () => {},
  };
});

vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: () => "prompt",
    complete: async () => ({
      content: JSON.stringify({
        subject: "Quick follow-up",
        body: "I can automate vendor renewals end to end before they lapse. Your ops lead gets back the hours spent chasing signatures each week. Worth testing on one renewal?",
      }),
    }),
  };
});

const { Ledger, getLinkedInInboxStore, getSharedDb } = await import("@oneshot-gtm/core");
await import("../src/post-funding.ts");
await import("../src/repo-interest.ts");
const { sendDraftedEmail } = await import("../src/_lib.ts");
const {
  continueCadencesOntoLinkedIn,
  enrollInCadence,
  previewCadenceStep,
  previewCadenceStepBatch,
  sendCadenceStep,
  sendCadenceStepBatch,
} = await import("../src/_cadence.ts");

beforeEach(() => {
  prevHome = process.env["ONESHOT_GTM_HOME"];
  home = mkdtempSync(join(tmpdir(), "oneshot-plays-countries-"));
  process.env["ONESHOT_GTM_HOME"] = home;
  ledger = new Ledger(join(home, "ledger.sqlite"));
  countriesCfg = undefined;
  sentEmails.length = 0;
  sentInvites.length = 0;
});

afterEach(() => {
  ledger.close();
  if (prevHome === undefined) delete process.env["ONESHOT_GTM_HOME"];
  else process.env["ONESHOT_GTM_HOME"] = prevHome;
  rmSync(home, { recursive: true, force: true });
});

describe("first email skip vs running sequence continuation", () => {
  it("blocks first email for a skipped country, allows unknown, and continues already-running sequences", async () => {
    countriesCfg = { skip: ["DE"] };

    // 1. First email to DE is blocked with SKIPPED_COUNTRY_FLAG.
    const flagsDe: string[] = [];
    const blocked = await sendDraftedEmail({
      playName: "show-hn",
      to: "klaus@acme.example",
      draft: { subject: "Quick note", body: "Hello Klaus." },
      flags: flagsDe,
      prospectMeta: {
        name: "Klaus Weber",
        email: "klaus@acme.example",
        company: "Acme",
        country: "DE",
        country_source: "profile",
      },
      dryRun: false,
    });
    expect(blocked.sent).toBe(false);
    expect(flagsDe).toContain(SKIPPED_COUNTRY_FLAG);
    expect(sentEmails).toHaveLength(0);

    // 2. First email to unknown country still sends.
    const flagsUnknown: string[] = [];
    const sentUnknown = await sendDraftedEmail({
      playName: "show-hn",
      to: "sam@acme.de",
      draft: { subject: "Quick note", body: "Hello Sam." },
      flags: flagsUnknown,
      prospectMeta: {
        name: "Sam Rivera",
        email: "sam@acme.de",
        company: "Acme",
      },
      dryRun: false,
    });
    expect(sentUnknown.sent).toBe(true);
    expect(sentEmails).toHaveLength(1);

    // 3. An already-running sequence for a prospect in DE continues its follow-up email.
    const runningId = ledger.upsertProspect({
      name: "Anna Becker",
      email: "anna@acme.example",
      company: "Acme",
      country: "DE",
      country_source: "profile",
    });
    ledger.recordSequenceEvent({
      prospectId: runningId,
      playName: "post-funding",
      stepIndex: 0,
      channel: "email",
      status: "sent",
      receiptId: 99,
      metadata: { subject: "Intro", body: "First email before DE was skipped." },
    });
    ledger.enrollCadence({
      prospectId: runningId,
      playName: "post-funding",
      nextDueAt: "2026-10-05 00:00:00",
    });
    ledger.setCadenceOffer({
      prospectId: runningId,
      playName: "post-funding",
      offer: { offer: "automate vendor renewals end to end", steps: "" },
      candidates: [],
      origin: "intro",
    });
    await previewCadenceStep({ prospectId: runningId, playName: "post-funding" });
    const followUp = await sendCadenceStep({
      prospectId: runningId,
      playName: "post-funding",
    });
    expect(followUp.action).toBe("step-sent");
    expect(followUp.receiptIds.length).toBeGreaterThan(0);
    expect(sentEmails.some((e) => e.to === "anna@acme.example")).toBe(true);
  });

  it("lets a person's profile country beat a company country in sendDraftedEmail skip gate", async () => {
    countriesCfg = { skip: ["DE"] };

    // Stored profile country DE beats incoming company country US -> blocked.
    ledger.upsertProspect({
      name: "Klaus Profile",
      email: "klaus-prof@acme.example",
      company: "US Corp",
      country: "DE",
      country_source: "profile",
    });
    const flagsBlocked: string[] = [];
    const blocked = await sendDraftedEmail({
      playName: "show-hn",
      to: "klaus-prof@acme.example",
      draft: { subject: "Quick note", body: "Hello Klaus." },
      flags: flagsBlocked,
      prospectMeta: {
        name: "Klaus Profile",
        email: "klaus-prof@acme.example",
        company: "US Corp",
        country: "US",
        country_source: "company",
      },
      dryRun: false,
    });
    expect(blocked.sent).toBe(false);
    expect(flagsBlocked).toContain(SKIPPED_COUNTRY_FLAG);

    // Stored profile country US beats incoming company country DE -> allowed.
    ledger.upsertProspect({
      name: "Alex Profile",
      email: "alex-prof@acme.example",
      company: "DE Corp",
      country: "US",
      country_source: "profile",
    });
    const flagsAllowed: string[] = [];
    const allowed = await sendDraftedEmail({
      playName: "show-hn",
      to: "alex-prof@acme.example",
      draft: { subject: "Quick note", body: "Hello Alex." },
      flags: flagsAllowed,
      prospectMeta: {
        name: "Alex Profile",
        email: "alex-prof@acme.example",
        company: "DE Corp",
        country: "DE",
        country_source: "company",
      },
      dryRun: false,
    });
    expect(allowed.sent).toBe(true);
    expect(flagsAllowed).not.toContain(SKIPPED_COUNTRY_FLAG);
  });
});

describe("LinkedIn continuation batch priority — countries.first", () => {
  function seedContinuationInvite(
    name: string,
    slug: string,
    country: string | null,
    dueAt: string,
  ): { prospectId: number; playName: string } {
    const pid = ledger.upsertProspect({
      name,
      email: `${slug}@acme.example`,
      company: "Acme",
      linkedin_url: `https://www.linkedin.com/in/${slug}`,
      country,
      country_source: country ? "profile" : null,
    });
    // repo-interest has 1 email step (index 0); continuation invite is at current_step = 1.
    ledger.recordSequenceEvent({
      prospectId: pid,
      playName: "repo-interest",
      stepIndex: 0,
      channel: "email",
      status: "sent",
      receiptId: pid * 10,
      metadata: { subject: "Intro", body: "Intro body." },
    });
    enrollInCadence({
      prospectId: pid,
      playName: "repo-interest",
    });
    ledger.advanceCadence({
      prospectId: pid,
      playName: "repo-interest",
      newStep: 1,
      nextDueAt: dueAt,
    });
    return { prospectId: pid, playName: "repo-interest" };
  }

  it("sends LinkedIn continuation requests to first countries oldest-first, then other known, then unknown last", async () => {
    // Ensure shared stores are initialized for the invite guard.
    getSharedDb();
    getLinkedInInboxStore();

    const unknown = seedContinuationInvite(
      "Dana Stone",
      "dana-stone",
      null,
      "2000-01-01T00:00:00.000Z",
    );
    const fr = seedContinuationInvite(
      "Claire Moreau",
      "claire-moreau",
      "FR",
      "2000-01-02T00:00:00.000Z",
    );
    const usOld = seedContinuationInvite(
      "Alex Carter",
      "alex-carter",
      "US",
      "2000-01-03T00:00:00.000Z",
    );
    const usNew = seedContinuationInvite(
      "Morgan Reed",
      "morgan-reed",
      "US",
      "2000-01-04T00:00:00.000Z",
    );

    countriesCfg = { first: ["US"] };
    const items = [unknown, fr, usNew, usOld];

    await previewCadenceStepBatch(items);
    const results = await sendCadenceStepBatch(items, undefined, async (_workspace, op) => {
      const o = op as { kind?: string; profile?: string };
      if (o.kind === "account") {
        return { limits: { invites: { limit: 25, remaining: 20, resets_at: null } } };
      }
      if (o.kind === "invite") {
        sentInvites.push(String(o.profile ?? ""));
        return { invitation_id: `inv-${sentInvites.length}`, status: "sent" };
      }
      throw new Error(`unexpected op: ${String(o.kind)}`);
    });

    expect(results.every((r) => r.ok)).toBe(true);
    expect(sentInvites).toEqual([
      "https://www.linkedin.com/in/alex-carter",
      "https://www.linkedin.com/in/morgan-reed",
      "https://www.linkedin.com/in/claire-moreau",
      "https://www.linkedin.com/in/dana-stone",
    ]);
  });

  it("leaves LinkedIn continuation batch order unchanged when no countries are configured", async () => {
    getSharedDb();
    getLinkedInInboxStore();

    const unknown = seedContinuationInvite(
      "Taylor Brooks",
      "taylor-brooks",
      null,
      "2000-01-01T00:00:00.000Z",
    );
    const us = seedContinuationInvite(
      "Jordan Blake",
      "jordan-blake",
      "US",
      "2000-01-02T00:00:00.000Z",
    );

    countriesCfg = undefined;
    const items = [unknown, us];

    await previewCadenceStepBatch(items);
    const results = await sendCadenceStepBatch(items, undefined, async (_workspace, op) => {
      const o = op as { kind?: string; profile?: string };
      if (o.kind === "account") {
        return { limits: { invites: { limit: 25, remaining: 20, resets_at: null } } };
      }
      if (o.kind === "invite") {
        sentInvites.push(String(o.profile ?? ""));
        return { invitation_id: `inv-${sentInvites.length}`, status: "sent" };
      }
      throw new Error(`unexpected op: ${String(o.kind)}`);
    });

    expect(results.every((r) => r.ok)).toBe(true);
    expect(sentInvites).toEqual([
      "https://www.linkedin.com/in/taylor-brooks",
      "https://www.linkedin.com/in/jordan-blake",
    ]);
  });

  it("orders interleaved LinkedIn invites transitively while keeping non-invite positions fixed", async () => {
    getSharedDb();
    getLinkedInInboxStore();

    function seedEmailFollowUp(
      name: string,
      slug: string,
      country: string | null,
      dueAt: string,
    ): { prospectId: number; playName: string } {
      const pid = ledger.upsertProspect({
        name,
        email: `${slug}@acme.example`,
        company: "Acme",
        country,
        country_source: country ? "profile" : null,
      });
      ledger.recordSequenceEvent({
        prospectId: pid,
        playName: "post-funding",
        stepIndex: 0,
        channel: "email",
        status: "sent",
        receiptId: pid * 10,
        metadata: { subject: "Intro", body: "Intro body." },
      });
      ledger.enrollCadence({
        prospectId: pid,
        playName: "post-funding",
        nextDueAt: dueAt,
      });
      ledger.setCadenceOffer({
        prospectId: pid,
        playName: "post-funding",
        offer: { offer: "automate vendor renewals end to end", steps: "" },
        candidates: [],
        origin: "intro",
      });
      return { prospectId: pid, playName: "post-funding" };
    }

    const unknownInvite = seedContinuationInvite(
      "Dana Unknown",
      "dana-unknown",
      null,
      "2000-01-01T00:00:00.000Z",
    );
    const emailFr = seedEmailFollowUp(
      "Lucie Martin",
      "lucie-martin",
      "FR",
      "2000-01-02T00:00:00.000Z",
    );
    const usNewInvite = seedContinuationInvite(
      "Morgan New",
      "morgan-new",
      "US",
      "2000-01-04T00:00:00.000Z",
    );
    const emailDe = seedEmailFollowUp("Hans Bauer", "hans-bauer", "DE", "2000-01-01T12:00:00.000Z");
    const usOldInvite = seedContinuationInvite(
      "Alex Old",
      "alex-old",
      "US",
      "2000-01-03T00:00:00.000Z",
    );

    countriesCfg = { first: ["US"] };
    const items = [unknownInvite, emailFr, usNewInvite, emailDe, usOldInvite];

    await previewCadenceStepBatch(items);
    const settledOrder: number[] = [];
    const results = await sendCadenceStepBatch(
      items,
      (item) => {
        settledOrder.push(item.prospectId);
      },
      async (_workspace, op) => {
        const o = op as { kind?: string; profile?: string };
        if (o.kind === "account") {
          return { limits: { invites: { limit: 25, remaining: 20, resets_at: null } } };
        }
        if (o.kind === "invite") {
          sentInvites.push(String(o.profile ?? ""));
          return { invitation_id: `inv-${sentInvites.length}`, status: "sent" };
        }
        throw new Error(`unexpected op: ${String(o.kind)}`);
      },
    );

    expect(results.every((r) => r.ok)).toBe(true);
    // Invite slots (0, 2, 4) are filled oldest-first by priority country; email slots (1, 3) do not move.
    expect(settledOrder).toEqual([
      usOldInvite.prospectId,
      emailFr.prospectId,
      usNewInvite.prospectId,
      emailDe.prospectId,
      unknownInvite.prospectId,
    ]);
    expect(sentInvites).toEqual([
      "https://www.linkedin.com/in/alex-old",
      "https://www.linkedin.com/in/morgan-new",
      "https://www.linkedin.com/in/dana-unknown",
    ]);
  });

  it("blocks a first email via runEmailPlay when the queue row's saved column country is skipped even if absent from payload", async () => {
    const { runEmailPlay } = await import("../src/_run-play.ts");
    // Enqueue before DE is skipped, with country only in the column (not payload_json).
    const qid = ledger.enqueueTarget({
      playName: "free-pilot",
      dedupeKey: "col-only-de",
      source: "find:local-business",
      payload: {
        name: "Klaus Weber",
        email: "klaus-col@acme.example",
        company: "Acme",
      },
      country: "DE",
      countrySource: "profile",
    })!;
    countriesCfg = { skip: ["DE"] };

    const out = await runEmailPlay(
      {
        playName: "free-pilot",
        promptName: "free-pilot-email",
        maxBodyWords: 150,
        enrollCadence: false,
        toEmail: (t: { email: string }) => t.email,
        prepare: async () => ({ dossier: "facts", receiptIds: [] }),
        buildInputBlock: (t: { name: string }) => `PROSPECT: ${t.name}`,
        prospectMeta: (t: { name: string; email: string; company: string }) => ({
          name: t.name,
          email: t.email,
          company: t.company,
          source: "free-pilot",
        }),
      },
      {
        dryRun: false,
        queueId: qid,
        targets: [
          {
            name: "Klaus Weber",
            email: "klaus-col@acme.example",
            company: "Acme",
          },
        ],
      },
    );
    expect(out.drafted[0]?.sent).toBe(false);
    expect(out.drafted[0]?.flags).toContain(SKIPPED_COUNTRY_FLAG);
    expect(sentEmails).toHaveLength(0);
  });

  it("leaves an unclassifiable cadence item unprioritized instead of throwing in sendCadenceStepBatch", async () => {
    getSharedDb();
    getLinkedInInboxStore();
    const us = seedContinuationInvite("Alex Safe", "alex-safe", "US", "2000-01-01T00:00:00.000Z");
    const badPid = ledger.upsertProspect({
      name: "Unknown Play",
      email: "bad@acme.example",
      company: "Acme",
    });
    ledger.enrollCadence({
      prospectId: badPid,
      playName: "not-a-registered-play",
      nextDueAt: "2000-01-01T00:00:00.000Z",
    });
    countriesCfg = { first: ["US"] };
    await previewCadenceStepBatch([us]);

    const results = await sendCadenceStepBatch(
      [{ prospectId: badPid, playName: "not-a-registered-play" }, us],
      undefined,
      async (_workspace, op) => {
        const o = op as { kind?: string; profile?: string };
        if (o.kind === "account") {
          return { limits: { invites: { limit: 25, remaining: 20, resets_at: null } } };
        }
        if (o.kind === "invite") {
          sentInvites.push(String(o.profile ?? ""));
          return { invitation_id: `inv-${sentInvites.length}`, status: "sent" };
        }
        throw new Error(`unexpected op: ${String(o.kind)}`);
      },
    );
    expect(results).toHaveLength(2);
    expect(results.find((r) => r.prospectId === us.prospectId)?.ok).toBe(true);
  });
});

describe("continueCadencesOntoLinkedIn — country priority and empty default", () => {
  function seedCompletedEmailCadence(
    name: string,
    slug: string,
    country: string | null,
    enrolledAt: string,
  ): number {
    const pid = ledger.upsertProspect({
      name,
      email: `${slug}@acme.example`,
      company: "Acme",
      linkedin_url: `https://www.linkedin.com/in/${slug}`,
      country,
      country_source: country ? "profile" : null,
    });
    ledger.recordSequenceEvent({
      prospectId: pid,
      playName: "repo-interest",
      stepIndex: 0,
      channel: "email",
      status: "sent",
      receiptId: pid * 10,
      metadata: { subject: "Intro", body: "Intro body." },
    });
    // Enroll without LinkedIn continuation steps so continueCadencesOntoLinkedIn picks it up.
    ledger.enrollCadence({
      prospectId: pid,
      playName: "repo-interest",
      nextDueAt: enrolledAt,
    });
    ledger.saveCadencePlan(
      pid,
      "repo-interest",
      ledger.getCadence(pid, "repo-interest")!.enrolled_at,
      [{ id: "base:1", dayOffset: 4, channel: "email", label: "follow-up" }],
    );
    ledger.setCadenceStatus({ prospectId: pid, playName: "repo-interest", status: "completed" });
    const raw = ledger as unknown as {
      db: {
        prepare: (sql: string) => { run: (...args: unknown[]) => void };
      };
    };
    raw.db
      .prepare("UPDATE cadence_state SET enrolled_at = ? WHERE prospect_id = ? AND play_name = ?")
      .run(enrolledAt, pid, "repo-interest");
    raw.db
      .prepare("UPDATE cadence_plans SET enrollment = ? WHERE prospect_id = ? AND play_name = ?")
      .run(enrolledAt, pid, "repo-interest");
    return pid;
  }

  it("keeps newest-first order when no first countries are set, and uses oldest-first within tiers when first is set", () => {
    getSharedDb();
    getLinkedInInboxStore();

    const pUnknown = seedCompletedEmailCadence(
      "Dana Stone",
      "dana-cont",
      null,
      "2026-09-01 00:00:00",
    );
    const pFr = seedCompletedEmailCadence(
      "Claire Moreau",
      "claire-cont",
      "FR",
      "2026-09-02 00:00:00",
    );
    const pUsOld = seedCompletedEmailCadence(
      "Alex Carter",
      "alex-cont",
      "US",
      "2026-09-03 00:00:00",
    );
    const pUsNew = seedCompletedEmailCadence(
      "Morgan Reed",
      "morgan-cont",
      "US",
      "2026-09-04 00:00:00",
    );
    const now = new Date("2026-10-16T09:00:00Z");

    // Empty countries config: preserves pre-existing newest-first order (enrolled_at DESC).
    countriesCfg = undefined;
    const plain = continueCadencesOntoLinkedIn({ write: false, now, perDay: 1 });
    expect(plain.extended.map((e) => e.prospectId)).toEqual([pUsNew, pUsOld, pFr, pUnknown]);

    // With countries.first set: priority countries oldest-first, other known oldest-first, unknown last.
    countriesCfg = { first: ["US"] };
    const prioritized = continueCadencesOntoLinkedIn({ write: false, now, perDay: 1 });
    expect(prioritized.extended.map((e) => e.prospectId)).toEqual([pUsOld, pUsNew, pFr, pUnknown]);
    expect(prioritized.extended.map((e) => e.dueAt)).toEqual([
      "2026-10-16T09:00:00.000Z",
      "2026-10-17T09:00:00.000Z",
      "2026-10-18T09:00:00.000Z",
      "2026-10-19T09:00:00.000Z",
    ]);
  });
});
