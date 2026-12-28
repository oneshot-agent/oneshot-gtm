import { beforeEach, describe, expect, it, vi } from "vitest";

// A queue row's offer is written once, stored on the live row, and re-read
// so callers compare against the stored payload text.

const ledger = {
  ensureNamedOfferVersion: vi.fn(() => 1),
  patchLiveQueuePayload: vi.fn((_input: { id: number; patch: Record<string, unknown> }) => true),
  getQueueRow: vi.fn((id: number) => ({ id, payload_json: '{"stored":true}' })),
  listPendingQueueAfterId: vi.fn((_id: number): unknown[] => []),
};
const ensureOfferSet = vi.fn();
const researchQueueRowProduct = vi.fn();

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return { ...actual, getLedger: () => ledger, logEvent: () => {} };
});
vi.mock("@oneshot-gtm/plays", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays");
  return {
    playMakesOffer: (play: string) => play !== "pmf-survey",
    ensureOfferSet: (...args: unknown[]) => ensureOfferSet(...args),
    activeOfferPatch: actual.activeOfferPatch,
    isOfferSkipped: actual.isOfferSkipped,
    offerSkipPatch: actual.offerSkipPatch,
  };
});

/** Model replies for the one test that runs the real offer writer; none is ever fetched. */
const llmReplies: string[] = [];
let llmCalls = 0;
vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    complete: async () => {
      llmCalls++;
      const content = llmReplies.shift();
      if (content === undefined) throw new Error("no model reply queued");
      return { content, provider: "t", model: "t", costUsd: 0 };
    },
  };
});

vi.mock("../src/_product-research.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/_product-research.ts")>(
    "../src/_product-research.ts",
  );
  return {
    ...actual,
    researchQueueRowProduct: (...args: unknown[]) => researchQueueRowProduct(...args),
  };
});

const { ensureQueueRowOffer, offerNewQueueRows, resolveQueueTargetWithOffer } =
  await import("../src/queue-offer.ts");

const row = { id: 7, play_name: "show-hn", payload_json: '{"name":"Dana"}' };

/** The write's guards: the offer the pass read, by its text (null: the row had none). */
const readOffer = (text: string | null = null, weakApprovedAt: string | null = null) => ({
  expect: [
    { path: "$.offer.editedBy", value: null },
    { path: "$.offer.weakApprovedAt", value: weakApprovedAt },
    { path: "$.offer.derivedAt", value: null },
    { path: "$.offer.offer", value: text },
    { path: "$.audience", value: null },
  ],
});

beforeEach(() => {
  ensureOfferSet.mockReset();
  researchQueueRowProduct.mockReset();
  ledger.patchLiveQueuePayload.mockClear();
  ledger.getQueueRow.mockClear();
  ledger.listPendingQueueAfterId.mockReset();
  ledger.listPendingQueueAfterId.mockReturnValue([]);
});

describe("ensureQueueRowOffer", () => {
  it("stores the active offer and the ranked list on the live row, returning the stored payload", async () => {
    const offer = { offer: "x", steps: "a, b", angles: ["why 1", "why 2"] };
    const candidates = [offer, { offer: "y", steps: "c, d" }];
    ensureOfferSet.mockResolvedValue({ offer, candidates, changed: true });
    const out = await ensureQueueRowOffer(row);
    expect(ledger.patchLiveQueuePayload).toHaveBeenCalledWith({
      id: 7,
      patch: { offer, offerCandidates: candidates, offerSkip: null },
      ...readOffer(),
    });
    expect(out.payload_json).toBe('{"stored":true}');
  });

  it("replaces the old offer whole, so its approval never lands on the new one", async () => {
    const offer = { offer: "x", steps: "a, b", relevance: "weak" };
    ensureOfferSet.mockResolvedValue({ offer, candidates: [offer], changed: true });
    await ensureQueueRowOffer({
      ...row,
      payload_json: JSON.stringify({
        name: "Dana",
        offer: { offer: "old", steps: "", relevance: "weak", weakApprovedAt: "2026-10-01" },
      }),
    });
    expect(ledger.patchLiveQueuePayload).toHaveBeenCalledWith({
      id: 7,
      patch: {
        offer: { ...offer, weakApprovedAt: null },
        offerCandidates: [offer],
        offerSkip: null,
      },
      ...readOffer("old", "2026-10-01"),
    });
  });

  // Named offers or approved terms changed: `ensureOfferSet` writes the row's
  // unedited offer again, and the new one replaces the old key for key.
  it("an offer re-derived under other named offers carries none of the old one's fit", async () => {
    const fittedKeys = {
      named: { id: "vendor-renewals", version: 1 },
      value: "could cut what renewals cost",
      hypotheses: ["nobody owns the dates"],
      terms: "A four-week pilot at $2,000.",
      setupHash: "1111111111111111",
    };
    const refit = { offer: "x", steps: "a, b", named: { id: "vendor-renewals", version: 2 } };
    ensureOfferSet.mockResolvedValue({ offer: refit, candidates: [refit], changed: true });
    await ensureQueueRowOffer({
      ...row,
      payload_json: JSON.stringify({ offer: { offer: "old", steps: "", ...fittedKeys } }),
    });
    expect(ledger.patchLiveQueuePayload).toHaveBeenLastCalledWith({
      id: 7,
      patch: {
        offer: { ...refit, value: null, hypotheses: null, terms: null, setupHash: null },
        offerCandidates: [refit],
        offerSkip: null,
      },
      ...readOffer("old"),
    });
    // Back to no named offers: the plain offer keeps no trace of the fitted one.
    const plain = { offer: "y", steps: "c, d" };
    ensureOfferSet.mockResolvedValue({ offer: plain, candidates: [plain], changed: true });
    await ensureQueueRowOffer({
      ...row,
      payload_json: JSON.stringify({ offer: { offer: "old", steps: "", ...fittedKeys } }),
    });
    const patch = ledger.patchLiveQueuePayload.mock.lastCall![0].patch as {
      offer: Record<string, unknown>;
    };
    expect(patch.offer).toEqual({
      ...plain,
      named: null,
      value: null,
      hypotheses: null,
      terms: null,
      setupHash: null,
    });
  });

  it("reads a row the budget refused minutes ago, and stores even a failed read over it", async () => {
    const offer = { offer: "x", steps: "a, b" };
    ensureOfferSet.mockResolvedValue({ offer, candidates: [offer], changed: false });
    const refused = {
      status: "unavailable",
      sources: [],
      researchedAt: new Date().toISOString(),
      warning: "product research skipped: cost cap reached",
    };
    const failed = { ...refused, warning: "external research failed" };
    researchQueueRowProduct.mockResolvedValue({ dossier: failed, costUsd: 0.01, cached: false });
    await ensureQueueRowOffer(
      {
        ...row,
        payload_json: JSON.stringify({ companyDomain: "alpha.example", productResearch: refused }),
      },
      { research: true },
    );
    expect(ledger.patchLiveQueuePayload).toHaveBeenCalledWith({
      id: 7,
      patch: { productResearch: failed },
    });
  });

  it("keeps whole an offer a member saved while the writer ran, on a real ledger", async () => {
    const core = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
    const real = new core.Ledger(":memory:");
    try {
      const stale = { offer: "old", steps: "a, b", derivedAt: "2026-12-01T00:00:00.000Z" };
      const id = real.enqueueTarget({
        playName: "show-hn",
        dedupeKey: "guarded",
        source: "test",
        payload: { name: "Dana", offer: stale },
      })!;
      const stored = () => JSON.parse(real.getQueueRow(id)!.payload_json) as { offer: unknown };
      const live = { id, play_name: "show-hn", payload_json: real.getQueueRow(id)!.payload_json };
      const written = { offer: "x", steps: "c, d", relevance: "relevant", angles: ["why"] };
      const mine = { offer: "my own wording", steps: "", editedBy: "founder", derivedAt: "now" };
      const patch = ledger.patchLiveQueuePayload;
      patch.mockImplementation((input) => real.patchLiveQueuePayload(input));
      ledger.getQueueRow.mockImplementation((rowId) => real.getQueueRow(rowId)!);
      const reset = (offer: Record<string, unknown>) => {
        real.updateQueuePayload({ id, payload: { name: "Dana", offer } });
        const { status, approval_write, decided_at, payload_json } = real.getQueueRow(id)!;
        return { id, play_name: "show-hn", status, approval_write, decided_at, payload_json };
      };
      /** One refit pass, with `meanwhile` run while the writer is out. */
      const refit = (from: typeof live, meanwhile: () => void = () => {}) => {
        ensureOfferSet.mockImplementationOnce(async () => {
          meanwhile();
          return { offer: written, candidates: [written], changed: true };
        });
        return ensureQueueRowOffer(from);
      };
      // Nothing changed meanwhile: the written offer lands.
      await refit(live);
      expect(stored().offer).toEqual(written);
      // An edit saved while the writer ran: nothing is merged in, and the
      // draft in hand reads the member's wording.
      const edited = await refit(reset(stale), () =>
        real.patchLiveQueuePayload({ id, patch: { offer: mine } }),
      );
      expect(stored()).toEqual({ name: "Dana", offer: mine });
      expect(JSON.parse(edited.payload_json)).toEqual({ name: "Dana", offer: mine });
      // An approval saved meanwhile is kept the same way.
      const weak = { ...stale, relevance: "weak" };
      const approval = { weakApprovedAt: "2026-12-02T00:00:00.000Z" };
      const approved = await refit(reset(weak), () =>
        real.patchLiveQueuePayload({ id, patch: { offer: approval } }),
      );
      expect(stored().offer).toEqual({ ...weak, ...approval });
      expect(JSON.parse(approved.payload_json).offer).toEqual({ ...weak, ...approval });
      // Approved while the writer ran: the refit never lands on the approval,
      // and the draft in hand reads the offer that was approved.
      const reviewedNow = await refit(reset(stale), () =>
        real.setQueueStatus({ id, status: "approved" }),
      );
      expect(real.getQueueRow(id)).toMatchObject({ status: "approved" });
      expect(stored().offer).toEqual(stale);
      expect(JSON.parse(reviewedNow.payload_json).offer).toEqual(stale);
      // Read approved, then sent back and approved again while the writer ran:
      // it reads approved both times, and still nothing is written.
      const again = await refit(reset(stale), () => {
        real.setQueueStatus({ id, status: "pending" });
        real.setQueueStatus({ id, status: "approved" });
      });
      expect(real.getQueueRow(id)).toMatchObject({ status: "approved" });
      expect(stored().offer).toEqual(stale);
      expect(JSON.parse(again.payload_json).offer).toEqual(stale);
      // Read approved and still under the same approval: the refresh lands, as it did before.
      await refit(reset(stale));
      expect(stored().offer).toEqual(written);
      // Read in review, then decided and returned to review while the writer
      // ran: it reads pending both times, and still nothing is written.
      real.setQueueStatus({ id, status: "pending" });
      for (const decided of ["rejected", "approved"] as const) {
        // A decision is told apart by its time: never in the same millisecond as the last one.
        await new Promise((resolve) => setTimeout(resolve, 2));
        const walked = await refit(reset(stale), () => {
          real.setQueueStatus({ id, status: decided });
          real.setQueueStatus({ id, status: "pending" });
        });
        expect(real.getQueueRow(id)).toMatchObject({ status: "pending" });
        expect(stored().offer, decided).toEqual(stale);
        expect(JSON.parse(walked.payload_json).offer).toEqual(stale);
      }
      // Refused for another reason (the row is no longer live), its offer as
      // read: the draft in hand keeps the offer it was written for.
      const gone = await refit(reset(stale), () => real.setQueueStatus({ id, status: "rejected" }));
      expect(stored().offer).toEqual(stale);
      expect(JSON.parse(gone.payload_json).offer).toEqual(written);
    } finally {
      ledger.patchLiveQueuePayload.mockImplementation(() => true);
      ledger.getQueueRow.mockImplementation((rowId) => ({
        id: rowId,
        payload_json: '{"stored":true}',
      }));
      real.close();
    }
  });

  it("leaves a row alone when its offers are current", async () => {
    const offer = { offer: "x", steps: "a, b" };
    const current = { ...row, payload_json: JSON.stringify({ name: "Dana", offer }) };
    ensureOfferSet.mockResolvedValue({ offer, candidates: [offer], changed: false });
    expect(await ensureQueueRowOffer(current)).toBe(current);
    expect(ledger.patchLiveQueuePayload).not.toHaveBeenCalled();
  });

  const skip = {
    why: "They left the firm and no longer hold the role.",
    version: "offer-v4",
    inputHash: "h1",
    productHash: "p1",
    skippedAt: "2026-10-22T00:00:00.000Z",
  };

  it("keeps a fresh writer skip on the live row, with its why", async () => {
    ensureOfferSet.mockResolvedValue({ skipped: skip, changed: true });
    const out = await ensureQueueRowOffer(row);
    expect(ledger.patchLiveQueuePayload).toHaveBeenCalledWith({
      id: 7,
      patch: { offerSkip: skip, offer: null, offerCandidates: null },
      ...readOffer(),
    });
    expect(out.payload_json).toBe('{"stored":true}');
  });

  it("a fresh skip deletes the weak set it replaces, and the draft in hand reads no offer", async () => {
    const weak = { offer: "old", steps: "", relevance: "weak", version: "offer-v6" };
    ensureOfferSet.mockResolvedValue({ skipped: skip, changed: true });
    ledger.patchLiveQueuePayload.mockReturnValueOnce(false);
    const payload_json = JSON.stringify({ name: "Dana", offer: weak, offerCandidates: [weak] });
    // Refused because the row is being sent: its offer is as this pass read it.
    ledger.getQueueRow.mockReturnValueOnce({ id: 7, payload_json });
    const out = await ensureQueueRowOffer({ ...row, payload_json });
    expect(ledger.patchLiveQueuePayload.mock.calls[0]![0].patch).toEqual({
      offerSkip: skip,
      offer: null,
      offerCandidates: null,
    });
    expect(JSON.parse(out.payload_json)).toEqual({ name: "Dana", offerSkip: skip });
  });

  it("a fresh skip replaces the stored one whole: a stamp only the old one had is removed", async () => {
    const old = { ...skip, setupHash: "1111111111111111", writerHash: "2222222222222222" };
    ensureOfferSet.mockResolvedValue({ skipped: skip, changed: true });
    await ensureQueueRowOffer({
      ...row,
      payload_json: JSON.stringify({ name: "Dana", offerSkip: old }),
    });
    expect(ledger.patchLiveQueuePayload).toHaveBeenCalledWith({
      id: 7,
      patch: {
        offerSkip: { ...skip, setupHash: null, writerHash: null },
        offer: null,
        offerCandidates: null,
      },
      ...readOffer(),
    });
  });

  it("writes nothing when the stored skip still stands", async () => {
    const current = { ...row, payload_json: JSON.stringify({ name: "Dana", offerSkip: skip }) };
    ensureOfferSet.mockResolvedValue({ skipped: skip, changed: false });
    expect(await ensureQueueRowOffer(current)).toBe(current);
    expect(ledger.patchLiveQueuePayload).not.toHaveBeenCalled();
  });

  it("drops a skip left over from older research when nothing could be written now", async () => {
    ensureOfferSet.mockResolvedValue(null);
    await ensureQueueRowOffer({
      ...row,
      payload_json: JSON.stringify({ name: "Dana", offerSkip: skip }),
    });
    expect(ledger.patchLiveQueuePayload).toHaveBeenCalledWith({
      id: 7,
      patch: { offerSkip: null },
      ...readOffer(),
    });
  });

  it.each([
    ["moved to another audience meanwhile, reads the row as it is", null, "b", true],
    ["refused with its audience unchanged, reads the offer written for it", "a", "a", false],
  ])("a row %s", async (_name, before, after, live) => {
    const offer = { offer: "x", steps: "a, b" };
    ensureOfferSet.mockResolvedValue({ offer, candidates: [offer], changed: true });
    ledger.patchLiveQueuePayload.mockReturnValueOnce(false);
    const stored = { name: "Dana", audience: after };
    ledger.getQueueRow.mockReturnValueOnce({ id: 7, payload_json: JSON.stringify(stored) });
    const read = { name: "Dana", ...(before ? { audience: before } : {}) };
    const out = await ensureQueueRowOffer({ ...row, payload_json: JSON.stringify(read) });
    expect(JSON.parse(out.payload_json)).toEqual(
      live ? stored : { ...read, offer, offerCandidates: [offer] },
    );
  });

  it("drops the skip when an offer is written", async () => {
    const offer = { offer: "x", steps: "a, b" };
    ensureOfferSet.mockResolvedValue({ offer, candidates: [offer], changed: true });
    ledger.patchLiveQueuePayload.mockReturnValueOnce(false);
    const out = await ensureQueueRowOffer({
      ...row,
      payload_json: JSON.stringify({ name: "Dana", offerSkip: skip }),
    });
    expect(ledger.patchLiveQueuePayload.mock.calls[0]![0].patch).toMatchObject({
      offerSkip: null,
    });
    // A write that did not land still hands the draft the offer, without the skip.
    expect(JSON.parse(out.payload_json)).toEqual({
      name: "Dana",
      offer,
      offerCandidates: [offer],
    });
  });

  it("skips a play that makes no offer", async () => {
    const survey = { ...row, play_name: "pmf-survey" };
    expect(await ensureQueueRowOffer(survey)).toBe(survey);
    expect(ensureOfferSet).not.toHaveBeenCalled();
  });

  it("never throws: a failure leaves the row as it was", async () => {
    ensureOfferSet.mockRejectedValue(new Error("model down"));
    expect(await ensureQueueRowOffer(row)).toBe(row);
  });
});

// Background paths and Regenerate draft read the company's research before
// writing offers; a click waits for that read only so long.
describe("named offers on a queue row, with the real offer lookup", () => {
  const NAMED = {
    id: "vendor-renewals",
    name: "Vendor renewals",
    problem: "vendor contracts renew unread because nobody owns the dates",
    question: "when a vendor contract comes up for renewal, who reads it first?",
    work: "review an agreed batch of renewals and flag the ones worth renegotiating",
    verify: "renewals renegotiated, counted against last year's contract prices",
  };
  const fittedReply = {
    offer: "renegotiate the forty vendor contracts renewing this spring",
    steps: "reads each contract, compares it with last year's price and drafts the counter",
    evidence: ["forty vendor contracts renew each spring"],
    stage: "established company",
    level: "researched",
    return: "renewals signed at a lower price, counted against last year's contracts",
    named: "vendor-renewals",
    value: "could lower what this spring's renewals cost",
    verify: "renewals renegotiated, counted against last year's prices",
    hypotheses: ["nobody reads a contract before it renews"],
  };

  it("writes an unedited offer again once a named offer is added, and leaves an edited one", async () => {
    const core = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
    const plays = await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays");
    const before = core.loadConfig();
    const base = {
      ...before,
      productOneLiner: "Acme reads vendor contracts",
      productBrief:
        "Acme reads each contract, compares it with last year's price and drafts the counter.",
    };
    const payload = {
      name: "Dana Lee",
      company: "Northside Plumbing",
      title: "Finance Director",
      signal: "forty vendor contracts renew each spring",
    };
    const stored = {
      offer: "cut the spring renewal bill",
      steps: "reads each contract, drafts the counter",
      evidence: [],
      stage: "",
      level: "role",
      relevance: "relevant",
      angles: [],
      version: plays.OFFER_PROMPT_VERSION,
      inputHash: plays.offerInputHash(plays.offerResearchText(payload), base),
      productHash: plays.offerProductHash(base),
      derivedAt: "2026-12-01T00:00:00.000Z",
    };
    const unedited = { ...row, payload_json: JSON.stringify({ ...payload, offer: stored }) };
    ensureOfferSet.mockImplementation(plays.ensureOfferSet);
    try {
      core.saveConfig(base);
      // Nothing configured: the stored offer stands, and no model is asked.
      expect(await ensureQueueRowOffer(unedited, { noResearch: true })).toBe(unedited);
      core.saveConfig({ ...base, offers: [NAMED] });
      llmReplies.push(
        JSON.stringify({ offers: [fittedReply] }),
        JSON.stringify({ judgements: [{ offer: 1, label: "relevant", why: "ok" }] }),
        JSON.stringify({ angles: [] }),
      );
      await ensureQueueRowOffer(unedited, { noResearch: true });
      expect(llmReplies).toEqual([]);
      const patch = ledger.patchLiveQueuePayload.mock.lastCall![0].patch as {
        offer: Record<string, unknown>;
      };
      expect(patch.offer).toMatchObject({
        offer: fittedReply.offer,
        named: { id: "vendor-renewals", version: 1 },
        hypotheses: fittedReply.hypotheses,
        setupHash: plays.offerSetupHash({ offers: [NAMED] }),
      });
      // The founder's own text is never written again, whatever is configured.
      ledger.patchLiveQueuePayload.mockClear();
      const mine = { ...stored, offer: "my own wording", editedBy: "founder" };
      const edited = { ...row, payload_json: JSON.stringify({ ...payload, offer: mine }) };
      expect(await ensureQueueRowOffer(edited, { noResearch: true })).toBe(edited);
      expect(ledger.patchLiveQueuePayload).not.toHaveBeenCalled();
    } finally {
      core.saveConfig(before);
      llmReplies.length = 0;
    }
  });

  it("the drain keeps an approved row's offer when only the named offers changed", async () => {
    const core = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
    const plays = await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays");
    const before = core.loadConfig();
    const base = {
      ...before,
      productOneLiner: "Acme reads vendor contracts",
      productBrief:
        "Acme reads each contract, compares it with last year's price and drafts the counter.",
    };
    const payload = {
      name: "Dana Lee",
      company: "Northside Plumbing",
      title: "Finance Director",
      signal: "forty vendor contracts renew each spring",
    };
    // Reviewed and approved while the workspace had no named offers.
    const stored = {
      offer: "cut the spring renewal bill",
      steps: "reads each contract, drafts the counter",
      evidence: [],
      stage: "",
      level: "role",
      relevance: "relevant",
      angles: [],
      version: plays.OFFER_PROMPT_VERSION,
      inputHash: plays.offerInputHash(plays.offerResearchText(payload), base),
      productHash: plays.offerProductHash(base),
      derivedAt: "2026-12-01T00:00:00.000Z",
    };
    const queued = (status: string) =>
      ({
        ...row,
        status,
        source: "test",
        payload_json: JSON.stringify({ ...payload, offer: stored }),
      }) as never;
    const replies = () => [
      JSON.stringify({ offers: [fittedReply] }),
      JSON.stringify({ judgements: [{ offer: 1, label: "relevant", why: "ok" }] }),
      JSON.stringify({ angles: [] }),
    ];
    const read = async (status: string) =>
      (await resolveQueueTargetWithOffer(queued(status), { noResearch: true })) as {
        offer: { offer: string; named?: unknown };
      };
    ensureOfferSet.mockImplementation(plays.ensureOfferSet);
    try {
      core.saveConfig({ ...base, offers: [NAMED] });
      llmCalls = 0;
      // Approved: sent with the offer that was reviewed, and no writer is asked.
      expect((await read("approved")).offer).toEqual(stored);
      expect(llmCalls).toBe(0);
      expect(ledger.patchLiveQueuePayload).not.toHaveBeenCalled();
      // The same row still in review is refitted.
      llmReplies.push(...replies());
      await read("pending");
      expect(llmReplies).toEqual([]);
      const refit = ledger.patchLiveQueuePayload.mock.lastCall![0].patch as {
        offer: Record<string, unknown>;
      };
      expect(refit.offer).toMatchObject({ named: { id: "vendor-renewals", version: 1 } });
      // A product-brief change still rewrites an approved row's offer, as it did before.
      core.saveConfig({ ...base, productBrief: `${base.productBrief} It files the signed copy.` });
      llmReplies.push(...replies());
      await read("approved");
      expect(llmReplies).toEqual([]);
    } finally {
      core.saveConfig(before);
      llmReplies.length = 0;
    }
  });

  it("the drain keeps an approved row's writer skip when only the named offers changed", async () => {
    const core = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
    const plays = await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays");
    const before = core.loadConfig();
    const base = {
      ...before,
      productOneLiner: "Acme reads vendor contracts",
      productBrief:
        "Acme reads each contract, compares it with last year's price and drafts the counter.",
    };
    const payload = {
      name: "Dana Lee",
      company: "Northside Plumbing",
      title: "Finance Director",
      signal: "forty vendor contracts renew each spring",
    };
    // The writer declined while the workspace had no named offers; the row was approved as it was.
    const offerSkip = {
      why: "nothing in the research supports an offer",
      version: plays.OFFER_PROMPT_VERSION,
      inputHash: plays.offerInputHash(plays.offerResearchText(payload), base),
      productHash: plays.offerProductHash(base),
      skippedAt: "2026-12-01T00:00:00.000Z",
    };
    const read = async (status: string) =>
      (await resolveQueueTargetWithOffer(
        {
          ...row,
          status,
          source: "test",
          payload_json: JSON.stringify({ ...payload, offerSkip }),
        } as never,
        { noResearch: true },
      )) as { offer?: unknown; offerSkip?: unknown };
    ensureOfferSet.mockImplementation(plays.ensureOfferSet);
    try {
      core.saveConfig({ ...base, offers: [NAMED] });
      llmCalls = 0;
      // Approved: still no offer, so the send stays held, and no writer is asked.
      const held = await read("approved");
      expect(held.offer).toBeUndefined();
      expect(held.offerSkip).toEqual(offerSkip);
      expect(llmCalls).toBe(0);
      expect(ledger.patchLiveQueuePayload).not.toHaveBeenCalled();
      // The same row still in review asks the writer again.
      llmReplies.push(
        JSON.stringify({ offers: [fittedReply] }),
        JSON.stringify({ judgements: [{ offer: 1, label: "relevant", why: "ok" }] }),
        JSON.stringify({ angles: [] }),
      );
      await read("pending");
      expect(llmReplies).toEqual([]);
      const refit = ledger.patchLiveQueuePayload.mock.lastCall![0].patch as {
        offer: Record<string, unknown>;
      };
      expect(refit.offer).toMatchObject({ offer: fittedReply.offer });
    } finally {
      core.saveConfig(before);
      llmReplies.length = 0;
    }
  });
});

describe("company research before offers", () => {
  const firm = {
    id: 9,
    play_name: "design-partner-loi",
    source: "find:x",
    notes: null,
    payload_json: JSON.stringify({ name: "Ada", company: "Alpha", companyDomain: "alpha.example" }),
  };
  const pages = {
    version: 1,
    status: "partial",
    researchedAt: "2026-10-19T00:00:00.000Z",
    subject: { company: "Alpha" },
    sources: [{ url: "https://alpha.example", kind: "website", excerpt: "Alpha builds search" }],
  };
  const offer = { offer: "x", steps: "a, b" };

  it("runs before the offers on a background path, which are written from it", async () => {
    const order: string[] = [];
    researchQueueRowProduct.mockImplementation(async () => {
      order.push("research");
      return { dossier: pages, costUsd: 0.2, cached: false };
    });
    ensureOfferSet.mockImplementation(async () => {
      order.push("offers");
      return { offer, candidates: [offer], changed: true };
    });
    const costs: number[] = [];
    await ensureQueueRowOffer(firm, {
      research: true,
      researchBudgetUsd: 0.5,
      onResearchCost: (usd) => costs.push(usd),
    });
    expect(order).toEqual(["research", "offers"]);
    expect(researchQueueRowProduct.mock.calls[0]![1]).toEqual({ remainingUsd: 0.5 });
    expect(costs).toEqual([0.2]);
    const target = (ensureOfferSet.mock.calls[0]![0] as { target: Record<string, unknown> }).target;
    expect(target["productResearch"]).toEqual(pages);
    // The old dossier is cleared, then the new one written, on the live row.
    expect(ledger.patchLiveQueuePayload.mock.calls.map((c) => c[0].patch)).toEqual([
      { productResearch: null },
      { productResearch: pages },
      { offer, offerCandidates: [offer], offerSkip: null },
    ]);
  });

  it("never runs unasked; the offers then carry the row for a weak set's own read", async () => {
    ensureOfferSet.mockResolvedValue({ offer, candidates: [offer], changed: true });
    await ensureQueueRowOffer(firm);
    expect(researchQueueRowProduct).not.toHaveBeenCalled();
    expect(ensureOfferSet.mock.calls[0]![0]).toMatchObject({
      research: { queueRowId: 9, source: "find:x" },
    });
    // Asked for here, it is not asked for again by the writer.
    researchQueueRowProduct.mockResolvedValue({ dossier: pages, costUsd: 0, cached: true });
    await ensureQueueRowOffer(firm, { research: true });
    expect(ensureOfferSet.mock.calls[1]![0]).not.toHaveProperty("research");
  });

  it("is skipped when the research is complete, there is no company, or a fresh attempt", async () => {
    ensureOfferSet.mockResolvedValue({ offer, candidates: [offer], changed: false });
    const complete = {
      ...firm,
      payload_json: JSON.stringify({
        companyDomain: "alpha.example",
        productResearch: { ...pages, status: "complete", external: { answer: "a" } },
      }),
    };
    const personal = { ...firm, payload_json: JSON.stringify({ email: "ada@gmail.com" }) };
    const fresh = {
      ...firm,
      payload_json: JSON.stringify({
        companyDomain: "alpha.example",
        productResearch: { ...pages, sources: [], researchedAt: new Date().toISOString() },
      }),
    };
    for (const r of [complete, personal, fresh]) await ensureQueueRowOffer(r, { research: true });
    expect(researchQueueRowProduct).not.toHaveBeenCalled();
  });

  it("reads again a row whose only research is a homepage read, or that has only a company name", async () => {
    // The Starian shape: one excerpt (a cookie banner), no outside research, read days ago.
    ensureOfferSet.mockResolvedValue({ offer, candidates: [offer], changed: false });
    researchQueueRowProduct.mockResolvedValue({ dossier: pages, costUsd: 0.01, cached: false });
    const homepageOnly = {
      ...firm,
      payload_json: JSON.stringify({ companyDomain: "alpha.example", productResearch: pages }),
    };
    const nameOnly = {
      ...firm,
      payload_json: JSON.stringify({ name: "Ada", company: "Alpha", email: "ada@qq.com" }),
    };
    const unknown = { ...firm, payload_json: JSON.stringify({ company: "(unknown)" }) };
    for (const r of [homepageOnly, nameOnly, unknown]) {
      await ensureQueueRowOffer(r, { research: true });
    }
    expect(researchQueueRowProduct).toHaveBeenCalledTimes(2);
  });

  it("a click waits for the read only so long; a late read lands on the row afterwards", async () => {
    vi.useFakeTimers();
    try {
      const read: { land?: (v: unknown) => void } = {};
      researchQueueRowProduct.mockImplementation(
        () => new Promise((resolve) => (read.land = resolve)),
      );
      ensureOfferSet.mockResolvedValue({ offer, candidates: [offer], changed: true });
      const pending = ensureQueueRowOffer(firm, { research: true, researchWaitMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      await pending;
      // Offers written from what was stored; the read has not landed.
      const target = (ensureOfferSet.mock.calls[0]![0] as { target: Record<string, unknown> })
        .target;
      expect(target["productResearch"]).toBeUndefined();
      expect(ledger.patchLiveQueuePayload.mock.calls.map((c) => c[0].patch)).toEqual([
        { offer, offerCandidates: [offer], offerSkip: null },
      ]);
      read.land?.({ dossier: pages, costUsd: 0.2, cached: false });
      await vi.waitFor(() =>
        expect(ledger.patchLiveQueuePayload.mock.calls.map((c) => c[0].patch)).toContainEqual({
          productResearch: pages,
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("still writes offers from what is stored when the read fails or is over budget", async () => {
    ensureOfferSet.mockResolvedValue({ offer, candidates: [offer], changed: true });
    researchQueueRowProduct.mockRejectedValueOnce(new Error("read failed"));
    await ensureQueueRowOffer(firm, { research: true });
    researchQueueRowProduct.mockResolvedValueOnce({
      dossier: { ...pages, status: "unavailable", sources: [], warning: "cost cap reached" },
      costUsd: 0,
      cached: false,
    });
    await ensureQueueRowOffer(firm, { research: true });
    expect(ensureOfferSet).toHaveBeenCalledTimes(2);
    expect(ledger.patchLiveQueuePayload.mock.calls.map((c) => c[0].patch)).toEqual([
      { offer, offerCandidates: [offer], offerSkip: null },
      { offer, offerCandidates: [offer], offerSkip: null },
    ]);
  });

  it("a finder run's new rows are read within the run's remaining budget", async () => {
    ledger.listPendingQueueAfterId.mockReturnValue([firm]);
    researchQueueRowProduct.mockResolvedValue({ dossier: pages, costUsd: 0.3, cached: false });
    ensureOfferSet.mockResolvedValue({ offer, candidates: [offer], changed: true });
    const result = { source: "find:x", costUsd: 4.5 } as never as Parameters<
      typeof offerNewQueueRows
    >[0]["result"];
    await offerNewQueueRows({ afterId: 0, result, research: { enabled: true, maxCostUsd: 5 } });
    expect(researchQueueRowProduct.mock.calls[0]![1]).toEqual({ remainingUsd: 0.5 });
    expect(result.costUsd).toBeCloseTo(4.8);

    researchQueueRowProduct.mockClear();
    await offerNewQueueRows({ afterId: 0, result, research: { enabled: false } });
    expect(researchQueueRowProduct).not.toHaveBeenCalled();
  });
});
