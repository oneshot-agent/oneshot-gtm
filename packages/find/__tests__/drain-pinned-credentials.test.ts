import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailIdentity, QueueRow } from "@oneshot-gtm/core";

// Real isolated workspace config (vitest.setup.ts), real SQLite ledger, real
// send-routing, and real drainQueue: only the play runner and offer lookup are
// fakes so we prove zero claims, zero LLM drafting, preserved reviewed drafts,
// healthy later-row progress, non-mutating preflight, all-capped preservation,
// and recovery with original thread affinity.

const runMock = vi.fn();

vi.mock("@oneshot-gtm/plays", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays");
  return {
    ...actual,
    PLAYS: { ...actual.PLAYS, "stack-consolidation": { run: (o: unknown) => runMock(o) } },
  };
});

vi.mock("../src/queue-offer.ts", () => ({
  resolveQueueTargetWithOffer: async (row: QueueRow) => JSON.parse(row.payload_json),
}));

const core = await import("@oneshot-gtm/core");
const { drainQueue } = await import("../src/drain.ts");

const PLAY = "stack-consolidation";
const NEXT_LEASE_MS = 16 * 60 * 1000;
let seq = 0;

const SL_MISSING: EmailIdentity = {
  id: "smartlead:missing@mail.example",
  provider: "smartlead",
  address: "missing@mail.example",
  maxPerDay: 40,
  warmup: null,
  sendVia: "smtp",
};

const GMAIL_GOOD: EmailIdentity = {
  id: "gmail:good@mail.example",
  provider: "gmail",
  address: "good@mail.example",
  maxPerDay: 10,
  warmup: null,
};

function setHealth(identity: EmailIdentity, status: "credentials_missing" | "connected"): void {
  core.getLedger().mailboxes.setState(`health:${identity.id}`, {
    identityId: identity.id,
    address: identity.address ?? "",
    lastSyncAt: status === "connected" ? new Date().toISOString() : null,
    status,
    error: status === "credentials_missing" ? "Direct mailbox credentials are unavailable." : null,
    backfillRemaining: status !== "connected",
    messages: 0,
  });
}

function enqueueApproved(
  email: string,
  opts: { reviewedDraft?: { subject: string; body: string } } = {},
): number {
  const ledger = core.getLedger();
  seq++;
  const id = ledger.enqueueTarget({
    playName: PLAY,
    payload: { name: "Sam", email, company: "Acme" },
    dedupeKey: `${email}-${seq}`,
    source: "test",
  })!;
  if (opts.reviewedDraft) {
    ledger.setQueueDraft({
      id,
      draft: {
        subject: opts.reviewedDraft.subject,
        body: opts.reviewedDraft.body,
        flags: [],
        sent: false,
        receiptIds: [],
        dryRun: false,
      },
    });
  }
  ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
  return id;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  runMock.mockReset();
  const ledger = core.getLedger();
  for (const row of ledger.listQueue({ status: "approved", limit: 10_000 })) {
    ledger.setQueueStatus({ id: row.id, status: "rejected", decidedBy: "human" });
  }
  core.saveConfig({
    ...core.loadConfig(),
    dailySpendCeilingUsd: null,
    emailProvider: "oneshot",
    emailIdentities: [SL_MISSING, GMAIL_GOOD],
  });
  setHealth(SL_MISSING, "credentials_missing");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("drainQueue with pinned credentials_missing identity in a mixed pool", () => {
  it("defers blocked pinned rows before claim/drafting without stomping reviewed drafts, continues healthy rows, and resumes with original identity on recovery", async () => {
    const ledger = core.getLedger();
    const pinnedEmail = "pinned@target.example";
    const healthyEmail = "healthy@target.example";
    ledger.assignSender(pinnedEmail, SL_MISSING.id);

    const pinnedId = enqueueApproved(pinnedEmail, {
      reviewedDraft: { subject: "Founder reviewed subject", body: "Founder reviewed body" },
    });
    const healthyId = enqueueApproved(healthyEmail);
    const originalDraftJson = ledger.getQueueRow(pinnedId)!.last_draft_json;

    expect(core.hasAnySendCapacity()).toBe(true);

    const claimSpy = vi.spyOn(ledger, "claimQueueSendingMarker");
    const sentIdentities = new Map<number, string>();
    let healthyAssignedBeforeRun: string | null | undefined;
    let reservationsBeforeRun: number | undefined;

    runMock.mockImplementation(
      async (o: { queueId: number; targets: Array<{ email: string }> }) => {
        const targetEmail = o.targets[0]!.email;
        if (o.queueId === healthyId) {
          // Preflight must not pre-select, pre-pin, or pre-reserve a fresh row.
          healthyAssignedBeforeRun = ledger.getSenderAssignment(targetEmail);
          reservationsBeforeRun = ledger.liveSendReservations().byGroup.size;
        }
        const slot = core.resolveSenderSlot(targetEmail);
        sentIdentities.set(o.queueId, slot.identity.id);
        core.releaseSendReservation(slot.reservationId);
        return {
          drafted: [{ subject: "s", body: "b", flags: [], sent: true, receiptIds: [o.queueId] }],
        };
      },
    );

    try {
      const firstPass = await drainQueue({ playName: PLAY, dryRun: false });

      expect(firstPass).toEqual({ drained: 2, sent: 1, deferred: 1, errors: [] });
      // Blocked pinned row was never claimed, never drafted, and kept its reviewed draft intact.
      expect(claimSpy.mock.calls.map(([c]) => c.id)).toEqual([healthyId]);
      expect(runMock).toHaveBeenCalledTimes(1);
      expect((runMock.mock.calls[0]![0] as { queueId: number }).queueId).toBe(healthyId);

      const pinnedRow = ledger.getQueueRow(pinnedId)!;
      expect(pinnedRow.status).toBe("approved");
      expect(pinnedRow.send_started_at).toBeNull();
      expect(pinnedRow.last_draft_json).toBe(originalDraftJson);
      expect(ledger.getSenderAssignment(pinnedEmail)).toBe(SL_MISSING.id);
      expect(ledger.liveSendReservations().byGroup.size).toBe(0);

      // Healthy later row was not pre-pinned/reserved during preflight and shipped via Gmail.
      expect(healthyAssignedBeforeRun).toBeNull();
      expect(reservationsBeforeRun).toBe(0);
      expect(sentIdentities.get(healthyId)).toBe(GMAIL_GOOD.id);
      expect(ledger.getQueueRow(healthyId)!.status).toBe("sent");

      // Credentials recover: after the drain lease lapses, the pinned row resumes on its original identity.
      setHealth(SL_MISSING, "connected");
      vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));

      const recoveryPass = await drainQueue({ playName: PLAY, dryRun: false });

      expect(recoveryPass).toEqual({ drained: 1, sent: 1, deferred: 0, errors: [] });
      expect(sentIdentities.get(pinnedId)).toBe(SL_MISSING.id);
      expect(ledger.getSenderAssignment(pinnedEmail)).toBe(SL_MISSING.id);
      expect(ledger.getQueueRow(pinnedId)!.status).toBe("sent");
    } finally {
      claimSpy.mockRestore();
    }
  });

  it("allows a healthy pinned sender through when pool fresh capacity is exhausted while deferring unpinned rows", async () => {
    const ledger = core.getLedger();
    core.saveConfig({
      ...core.loadConfig(),
      emailProvider: "oneshot",
      emailIdentities: [SL_MISSING, { ...GMAIL_GOOD, maxPerDay: 1 }],
    });
    ledger.recordReceipt({
      playName: PLAY,
      callType: "email.send",
      senderIdentity: GMAIL_GOOD.id,
    });
    ledger.assignSender("pinned-good@target.example", GMAIL_GOOD.id);
    const pinnedGoodId = enqueueApproved("pinned-good@target.example");
    const freshCappedId = enqueueApproved("fresh-capped@target.example");

    const claimSpy = vi.spyOn(ledger, "claimQueueSendingMarker");
    runMock.mockImplementation(
      async (o: { queueId: number; targets: Array<{ email: string }> }) => {
        const slot = core.resolveSenderSlot(o.targets[0]!.email);
        core.releaseSendReservation(slot.reservationId);
        return {
          drafted: [{ subject: "s", body: "b", flags: [], sent: true, receiptIds: [o.queueId] }],
        };
      },
    );
    try {
      const out = await drainQueue({ playName: PLAY, dryRun: false });

      expect(out).toEqual({ drained: 2, sent: 1, deferred: 1, errors: [] });
      expect(claimSpy.mock.calls.map(([c]) => c.id)).toEqual([pinnedGoodId]);
      expect(runMock).toHaveBeenCalledTimes(1);
      expect(ledger.getQueueRow(pinnedGoodId)!.status).toBe("sent");
      expect(ledger.getQueueRow(freshCappedId)!.status).toBe("approved");
    } finally {
      claimSpy.mockRestore();
    }
  });

  it("refills the runnable drain slice past a blocked prefix so newer eligible rows are not starved", async () => {
    const ledger = core.getLedger();
    ledger.assignSender("blocked-1@target.example", SL_MISSING.id);
    ledger.assignSender("blocked-2@target.example", SL_MISSING.id);

    const b1 = enqueueApproved("blocked-1@target.example", {
      reviewedDraft: { subject: "Keep 1", body: "Body 1" },
    });
    const b2 = enqueueApproved("blocked-2@target.example", {
      reviewedDraft: { subject: "Keep 2", body: "Body 2" },
    });
    const ok1 = enqueueApproved("eligible-1@target.example");
    const ok2 = enqueueApproved("eligible-2@target.example");

    runMock.mockImplementation(async (o: { queueId: number }) => ({
      drafted: [{ subject: "s", body: "b", flags: [], sent: true, receiptIds: [o.queueId] }],
    }));

    const out = await drainQueue({ playName: PLAY, dryRun: false, limit: 2 });

    // Both slots went to eligible rows: the blocked prefix is not part of this batch.
    expect(out).toEqual({ drained: 2, sent: 2, deferred: 0, errors: [] });
    expect(runMock).toHaveBeenCalledTimes(2);
    expect(ledger.getQueueRow(b1)!.status).toBe("approved");
    expect(ledger.getQueueRow(b2)!.status).toBe("approved");
    expect(ledger.getQueueRow(ok1)!.status).toBe("sent");
    expect(ledger.getQueueRow(ok2)!.status).toBe("sent");
  });

  it("filters credential-blocked email rows before daily spend reservation so healthy rows are not truncated, while leaving dry-run unchanged", async () => {
    const ledger = core.getLedger();
    // Ceiling fits strictly one row reservation, not two.
    core.saveConfig({
      ...core.loadConfig(),
      dailySpendCeilingUsd: core.DEFAULT_DRAIN_ROW_RESERVATION_USD + 0.5,
      emailProvider: "oneshot",
      emailIdentities: [SL_MISSING, GMAIL_GOOD],
    });
    const pinnedEmail = "tight-pinned@target.example";
    const healthyEmail = "tight-healthy@target.example";
    ledger.assignSender(pinnedEmail, SL_MISSING.id);

    const pinnedId = enqueueApproved(pinnedEmail, {
      reviewedDraft: { subject: "Keep reviewed subject", body: "Keep reviewed body" },
    });
    const healthyId = enqueueApproved(healthyEmail);
    const originalDraftJson = ledger.getQueueRow(pinnedId)!.last_draft_json;

    const claimSpy = vi.spyOn(ledger, "claimQueueSendingMarker");
    runMock.mockImplementation(async (o: { queueId: number }) => ({
      drafted: [{ subject: "s", body: "b", flags: [], sent: true, receiptIds: [o.queueId] }],
    }));

    try {
      const out = await drainQueue({ playName: PLAY, dryRun: false });

      expect(out).toEqual({ drained: 2, sent: 1, deferred: 1, errors: [] });
      expect(out.haltedReason).toBeUndefined();
      expect(claimSpy.mock.calls.map(([c]) => c.id)).toEqual([healthyId]);
      expect(runMock).toHaveBeenCalledTimes(1);
      expect((runMock.mock.calls[0]![0] as { queueId: number }).queueId).toBe(healthyId);

      const pinnedRow = ledger.getQueueRow(pinnedId)!;
      expect(pinnedRow.status).toBe("approved");
      expect(pinnedRow.send_started_at).toBeNull();
      expect(pinnedRow.last_draft_json).toBe(originalDraftJson);
      expect(ledger.getQueueRow(healthyId)!.status).toBe("sent");

      // Dry-run behavior stays unchanged: blocked rows are still dry-run drafted without filtering.
      vi.setSystemTime(new Date(Date.now() + NEXT_LEASE_MS));
      runMock.mockReset();
      runMock.mockResolvedValue({
        drafted: [{ subject: "dry", body: "b", flags: [], sent: false, receiptIds: [] }],
      });
      const dryOut = await drainQueue({ playName: PLAY, dryRun: true });
      expect(dryOut).toEqual({ drained: 1, sent: 1, deferred: 0, errors: [] });
      expect(runMock).toHaveBeenCalledTimes(1);
      expect((runMock.mock.calls[0]![0] as { queueId: number }).queueId).toBe(pinnedId);
    } finally {
      claimSpy.mockRestore();
    }
  });

  it("never leases blocked email rows across pages so channel switch, payload patch, DNC reject, and immediate recovery still work", async () => {
    const ledger = core.getLedger();
    // 55 blocked rows (crosses the 50-row cursor page boundary) followed by 1 eligible row.
    const blockedIds: number[] = [];
    for (let i = 0; i < 55; i++) {
      const email = `blocked-page-${i}@target.example`;
      ledger.assignSender(email, SL_MISSING.id);
      blockedIds.push(enqueueApproved(email));
    }
    const eligibleId = enqueueApproved("eligible-after-page@target.example");

    runMock.mockImplementation(async (o: { queueId: number }) => ({
      drafted: [{ subject: "s", body: "b", flags: [], sent: true, receiptIds: [o.queueId] }],
    }));

    const out = await drainQueue({ playName: PLAY, dryRun: false, limit: 2 });

    // The report stays within `limit`: one sent, one blocked row in the unfilled slot.
    expect(out).toEqual({ drained: 2, sent: 1, deferred: 1, errors: [] });
    expect(ledger.getQueueRow(eligibleId)!.status).toBe("sent");
    for (const id of blockedIds) {
      const r = ledger.getQueueRow(id)!;
      expect(r.status).toBe("approved");
      expect(r.drain_claimed_at).toBeNull();
    }

    // Immediately after drain (no lease wait), blocked rows accept channel switch,
    // payload patch, and do-not-contact rejection.
    expect(ledger.setQueueChannel(blockedIds[0]!, "linkedin")).toBe("changed");
    expect(
      ledger.patchLiveQueuePayload({ id: blockedIds[1]!, patch: { offer: "updated-offer" } }),
    ).toBe(true);
    expect(ledger.rejectUnsentForDoNotContact(blockedIds[2]!, "dnc")).toBe(true);

    // Exhausted pool capacity also leaves all blocked rows unleased (not just `limit`).
    core.saveConfig({
      ...core.loadConfig(),
      emailProvider: "oneshot",
      emailIdentities: [{ ...GMAIL_GOOD, maxPerDay: 1 }],
    });
    ledger.recordReceipt({
      playName: PLAY,
      callType: "email.send",
      senderIdentity: GMAIL_GOOD.id,
    });
    const cappedIds = [
      enqueueApproved("capped-1@target.example"),
      enqueueApproved("capped-2@target.example"),
      enqueueApproved("capped-3@target.example"),
    ];
    const cappedOut = await drainQueue({ playName: PLAY, dryRun: false, limit: 1 });
    expect(cappedOut.sent).toBe(0);
    for (const id of cappedIds) {
      expect(ledger.getQueueRow(id)!.drain_claimed_at).toBeNull();
    }
    expect(ledger.setQueueChannel(cappedIds[0]!, "linkedin")).toBe("changed");
    expect(ledger.patchLiveQueuePayload({ id: cappedIds[1]!, patch: { offer: "v2" } })).toBe(true);
    expect(ledger.rejectUnsentForDoNotContact(cappedIds[2]!, "dnc")).toBe(true);

    // When credentials recover, remaining blocked rows drain immediately without waiting 15m.
    core.saveConfig({
      ...core.loadConfig(),
      emailProvider: "oneshot",
      emailIdentities: [SL_MISSING, GMAIL_GOOD],
    });
    setHealth(SL_MISSING, "connected");
    const recovered = await drainQueue({ playName: PLAY, dryRun: false, limit: 1 });
    expect(recovered).toEqual({ drained: 1, sent: 1, deferred: 0, errors: [] });
  });

  it("gives back the lease of a row that becomes blocked mid-batch so channel switch, payload patch and DNC work at once", async () => {
    const ledger = core.getLedger();
    setHealth(SL_MISSING, "connected");
    const firstId = enqueueApproved("first-midbatch@target.example");
    const lateIds = [0, 1, 2].map((i) => {
      const email = `late-blocked-${i}@target.example`;
      ledger.assignSender(email, SL_MISSING.id);
      return enqueueApproved(email, {
        reviewedDraft: { subject: "Founder reviewed subject", body: "Founder reviewed body" },
      });
    });

    // The first row's dispatch is when the pinned mailbox loses its credentials.
    runMock.mockImplementation(async (o: { queueId: number }) => {
      setHealth(SL_MISSING, "credentials_missing");
      return {
        drafted: [{ subject: "s", body: "b", flags: [], sent: true, receiptIds: [o.queueId] }],
      };
    });

    const out = await drainQueue({ playName: PLAY, dryRun: false, limit: 4 });

    expect(out).toEqual({ drained: 4, sent: 1, deferred: 3, errors: [] });
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(ledger.getQueueRow(firstId)!.status).toBe("sent");
    for (const id of lateIds) {
      const r = ledger.getQueueRow(id)!;
      expect(r.status).toBe("approved");
      expect(r.drain_claimed_at).toBeNull();
      expect(JSON.parse(r.last_draft_json!).subject).toBe("Founder reviewed subject");
    }
    expect(ledger.setQueueChannel(lateIds[0]!, "linkedin")).toBe("changed");
    expect(
      ledger.patchLiveQueuePayload({ id: lateIds[1]!, patch: { offer: "updated-offer" } }),
    ).toBe(true);
    expect(ledger.rejectUnsentForDoNotContact(lateIds[2]!, "dnc")).toBe(true);
  });

  it("leaves a newer drain's lease alone when the row it took over becomes blocked for the older drain", async () => {
    const ledger = core.getLedger();
    setHealth(SL_MISSING, "connected");
    enqueueApproved("first-takeover@target.example");
    const lateEmail = "late-takeover@target.example";
    ledger.assignSender(lateEmail, SL_MISSING.id);
    const lateId = enqueueApproved(lateEmail);

    let newerLease: string | null = null;
    runMock.mockImplementation(async (o: { queueId: number }) => {
      // This drain's lease lapses while the first row is out; another drain leases the late row.
      vi.setSystemTime(Date.now() + NEXT_LEASE_MS);
      const taken = ledger.dequeueApproved({ playName: PLAY, limit: 10 });
      newerLease = taken.find((r) => r.id === lateId)?.drain_claimed_at ?? null;
      setHealth(SL_MISSING, "credentials_missing");
      return {
        drafted: [{ subject: "s", body: "b", flags: [], sent: true, receiptIds: [o.queueId] }],
      };
    });

    const out = await drainQueue({ playName: PLAY, dryRun: false, limit: 2 });

    expect(out.deferred).toBe(1);
    expect(newerLease).not.toBeNull();
    expect(ledger.getQueueRow(lateId)!.drain_claimed_at).toBe(newerLease);
    expect(ledger.setQueueChannel(lateId, "linkedin")).not.toBe("changed");

    // Compare-clear at the ledger: a stale lease value releases nothing, the live one does.
    expect(ledger.releaseDrainLease(lateId, new Date(0).toISOString())).toBe(false);
    expect(ledger.getQueueRow(lateId)!.drain_claimed_at).toBe(newerLease);
    expect(ledger.releaseDrainLease(lateId, newerLease!)).toBe(true);
    expect(ledger.getQueueRow(lateId)!.drain_claimed_at).toBeNull();
    expect(ledger.setQueueChannel(lateId, "linkedin")).toBe("changed");
  });

  it("evaluates dequeueApproved accept outside SQLite BEGIN IMMEDIATE so concurrent writers proceed and lost races refill", () => {
    const ledger = core.getLedger();
    const blockedId = enqueueApproved("blocked-lock@target.example");
    const racedId = enqueueApproved("raced-lock@target.example");
    const winnerId = enqueueApproved("winner-lock@target.example");

    const writer = new Database(ledger.ledgerFile());
    writer.exec("PRAGMA busy_timeout = 0;");
    try {
      let concurrentWriteSucceeded = false;
      const claimed = ledger.dequeueApproved({
        playName: PLAY,
        limit: 1,
        accept: (row) => {
          if (row.id === blockedId) {
            // Another writer rejecting a row during the scan must not hit SQLITE_BUSY.
            writer.prepare("UPDATE target_queue SET status = 'rejected' WHERE id = ?").run(racedId);
            concurrentWriteSucceeded = true;
            return false;
          }
          return true;
        },
      });
      expect(concurrentWriteSucceeded).toBe(true);
      expect(claimed.map((r) => r.id)).toEqual([winnerId]);
      expect(ledger.getQueueRow(blockedId)!.drain_claimed_at).toBeNull();
      expect(ledger.getQueueRow(racedId)!.status).toBe("rejected");
      expect(ledger.getQueueRow(racedId)!.drain_claimed_at).toBeNull();
      expect(ledger.getQueueRow(winnerId)!.drain_claimed_at).not.toBeNull();
    } finally {
      writer.close();
    }
  });

  it("stamps dequeueApproved drain leases inside the claim transaction after slow accept scans", () => {
    const ledger = core.getLedger();
    const slowId = enqueueApproved("slow-scan@target.example");
    const targetId = enqueueApproved("fresh-lease@target.example");

    let nowMs = Date.parse("2026-10-01T12:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const claimed = ledger.dequeueApproved({
        playName: PLAY,
        limit: 1,
        accept: (row) => {
          if (row.id === slowId) {
            // Advance past the 15-minute lease while scanning.
            nowMs += 20 * 60_000;
            return false;
          }
          return true;
        },
      });
      expect(claimed.map((r) => r.id)).toEqual([targetId]);
      expect(claimed[0]!.drain_claimed_at).toBe(new Date(nowMs).toISOString());
      expect(ledger.getQueueRow(targetId)!.drain_claimed_at).toBe(new Date(nowMs).toISOString());
      // A concurrent drain immediately after cannot reclaim the fresh lease.
      expect(
        ledger.dequeueApproved({ playName: PLAY, limit: 1, accept: (r) => r.id === targetId }),
      ).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("releases earlier slices' committed leases when a later dequeueApproved slice throws", () => {
    const ledger = core.getLedger();
    const firstId = enqueueApproved("slice-1@target.example");
    const racedId = enqueueApproved("slice-1-raced@target.example");
    const boomId = enqueueApproved("slice-2-boom@target.example");

    const writer = new Database(ledger.ledgerFile());
    writer.exec("PRAGMA busy_timeout = 0;");
    try {
      expect(() =>
        ledger.dequeueApproved({
          playName: PLAY,
          limit: 2,
          accept: (row) => {
            if (row.id === racedId) {
              // Force slice 1 to claim only firstId so the loop runs a second slice.
              writer
                .prepare("UPDATE target_queue SET status = 'rejected' WHERE id = ?")
                .run(racedId);
              return true;
            }
            if (row.id === boomId) {
              expect(ledger.getQueueRow(firstId)!.drain_claimed_at).not.toBeNull();
              throw new Error("slice 2 accept failed");
            }
            return true;
          },
        }),
      ).toThrow("slice 2 accept failed");

      expect(ledger.getQueueRow(firstId)!.drain_claimed_at).toBeNull();
      expect(ledger.setQueueChannel(firstId, "linkedin")).toBe("changed");
    } finally {
      writer.close();
    }
  });

  it("releases the drain lease when dispatch defers on credentials_missing after passing the pre-dispatch recheck", async () => {
    const ledger = core.getLedger();
    setHealth(SL_MISSING, "connected");
    const email = "mid-dispatch-missing@target.example";
    ledger.assignSender(email, SL_MISSING.id);
    const rowId = enqueueApproved(email, {
      reviewedDraft: { subject: "Reviewed subject", body: "Reviewed body" },
    });

    runMock.mockRejectedValueOnce(
      new core.SendDeferredError(
        `sender identity '${SL_MISSING.id}' is missing direct mailbox credentials`,
        { reason: "credentials_missing", identityId: SL_MISSING.id },
      ),
    );

    const out = await drainQueue({ playName: PLAY, dryRun: false, limit: 2 });

    expect(out).toEqual({ drained: 1, sent: 0, deferred: 1, errors: [] });
    const row = ledger.getQueueRow(rowId)!;
    expect(row.status).toBe("approved");
    expect(row.drain_claimed_at).toBeNull();
    expect(JSON.parse(row.last_draft_json!).subject).toBe("Reviewed subject");
    expect(ledger.setQueueChannel(rowId, "linkedin")).toBe("changed");
  });

  it("releases the drain lease immediately when waitingOutTouchElsewhere skips a leased API row", async () => {
    const ledger = core.getLedger();
    const heldEmail = "held-elsewhere@target.example";
    const healthyEmail = "healthy-after-hold@target.example";

    const heldId = enqueueApproved(heldEmail);
    ledger.setQueueDraft({
      id: heldId,
      draft: {
        subject: "Held subject",
        body: "Held body",
        flags: [core.CONTACTED_ELSEWHERE_FLAG],
        sent: false,
        receiptIds: [],
        dryRun: false,
      },
    });
    core.getSharedDb().recordTouch({
      email: heldEmail,
      workspace: `${core.currentWorkspaceName()}-other`,
      playName: PLAY,
    });

    const healthyId = enqueueApproved(healthyEmail);
    runMock.mockImplementationOnce(async ({ targets }: { targets: Array<{ email: string }> }) => ({
      drafted: targets.map((t) => ({
        subject: `Hi ${t.email}`,
        body: "Healthy body",
        flags: [],
        sent: true,
        receiptIds: [],
      })),
    }));

    const releaseSpy = vi.spyOn(ledger, "releaseDrainLease");
    try {
      // limit: 1 forces pagination past the leased held row onto the healthy row.
      const out = await drainQueue({ playName: PLAY, dryRun: false, limit: 1 });

      expect(out).toEqual({ drained: 1, sent: 1, deferred: 0, errors: [] });
      expect(runMock).toHaveBeenCalledTimes(1);
      expect(runMock.mock.calls[0]![0].targets.map((t: { email: string }) => t.email)).toEqual([
        healthyEmail,
      ]);
      expect(ledger.getQueueRow(healthyId)!.status).toBe("sent");

      const heldRow = ledger.getQueueRow(heldId)!;
      expect(heldRow.status).toBe("approved");
      expect(heldRow.drain_claimed_at).toBeNull();
      expect(JSON.parse(heldRow.last_draft_json!).subject).toBe("Held subject");
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(releaseSpy.mock.calls[0]![0]).toBe(heldId);

      // Re-running with only the held row still does not redraft or retain a lease.
      const second = await drainQueue({ playName: PLAY, dryRun: false, limit: 1 });
      expect(second).toEqual({ drained: 0, sent: 0, deferred: 0, errors: [] });
      expect(runMock).toHaveBeenCalledTimes(1);
      expect(ledger.getQueueRow(heldId)!.drain_claimed_at).toBeNull();
      expect(ledger.setQueueChannel(heldId, "linkedin")).toBe("changed");
    } finally {
      releaseSpy.mockRestore();
    }
  });
});
