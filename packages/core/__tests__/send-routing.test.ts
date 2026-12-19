import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "../src/ledger.ts";
import type { EmailIdentity, OneShotConfig } from "../src/types.ts";

// Real on-disk ledger (assignments + receipt counters are SQL), mocked config.
let dbPath: string;
let ledger: Ledger;
let mockCfg: Partial<OneShotConfig>;

vi.mock("../src/config.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/config.ts")>("../src/config.ts");
  return {
    ...actual,
    loadConfig: () => ({ ...actual.loadConfig(), ...mockCfg }),
  };
});

vi.mock("../src/ledger.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/ledger.ts")>("../src/ledger.ts");
  return {
    ...actual,
    getLedger: () => ledger,
  };
});

const {
  SendDeferredError,
  isSendDeferred,
  isCredentialsMissingDeferred,
  isEmailSendDeferred,
  isPinnedSenderCredentialsMissing,
  isTransientToolError,
  resolveSenderIdentity,
  resolveSenderSlot,
  hasAnySendCapacity,
  todayStartSqliteUtc,
  warmupCap,
  capGroupKey,
  identityCapacities,
  poolSendCapacity,
} = await import("../src/send-routing.ts");
const { LEGACY_ONESHOT_ID } = await import("../src/identities.ts");

const gmailA: EmailIdentity = {
  id: "gmail:a@x.com",
  provider: "gmail",
  address: "a@x.com",
  maxPerDay: 50,
  warmup: { startPerDay: 10, incrementPerWeek: 10 },
};
const gmailB: EmailIdentity = {
  id: "gmail:b@x.com",
  provider: "gmail",
  address: "b@x.com",
  maxPerDay: 50,
  warmup: { startPerDay: 10, incrementPerWeek: 10 },
};
const oneshotId: EmailIdentity = {
  id: "oneshot-main",
  provider: "oneshot",
  sendingDomain: "x-mail.com",
  maxPerDay: null,
  warmup: null,
};

function recordSend(identityId: string, playName = "test-play"): void {
  ledger.recordReceipt({ playName, callType: "email.send", senderIdentity: identityId });
}

beforeEach(() => {
  dbPath = join(
    tmpdir(),
    `oneshot-gtm-routing-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  ledger = new Ledger(dbPath);
  mockCfg = { emailIdentities: [gmailA, gmailB], emailProvider: "oneshot" };
});

afterEach(() => {
  ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
});

describe("warmupCap", () => {
  const now = new Date("2026-06-12T12:00:00Z");

  it("is uncapped only when maxPerDay and warmup are both null", () => {
    expect(warmupCap(oneshotId, null, now)).toBe(Infinity);
  });

  it("starts at startPerDay before any send", () => {
    expect(warmupCap(gmailA, null, now)).toBe(10);
  });

  it("ramps by incrementPerWeek per full week since first send", () => {
    expect(warmupCap(gmailA, "2026-06-12 11:00:00", now)).toBe(10); // <1 week
    expect(warmupCap(gmailA, "2026-06-05 12:00:00", now)).toBe(20); // exactly 1 week
    expect(warmupCap(gmailA, "2026-05-15 12:00:00", now)).toBe(50); // 4 weeks
  });

  it("clamps at maxPerDay", () => {
    expect(warmupCap(gmailA, "2025-01-01 00:00:00", now)).toBe(50);
  });

  it("fixed cap without warmup returns maxPerDay flat", () => {
    const fixed: EmailIdentity = { ...gmailA, warmup: null, maxPerDay: 30 };
    expect(warmupCap(fixed, null, now)).toBe(30);
  });
});

describe("daily counting (SQLite timestamp format)", () => {
  it("counts a receipt recorded right now — same-day rows are not excluded", () => {
    recordSend(gmailA.id);
    expect(ledger.countEmailSendsSince(gmailA.id, todayStartSqliteUtc())).toBe(1);
  });

  it("only counts email.send receipts for the given identity", () => {
    recordSend(gmailA.id);
    ledger.recordReceipt({ playName: "p", callType: "llm.complete", senderIdentity: gmailA.id });
    recordSend(gmailB.id);
    expect(ledger.countEmailSendsSince(gmailA.id, todayStartSqliteUtc())).toBe(1);
  });
});

describe("resolveSenderIdentity", () => {
  it("pins a fresh prospect to the most-available identity and stays sticky", () => {
    // Tilt capacity: gmailA has sent 3 today, gmailB none.
    for (let i = 0; i < 3; i++) recordSend(gmailA.id);
    const first = resolveSenderIdentity("new@acme.com");
    expect(first.id).toBe(gmailB.id);
    // Sticky even after B's capacity drops below A's.
    for (let i = 0; i < 9; i++) recordSend(gmailB.id);
    expect(resolveSenderIdentity("new@acme.com").id).toBe(gmailB.id);
  });

  it("prefers warming (capped) identities over an uncapped overflow identity", () => {
    // Regression: "most remaining capacity" must not let an uncapped OneShot
    // identity (∞ remaining) starve the warming Gmail accounts forever.
    mockCfg = { emailIdentities: [oneshotId, gmailA], emailProvider: "oneshot" };
    expect(resolveSenderIdentity("warmup@acme.com").id).toBe(gmailA.id);
  });

  it("falls back to the uncapped identity once every capped one is full", () => {
    mockCfg = {
      emailIdentities: [oneshotId, { ...gmailA, maxPerDay: 0, warmup: null }],
      emailProvider: "oneshot",
    };
    expect(resolveSenderIdentity("overflow@acme.com").id).toBe(oneshotId.id);
  });

  it("tie on remaining capacity breaks toward fewer sends today", () => {
    // A: cap 50, sent 10 → remaining 40. B: cap 45 (fixed), sent 5 → remaining 40.
    const fixedA: EmailIdentity = { ...gmailA, warmup: null, maxPerDay: 50 };
    const fixedB: EmailIdentity = { ...gmailB, warmup: null, maxPerDay: 45 };
    mockCfg = { emailIdentities: [fixedA, fixedB], emailProvider: "oneshot" };
    for (let i = 0; i < 10; i++) recordSend(fixedA.id);
    for (let i = 0; i < 5; i++) recordSend(fixedB.id);
    expect(resolveSenderIdentity("tie@acme.com").id).toBe(fixedB.id);
  });

  it("throws a config error (not deferral) when the pinned identity was removed", () => {
    ledger.assignSender("pinned@acme.com", "gone-identity");
    expect(() => resolveSenderIdentity("pinned@acme.com")).toThrow(/no longer configured/);
    try {
      resolveSenderIdentity("pinned@acme.com");
    } catch (err) {
      expect(isSendDeferred(err)).toBe(false);
    }
  });

  it("lazy-pins prospects with pre-rotation email history to the legacy identity", () => {
    mockCfg = {
      emailIdentities: [
        { id: LEGACY_ONESHOT_ID, provider: "oneshot", maxPerDay: null, warmup: null },
        gmailA,
      ],
      emailProvider: "oneshot",
    };
    const prospectId = ledger.upsertProspect({ email: "old@acme.com", source: "show-hn" });
    ledger.recordSequenceEvent({
      prospectId,
      playName: "show-hn",
      stepIndex: 0,
      channel: "email",
      status: "sent",
    });
    expect(resolveSenderIdentity("old@acme.com").id).toBe(LEGACY_ONESHOT_ID);
    // …and the pin persisted.
    expect(ledger.getSenderAssignment("old@acme.com")).toBe(LEGACY_ONESHOT_ID);
  });

  it("defers when every identity is at its cap", () => {
    mockCfg = {
      emailIdentities: [{ ...gmailA, maxPerDay: 0, warmup: null }],
      emailProvider: "oneshot",
    };
    expect(() => resolveSenderIdentity("fresh@acme.com")).toThrow(SendDeferredError);
    expect(hasAnySendCapacity()).toBe(false);
  });

  it("legacy mode (null identities) routes everything to the synthesized uncapped identity", () => {
    mockCfg = { emailIdentities: null, emailProvider: "oneshot" };
    const identity = resolveSenderIdentity("anyone@acme.com");
    expect(identity.id).toBe(LEGACY_ONESHOT_ID);
    expect(hasAnySendCapacity()).toBe(true);
  });

  it("assignment race: INSERT OR IGNORE keeps the first winner", () => {
    expect(ledger.assignSender("race@acme.com", gmailA.id)).toBe(gmailA.id);
    expect(ledger.assignSender("race@acme.com", gmailB.id)).toBe(gmailA.id);
  });
});

describe("per-domain capping (OneShot mailboxes share a domain budget)", () => {
  const ramp = { startPerDay: 10, incrementPerWeek: 10 };
  const onA: EmailIdentity = {
    id: "oneshot:a@acme.com",
    provider: "oneshot",
    sendingDomain: "acme.com",
    mailbox: "a",
    maxPerDay: 50,
    warmup: ramp,
  };
  const onB: EmailIdentity = {
    id: "oneshot:b@acme.com",
    provider: "oneshot",
    sendingDomain: "acme.com",
    mailbox: "b",
    maxPerDay: 50,
    warmup: ramp,
  };
  const onOther: EmailIdentity = {
    id: "oneshot:c@other.com",
    provider: "oneshot",
    sendingDomain: "other.com",
    mailbox: "c",
    maxPerDay: 50,
    warmup: ramp,
  };

  /** Record a send and back-date its created_at (SQLite UTC) for ramp-anchor tests. */
  function recordSendAt(identityId: string, createdAtSqlite: string): void {
    const id = ledger.recordReceipt({
      playName: "test-play",
      callType: "email.send",
      senderIdentity: identityId,
    });
    (ledger as unknown as { db: { prepare(s: string): { run(...a: unknown[]): unknown } } }).db
      .prepare("UPDATE receipts SET created_at = ? WHERE id = ?")
      .run(createdAtSqlite, id);
  }

  it("groups oneshot identities by domain, gmail by id", () => {
    expect(capGroupKey(onA)).toBe(capGroupKey(onB)); // same domain → one group
    expect(capGroupKey(onA)).not.toBe(capGroupKey(onOther));
    expect(capGroupKey(gmailA)).not.toBe(capGroupKey(gmailB)); // gmail per-account
  });

  it("counts both mailboxes on one domain against a single ramp, then defers", () => {
    mockCfg = { emailIdentities: [onA, onB], emailProvider: "oneshot" };
    // Fresh-day cap for the domain = startPerDay = 10. Split 6 + 4 across mailboxes.
    for (let i = 0; i < 6; i++) recordSend(onA.id);
    for (let i = 0; i < 4; i++) recordSend(onB.id);
    expect(() => resolveSenderIdentity("fresh@x.com")).toThrow(SendDeferredError);
    expect(hasAnySendCapacity()).toBe(false);
  });

  it("keeps separate domains on independent budgets", () => {
    mockCfg = { emailIdentities: [onA, onOther], emailProvider: "oneshot" };
    for (let i = 0; i < 10; i++) recordSend(onA.id); // acme.com full (cap 10)
    expect(resolveSenderIdentity("fresh@x.com").id).toBe(onOther.id);
  });

  it("spreads new prospects across mailboxes within a domain (tie-break on own sends)", () => {
    mockCfg = { emailIdentities: [onA, onB], emailProvider: "oneshot" };
    // Domain not full (3/10). A sent 2, B sent 1 → shared remaining 7; tie breaks to B.
    for (let i = 0; i < 2; i++) recordSend(onA.id);
    recordSend(onB.id);
    expect(resolveSenderIdentity("fresh@x.com").id).toBe(onB.id);
  });

  it("an uncapped mailbox makes its whole domain uncapped (overflow absorber)", () => {
    const onUncapped: EmailIdentity = {
      id: "oneshot:bulk@acme.com",
      provider: "oneshot",
      sendingDomain: "acme.com",
      mailbox: "bulk",
      maxPerDay: null,
      warmup: null,
    };
    mockCfg = { emailIdentities: [onA, onUncapped], emailProvider: "oneshot" };
    for (let i = 0; i < 100; i++) recordSend(onA.id); // would blow any finite cap
    // Domain has an uncapped member → still has capacity (overflow), never defers.
    expect(() => resolveSenderIdentity("fresh@x.com")).not.toThrow();
    expect(hasAnySendCapacity()).toBe(true);
  });

  it("anchors the domain ramp on the EARLIEST mailbox's first send", () => {
    mockCfg = { emailIdentities: [onA, onB], emailProvider: "oneshot" };
    // onA's first send was 15 days ago → 2 full weeks → domain ramp 10 + 2*10 = 30.
    const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace("T", " ");
    recordSendAt(onA.id, fifteenDaysAgo);
    const caps = identityCapacities();
    expect(caps.get(onA.id)?.capToday).toBe(30);
    expect(caps.get(onB.id)?.capToday).toBe(30); // shared ceiling
  });

  it("identityCapacities reports the shared domain total vs each mailbox's own sends", () => {
    mockCfg = { emailIdentities: [onA, onB], emailProvider: "oneshot" };
    for (let i = 0; i < 3; i++) recordSend(onA.id);
    recordSend(onB.id);
    const caps = identityCapacities();
    expect(caps.get(onA.id)?.identitySentToday).toBe(3);
    expect(caps.get(onB.id)?.identitySentToday).toBe(1);
    expect(caps.get(onA.id)?.domainSentToday).toBe(4); // shared
    expect(caps.get(onB.id)?.domainSentToday).toBe(4);
  });

  it("gmail accounts on the same email domain do NOT share a cap", () => {
    const gA: EmailIdentity = { ...gmailA, address: "a@team.com" };
    const gB: EmailIdentity = { ...gmailB, address: "b@team.com" };
    mockCfg = { emailIdentities: [gA, gB], emailProvider: "oneshot" };
    for (let i = 0; i < 10; i++) recordSend(gA.id); // gA full (cap 10), gB untouched
    expect(resolveSenderIdentity("fresh@x.com").id).toBe(gB.id);
  });

  it("poolSendCapacity counts a shared domain's budget once, plus solo groups", () => {
    mockCfg = { emailIdentities: [onA, onB, gmailA], emailProvider: "oneshot" };
    recordSend(onA.id);
    recordSend(onB.id);
    recordSend(gmailA.id);
    const pool = poolSendCapacity();
    expect(pool.sentToday).toBe(3);
    // acme.com group cap (ramp start 10, counted ONCE) + gmailA's own 10.
    expect(pool.capToday).toBe(20);
  });

  it("poolSendCapacity reports a null cap when any group is uncapped", () => {
    mockCfg = { emailIdentities: [gmailA, oneshotId], emailProvider: "oneshot" };
    recordSend(gmailA.id);
    const pool = poolSendCapacity();
    expect(pool.sentToday).toBe(1);
    expect(pool.capToday).toBeNull();
  });

  it("leaves credentials_missing Smartlead SMTP identities out of rotation and daily-cap total", () => {
    const slMissing: EmailIdentity = {
      id: "smartlead:missing@mail.example",
      provider: "smartlead",
      address: "missing@mail.example",
      maxPerDay: 40,
      warmup: null,
      sendVia: "smtp",
    };
    const slApi: EmailIdentity = {
      id: "smartlead:api@mail.example",
      provider: "smartlead",
      address: "api@mail.example",
      maxPerDay: 25,
      warmup: null,
      sendVia: "provider",
    };
    ledger.mailboxes.setState(`health:${slMissing.id}`, {
      identityId: slMissing.id,
      address: slMissing.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });
    // Provider-API Smartlead identity also missing IMAP password stays routable for API sends.
    ledger.mailboxes.setState(`health:${slApi.id}`, {
      identityId: slApi.id,
      address: slApi.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });

    // Only missing SMTP mailbox → 0 capacity, rotation defers.
    mockCfg = { emailIdentities: [slMissing], emailProvider: "oneshot" };
    expect(hasAnySendCapacity()).toBe(false);
    expect(poolSendCapacity()).toEqual({ sentToday: 0, capToday: 0 });
    expect(identityCapacities().get(slMissing.id)).toMatchObject({ capToday: 0, remaining: 0 });
    expect(() => resolveSenderIdentity("fresh1@x.com")).toThrow(SendDeferredError);

    // Working mailbox alongside missing SMTP mailbox → picks working, cap excludes missing.
    mockCfg = { emailIdentities: [slMissing, gmailA], emailProvider: "oneshot" };
    expect(hasAnySendCapacity()).toBe(true);
    expect(poolSendCapacity()).toEqual({ sentToday: 0, capToday: 10 });
    expect(resolveSenderIdentity("fresh2@x.com").id).toBe(gmailA.id);

    // Smartlead sendVia: "provider" stays in rotation and daily-cap total.
    mockCfg = { emailIdentities: [slMissing, slApi], emailProvider: "oneshot" };
    expect(poolSendCapacity()).toEqual({ sentToday: 0, capToday: 25 });
    expect(resolveSenderIdentity("fresh3@x.com").id).toBe(slApi.id);

    // Once health recovers to connected, slMissing rejoins rotation and cap total.
    ledger.mailboxes.setState(`health:${slMissing.id}`, {
      identityId: slMissing.id,
      address: slMissing.address,
      lastSyncAt: new Date().toISOString(),
      status: "connected",
      error: null,
      backfillRemaining: false,
      messages: 0,
    });
    mockCfg = { emailIdentities: [slMissing], emailProvider: "oneshot" };
    expect(hasAnySendCapacity()).toBe(true);
    expect(poolSendCapacity()).toEqual({ sentToday: 0, capToday: 40 });
    expect(resolveSenderIdentity("fresh4@x.com").id).toBe(slMissing.id);
  });

  it("counts recorded sends today from a credentials_missing mailbox while keeping its remaining capacity and cap at zero", () => {
    const slMissing: EmailIdentity = {
      id: "smartlead:sent-then-missing@mail.example",
      provider: "smartlead",
      address: "sent-then-missing@mail.example",
      maxPerDay: null,
      warmup: null,
      sendVia: "smtp",
    };
    const gmailA: EmailIdentity = {
      id: "gmail:healthy@mail.example",
      provider: "gmail",
      address: "healthy@mail.example",
      maxPerDay: 10,
      warmup: null,
    };
    for (let i = 0; i < 3; i++) {
      ledger.recordReceipt({
        playName: "p",
        callType: "email.send",
        senderIdentity: slMissing.id,
      });
    }
    ledger.recordReceipt({
      playName: "p",
      callType: "email.send",
      senderIdentity: gmailA.id,
    });
    ledger.mailboxes.setState(`health:${slMissing.id}`, {
      identityId: slMissing.id,
      address: slMissing.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });

    mockCfg = { emailIdentities: [slMissing], emailProvider: "oneshot" };
    expect(hasAnySendCapacity()).toBe(false);
    expect(poolSendCapacity()).toEqual({ sentToday: 3, capToday: 0 });
    expect(identityCapacities().get(slMissing.id)).toEqual({
      capToday: 0,
      domainSentToday: 3,
      identitySentToday: 3,
      remaining: 0,
    });

    mockCfg = { emailIdentities: [slMissing, gmailA], emailProvider: "oneshot" };
    expect(hasAnySendCapacity()).toBe(true);
    expect(poolSendCapacity()).toEqual({ sentToday: 4, capToday: 10 });
    expect(identityCapacities().get(slMissing.id)).toEqual({
      capToday: 0,
      domainSentToday: 3,
      identitySentToday: 3,
      remaining: 0,
    });
    expect(identityCapacities().get(gmailA.id)).toEqual({
      capToday: 10,
      domainSentToday: 1,
      identitySentToday: 1,
      remaining: 9,
    });
    expect(resolveSenderIdentity("fresh-after-sends@x.com").id).toBe(gmailA.id);
  });

  it("defers a pre-existing assignment to a credentials_missing Smartlead SMTP identity in a mixed pool without changing affinity or spending a reservation", () => {
    const slMissing: EmailIdentity = {
      id: "smartlead:missing@mail.example",
      provider: "smartlead",
      address: "missing@mail.example",
      maxPerDay: 40,
      warmup: null,
      sendVia: "smtp",
    };
    const gmailGood: EmailIdentity = {
      id: "gmail:good@mail.example",
      provider: "gmail",
      address: "good@mail.example",
      maxPerDay: 10,
      warmup: null,
    };
    ledger.mailboxes.setState(`health:${slMissing.id}`, {
      identityId: slMissing.id,
      address: slMissing.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });
    mockCfg = { emailIdentities: [slMissing, gmailGood], emailProvider: "oneshot" };
    ledger.assignSender("pinned@target.example", slMissing.id);

    // Mixed pool still has capacity and routes fresh prospects to the healthy Gmail identity.
    expect(hasAnySendCapacity()).toBe(true);
    expect(isPinnedSenderCredentialsMissing("pinned@target.example")).toBe(true);
    expect(isPinnedSenderCredentialsMissing("fresh@target.example")).toBe(false);
    expect(ledger.getSenderAssignment("fresh@target.example")).toBeNull();
    expect(ledger.liveSendReservations().byGroup.size).toBe(0);
    expect(resolveSenderIdentity("fresh@target.example").id).toBe(gmailGood.id);
    const reservationsBefore = ledger.liveSendReservations().byGroup.get(`id:${gmailGood.id}`) ?? 0;

    // Pinned prospect must throw typed SendDeferredError, preserve thread affinity, and spend no reservation.
    let caught: unknown;
    try {
      resolveSenderSlot("pinned@target.example");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SendDeferredError);
    expect(isSendDeferred(caught)).toBe(true);
    expect(isCredentialsMissingDeferred(caught)).toBe(true);
    expect(ledger.getSenderAssignment("pinned@target.example")).toBe(slMissing.id);
    expect(ledger.liveSendReservations().byGroup.get(`id:${gmailGood.id}`) ?? 0).toBe(
      reservationsBefore,
    );

    // Once credentials recover, the pinned prospect resumes with its original identity.
    ledger.mailboxes.setState(`health:${slMissing.id}`, {
      identityId: slMissing.id,
      address: slMissing.address,
      lastSyncAt: new Date().toISOString(),
      status: "connected",
      error: null,
      backfillRemaining: false,
      messages: 0,
    });
    expect(isPinnedSenderCredentialsMissing("pinned@target.example")).toBe(false);
    const recovered = resolveSenderSlot("pinned@target.example");
    expect(recovered.identity.id).toBe(slMissing.id);
    expect(recovered.reservationId).toBeNull();
    expect(ledger.getSenderAssignment("pinned@target.example")).toBe(slMissing.id);
  });

  it("defers when an assignment race winner in the picker or legacy path is credentials_missing without spending a reservation", () => {
    const slMissing: EmailIdentity = {
      id: "smartlead:missing@mail.example",
      provider: "smartlead",
      address: "missing@mail.example",
      maxPerDay: 40,
      warmup: null,
      sendVia: "smtp",
    };
    const gmailGood: EmailIdentity = {
      id: "gmail:good@mail.example",
      provider: "gmail",
      address: "good@mail.example",
      maxPerDay: 10,
      warmup: null,
    };
    ledger.mailboxes.setState(`health:${slMissing.id}`, {
      identityId: slMissing.id,
      address: slMissing.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });
    mockCfg = { emailIdentities: [slMissing, gmailGood], emailProvider: "gmail" };

    const origAssign = ledger.assignSender.bind(ledger);
    const origLock = ledger.withSendCapacityLock.bind(ledger);

    // 1. Race between initial lookup and acquiring the capacity lock (another
    //    connection commits slMissing before our BEGIN IMMEDIATE starts).
    const lockSpy = vi.spyOn(ledger, "withSendCapacityLock").mockImplementationOnce((fn) => {
      origAssign("raced-lock@target.example", slMissing.id);
      return origLock(fn);
    });
    try {
      let caught: unknown;
      try {
        resolveSenderSlot("raced-lock@target.example");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SendDeferredError);
      expect(isCredentialsMissingDeferred(caught)).toBe(true);
      expect(ledger.getSenderAssignment("raced-lock@target.example")).toBe(slMissing.id);
      expect(ledger.liveSendReservations().byGroup.size).toBe(0);
    } finally {
      lockSpy.mockRestore();
    }

    // 2. Race winner returned directly by assignSender in the picker and legacy paths.
    const assignSpy = vi.spyOn(ledger, "assignSender").mockImplementation((email, _id) => {
      return origAssign(email, slMissing.id);
    });
    try {
      let pickerErr: unknown;
      try {
        resolveSenderSlot("raced-fresh@target.example");
      } catch (err) {
        pickerErr = err;
      }
      expect(pickerErr).toBeInstanceOf(SendDeferredError);
      expect(isCredentialsMissingDeferred(pickerErr)).toBe(true);
      expect(ledger.liveSendReservations().byGroup.size).toBe(0);

      // Legacy prior-send path losing an assignment race to a credentials_missing winner.
      const prospectId = ledger.upsertProspect({
        email: "raced-legacy@target.example",
        source: "show-hn",
      });
      ledger.recordSequenceEvent({
        prospectId,
        playName: "show-hn",
        stepIndex: 0,
        channel: "email",
        status: "sent",
      });
      let legacyErr: unknown;
      try {
        resolveSenderSlot("raced-legacy@target.example");
      } catch (err) {
        legacyErr = err;
      }
      expect(legacyErr).toBeInstanceOf(SendDeferredError);
      expect(isCredentialsMissingDeferred(legacyErr)).toBe(true);
      expect(ledger.getSenderAssignment("raced-legacy@target.example")).toBe(slMissing.id);
      expect(ledger.liveSendReservations().byGroup.size).toBe(0);
    } finally {
      assignSpy.mockRestore();
    }
  });

  it("releases its first_send_holds increment when resolveAssigned throws a non-deferred error", () => {
    const email = "removed-pin@target.example";
    const removedId = "smartlead:removed@acme.example";
    const remaining: EmailIdentity = {
      id: "gmail:remaining@acme.example",
      provider: "gmail",
      address: "remaining@acme.example",
      maxPerDay: 50,
      warmup: null,
    };
    mockCfg = { emailProvider: "oneshot", emailIdentities: [remaining] };
    ledger.assignSender(email, removedId, { firstSendHold: true });

    // Joining an unsettled pin whose identity was removed must not leak +1 hold.
    expect(() => resolveSenderSlot(email)).toThrow(/no longer configured/);
    expect(ledger.getSenderAssignment(email)).toBe(removedId);

    // Creator's subsequent rollback decrements the remaining single hold to 0 and removes the pin.
    expect(ledger.clearSenderAssignment(email, removedId)).toBe(true);
    expect(ledger.getSenderAssignment(email)).toBeNull();
  });

  it("preserves the SendDeferredError when tentative-pin cleanup throws in resolvePinned", () => {
    const email = "cleanup-fail-pin@target.example";
    const slMissing: EmailIdentity = {
      id: "smartlead:cleanup-fail@acme.example",
      provider: "smartlead",
      address: "cleanup-fail@acme.example",
      maxPerDay: 50,
      warmup: null,
      sendVia: "smtp",
    };
    mockCfg = { emailProvider: "oneshot", emailIdentities: [slMissing] };
    ledger.mailboxes.setState(`health:${slMissing.id}`, {
      identityId: slMissing.id,
      address: slMissing.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });
    ledger.assignSender(email, slMissing.id, { firstSendHold: true });

    const clearSpy = vi.spyOn(ledger, "clearSenderAssignment").mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY");
    });
    try {
      let caught: unknown;
      try {
        resolveSenderSlot(email);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SendDeferredError);
      expect(isCredentialsMissingDeferred(caught)).toBe(true);
    } finally {
      clearSpy.mockRestore();
    }
  });

  it("isEmailSendDeferred allows healthy pinned senders when pool capacity is exhausted while deferring unpinned and missing-credential rows", () => {
    const slMissing: EmailIdentity = {
      id: "smartlead:miss-check@acme.example",
      provider: "smartlead",
      address: "miss-check@acme.example",
      maxPerDay: 50,
      warmup: null,
      sendVia: "smtp",
    };
    const gmailCapped: EmailIdentity = {
      id: "gmail:capped@acme.example",
      provider: "gmail",
      address: "capped@acme.example",
      maxPerDay: 1,
      warmup: null,
    };
    mockCfg = {
      emailProvider: "oneshot",
      emailIdentities: [slMissing, gmailCapped],
    };
    ledger.mailboxes.setState(`health:${slMissing.id}`, {
      identityId: slMissing.id,
      address: slMissing.address,
      lastSyncAt: null,
      status: "credentials_missing",
      error: "Direct mailbox credentials are unavailable.",
      backfillRemaining: true,
      messages: 0,
    });
    ledger.recordReceipt({
      playName: "show-hn",
      callType: "email.send",
      senderIdentity: gmailCapped.id,
    });
    expect(hasAnySendCapacity()).toBe(false);

    ledger.assignSender("pinned-healthy@target.example", gmailCapped.id);
    ledger.assignSender("pinned-missing@target.example", slMissing.id);

    expect(isEmailSendDeferred("pinned-healthy@target.example")).toBe(false);
    expect(isEmailSendDeferred("pinned-missing@target.example")).toBe(true);
    expect(isEmailSendDeferred("fresh-unpinned@target.example")).toBe(true);
  });
});

describe("isTransientToolError", () => {
  it("flags platform/transport failures as transient (must not become a durable verdict)", () => {
    for (const m of [
      "Job failed: Tool execution failed. (ref: 35a99138)",
      "Tool request failed", // the SDK's generic wrapper when the tool's HTTP request fails
      "The operation timed out.",
      "enrichProfile deadline exceeded (120s)",
      "fetch failed",
      "could not fetch balance",
      "read ECONNRESET",
      "request failed with status 503",
      "429 Too Many Requests",
      "request failed with status 520", // an edge/CDN 5xx outside 500-509
      "network error: connection lost",
      // The wallet, not the person: a top-up fixes these, a negative cache would not.
      "payment rejected: invalid_payload — expected $0.05, signed $0.05 (contract call failed: unable to call contract: execution reverted)",
      "Credit balance does not cover this call",
      "payment rejected: insufficient_funds",
    ]) {
      expect(isTransientToolError(new Error(m))).toBe(true);
    }
  });

  it("does NOT flag genuine negatives (those ARE durable verdicts)", () => {
    for (const m of [
      "email not found",
      "address is undeliverable",
      "no profile data for this person",
      "domain_not_owned",
      // bare "network" must NOT over-match a genuine negative
      "no profile found on this professional network",
    ]) {
      expect(isTransientToolError(new Error(m))).toBe(false);
    }
    expect(isTransientToolError(null)).toBe(false);
    expect(isTransientToolError("")).toBe(false);
  });
});
