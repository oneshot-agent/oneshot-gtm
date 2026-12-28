import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueRow } from "@oneshot-gtm/core";

// The company read a finder's budget refused, bought by the drain before it
// drafts. Real ledger and leases; only the play and the paid read are fakes.

const run = vi.fn();
const read = vi.fn();
const release = vi.fn();
const ensureOfferSet = vi.fn();

vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  tryReserveDailySpend: () => ({ granted: true, status: {}, release }),
}));
vi.mock("@oneshot-gtm/plays", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays");
  return {
    ...actual,
    PLAYS: { ...actual.PLAYS, "stack-consolidation": { run: (o: unknown) => run(o) } },
    playMakesOffer: () => makesOffer,
    ensureOfferSet: (input: unknown) => ensureOfferSet(input),
  };
});
vi.mock("../src/_product-research.ts", async () => ({
  ...(await vi.importActual<typeof import("../src/_product-research.ts")>(
    "../src/_product-research.ts",
  )),
  researchQueueRowProduct: (row: QueueRow) => read(row),
}));

const { getLedger, loadConfig, saveConfig } = await import("@oneshot-gtm/core");
const { drainQueue } = await import("../src/drain.ts");
const { DRAIN_RESEARCH_WAIT_MS, researchRefusedRows } = await import("../src/queue-offer.ts");

const PLAY = "stack-consolidation";
const refused = {
  status: "unavailable",
  sources: [],
  researchedAt: new Date().toISOString(),
  warning: "product research skipped: cost cap reached",
};
const dossier = { status: "complete", summary: "Alpha sells pumps", sources: [] };
let makesOffer = false;
let n = 0;

function approve(
  extra: Record<string, unknown> = { productResearch: refused },
  channel: "email" | "linkedin" = "email",
  source = "test",
): number {
  const ledger = getLedger();
  n++;
  const id = ledger.enqueueTarget({
    playName: PLAY,
    payload: { name: `Sam ${n}`, email: `sam${n}@alpha.example`, company: "Alpha", ...extra },
    dedupeKey: `research-${n}`,
    source,
    channel,
  })!;
  ledger.setQueueStatus({ id, status: "approved", decidedBy: "human" });
  return id;
}
const stored = (id: number) => JSON.parse(getLedger().getQueueRow(id)!.payload_json);
const drain = (dryRun = false) => drainQueue({ playName: PLAY, dryRun, limit: 10 });

beforeEach(() => {
  makesOffer = false;
  for (const mock of [run, read, release, ensureOfferSet]) mock.mockReset();
  read.mockResolvedValue({ dossier, costUsd: 0.01, cached: false });
  run.mockResolvedValue({
    drafted: [{ subject: "hi", body: "body", flags: [], sent: false, receiptIds: [] }],
  });
  const ledger = getLedger();
  for (const row of ledger.listQueue({ status: "approved", limit: 10_000 }))
    ledger.setQueueStatus({ id: row.id, status: "rejected", decidedBy: "human" });
});

describe("drain research", () => {
  it("reads a refused row, drafts from the read and keeps it on the row", async () => {
    const id = approve();
    await drain();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0].targets[0].productResearch).toEqual(dossier);
    expect(stored(id).productResearch).toEqual(dossier);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("buys nothing for a dry run, a finder with research off, or a row with an offer", async () => {
    approve();
    await drain(true);
    getLedger().setQueueStatus({
      id: getLedger().latestQueueId(),
      status: "rejected",
      decidedBy: "human",
    });
    getLedger().upsertTrigger({
      name: "job-change",
      enabled: true,
      configJson: JSON.stringify({ productResearch: false }),
    });
    approve({}, "email", "find:job-change");
    makesOffer = true;
    const offered = { productResearch: refused, offer: { offer: "x", steps: "a" } };
    const row = getLedger().getQueueRow(approve(offered))!;
    expect(await researchRefusedRows([row])).toEqual({
      rows: [row],
      tried: new Set(),
      running: null,
    });
    makesOffer = false;
    getLedger().setQueueStatus({ id: row.id, status: "rejected", decidedBy: "human" });
    await drain();
    expect(read).not.toHaveBeenCalled();
  });

  it("reads a row its finder never got to", async () => {
    const id = approve({});
    await drain();
    expect(run.mock.calls[0]![0].targets[0].productResearch).toEqual(dossier);
    expect(stored(id).productResearch).toEqual(dossier);
  });

  describe("requireCompanyResearch", () => {
    const base = loadConfig();
    beforeEach(() => saveConfig({ ...base, requireCompanyResearch: true }));
    afterEach(() => saveConfig(base));
    const row = (id: number) => getLedger().getQueueRow(id)!;

    it("writes nothing about a company that could not be read, and hands it back", async () => {
      const failed = { ...refused, warning: "external research failed" };
      read.mockResolvedValue({ dossier: failed, costUsd: 0.01, cached: false });
      const id = approve({});
      const out = await drain();
      expect(run).not.toHaveBeenCalled();
      expect(out.held).toEqual({ "company-unread": 1 });
      expect(row(id).status).toBe("pending");
      expect(JSON.parse(row(id).last_draft_json!)).toMatchObject({
        flags: ["company-unread"],
        sent: false,
      });
    });

    it("leaves a row whose read broke for the next drain", async () => {
      read.mockRejectedValue(new Error("network"));
      const id = approve({});
      const out = await drain();
      expect(run).not.toHaveBeenCalled();
      expect(out.deferred).toBe(1);
      expect(row(id).status).toBe("approved");
    });

    it("leaves approved the rows whose read is slow or never got its turn", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const land: Array<() => void> = [];
      try {
        read.mockImplementation(
          () =>
            new Promise((resolve) =>
              land.push(() => resolve({ dossier, costUsd: 0.01, cached: false })),
            ),
        );
        const ids = Array.from({ length: 6 }, () => approve({}));
        const done = drain();
        await vi.waitFor(() => expect(land).toHaveLength(5));
        await vi.advanceTimersByTimeAsync(DRAIN_RESEARCH_WAIT_MS);
        const out = await done;
        expect(run).not.toHaveBeenCalled();
        expect(out.deferred).toBe(6);
        expect(ids.map((id) => row(id).status)).toEqual(ids.map(() => "approved"));
      } finally {
        for (const finish of land) finish();
        await vi.waitFor(() => expect(release).toHaveBeenCalled());
        vi.useRealTimers();
      }
    });

    it("hands back a row with an offer and one with a title conflict, never waiting on a read", async () => {
      makesOffer = true;
      const offered = approve({ offer: { offer: "x", steps: "a" } });
      const title = approve({ title: "Controller at Cedar Craft" });
      const out = await drain();
      expect(read).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(out.held).toEqual({ "company-unread": 1, "title-company-conflict": 1 });
      expect([row(offered).status, row(title).status]).toEqual(["pending", "pending"]);
    });

    it("drafts a read company, and a row with none to read", async () => {
      approve({});
      approve({ company: undefined, email: "sam@gmail.com" });
      await drain();
      expect(run).toHaveBeenCalledTimes(2);
    });

    it("a dry run neither reads nor drafts an unread company", async () => {
      const id = approve({});
      await drain(true);
      expect(read).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(row(id).status).toBe("approved");
    });
  });

  it("stores a failed read, so the next drain does not buy it again at once", async () => {
    const failed = { ...refused, warning: "external research failed" };
    read.mockResolvedValue({ dossier: failed, costUsd: 0.01, cached: false });
    const id = approve();
    await drain();
    expect(stored(id).productResearch.warning).toBe("external research failed");
    const again = await researchRefusedRows([getLedger().getQueueRow(id)!]);
    expect(again.running).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("waits once for the batch, drafts without a slow read, and keeps its spend reserved", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const land: Array<() => void> = [];
      read.mockImplementation(
        () =>
          new Promise((resolve) =>
            land.push(() => resolve({ dossier, costUsd: 0.01, cached: false })),
          ),
      );
      const ids = [approve(), approve()];
      const done = drain();
      await vi.waitFor(() => expect(land).toHaveLength(2));
      await vi.advanceTimersByTimeAsync(DRAIN_RESEARCH_WAIT_MS);
      await done;
      expect(run).toHaveBeenCalledTimes(2);
      land[0]!();
      await vi.advanceTimersByTimeAsync(10);
      expect(release).not.toHaveBeenCalled();
      land[1]!();
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
      // The drain's lease no longer covers a late write.
      expect(stored(ids[0]!).productResearch).toEqual(refused);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the offer writer no way to buy research in a dry run", async () => {
    makesOffer = true;
    approve();
    await drain(true);
    expect(ensureOfferSet).toHaveBeenCalledTimes(1);
    expect(ensureOfferSet.mock.calls[0]![0]).not.toHaveProperty("research");
  });

  it("does not let the offer writer buy a read that is still running", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let land!: (value: unknown) => void;
      read.mockReturnValue(new Promise((resolve) => (land = resolve)));
      makesOffer = true;
      approve();
      const done = drain();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(DRAIN_RESEARCH_WAIT_MS);
      await done;
      expect(ensureOfferSet).toHaveBeenCalledTimes(1);
      expect(ensureOfferSet.mock.calls[0]![0]).not.toHaveProperty("research");
      // Nor does a later drain start it again.
      const row = getLedger().getQueueRow(getLedger().latestQueueId())!;
      expect(await researchRefusedRows([row])).toEqual({
        rows: [row],
        tried: new Set(),
        running: null,
      });
      expect(read).toHaveBeenCalledTimes(1);
      land({ dossier, costUsd: 0.01, cached: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["email", "linkedin"] as const)("buys nothing for a held %s row", async (channel) => {
    // Its title names another employer than its company.
    const title = "Controller at Cedar Craft";
    makesOffer = true;
    approve({ productResearch: refused, title }, channel);
    await drain();
    expect(ensureOfferSet).toHaveBeenCalledTimes(1);
    expect(ensureOfferSet.mock.calls[0]![0]).not.toHaveProperty("research");
    expect(read).not.toHaveBeenCalled();
  });

  it("buys nothing for a row rejected after its batch was claimed", async () => {
    const id = approve();
    const row = getLedger().getQueueRow(id)!;
    getLedger().setQueueStatus({ id, status: "rejected", decidedBy: "human" });
    await researchRefusedRows([row]);
    expect(read).not.toHaveBeenCalled();
  });

  it("skips a row whose recheck fails, and still finishes the others' reads", async () => {
    const [bad, good] = [approve(), approve()];
    const ledger = getLedger();
    const rows = [ledger.getQueueRow(bad)!, ledger.getQueueRow(good)!];
    const get = ledger.getQueueRow.bind(ledger);
    const spy = vi.spyOn(ledger, "getQueueRow").mockImplementation((id) => {
      if (id === bad) throw new Error("database is locked");
      return get(id);
    });
    try {
      const out = await researchRefusedRows(rows);
      expect(out).toMatchObject({ tried: new Set([good]), running: null });
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(stored(good)).not.toMatchObject({ productResearch: refused });
  });

  it("does not let the draft buy a read again whose write was refused", async () => {
    makesOffer = true;
    const id = approve();
    read.mockImplementation(async () => {
      const now = getLedger().getQueueRow(id)!;
      getLedger().patchLiveQueuePayload({
        id,
        patch: { company: "Beta" },
        expectPayloadJson: now.payload_json,
        leaseHeldAt: now.drain_claimed_at!,
      });
      return { dossier, costUsd: 0.01, cached: false };
    });
    const [row] = getLedger().dequeueApproved({ playName: PLAY, limit: 1 });
    const out = await researchRefusedRows([row!]);
    expect(out).toEqual({ rows: [row], tried: new Set([id]), running: null });
    expect(stored(id)).toMatchObject({ company: "Beta", productResearch: refused });
  });

  it("a lease alone never writes a leased row: the payload it read must still stand", () => {
    const ledger = getLedger();
    const id = approve();
    const [row] = ledger.dequeueApproved({ playName: PLAY, limit: 1 });
    expect(row!.id).toBe(id);
    const leaseHeldAt = ledger.getQueueRow(id)!.drain_claimed_at!;
    const patch = { company: "Beta" };
    expect(ledger.patchLiveQueuePayload({ id, patch, leaseHeldAt })).toBe(false);
    const expectPayloadJson = row!.payload_json;
    expect(ledger.patchLiveQueuePayload({ id, patch, expectPayloadJson, leaseHeldAt })).toBe(true);
    // The approval the drain sends under still covers its own write.
    const written = ledger.getQueueRow(id)!;
    expect(written.revision).not.toBe(row!.revision);
    expect(written).toMatchObject({ status: "approved", approved_revision: written.revision });
  });

  it("never overwrites a payload changed during the read", async () => {
    const id = approve();
    const before = getLedger().getQueueRow(id)!;
    read.mockImplementation(async () => {
      getLedger().patchLiveQueuePayload({ id, patch: { company: "Beta" } });
      return { dossier, costUsd: 0.01, cached: false };
    });
    const out = await researchRefusedRows([before]);
    expect(out.rows).toEqual([before]);
    expect(stored(id)).toMatchObject({ company: "Beta", productResearch: refused });
  });
});
