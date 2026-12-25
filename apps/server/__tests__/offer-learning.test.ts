import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallOutcome, NamedOffer } from "@oneshot-gtm/shared-types";

const complete = vi.fn();
const reserve = vi.fn();
vi.mock("@oneshot-gtm/intel", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel")),
  complete: (...args: unknown[]) => complete(...args),
}));
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  tryReserveDailySpend: (...args: unknown[]) => reserve(...args),
  logEvent: () => {},
}));
const {
  OFFER_REVISION_MIN_CONVERSATIONS,
  decideLearning,
  getLedger,
  getReplyReviewStore,
  loadConfig,
  namedOfferBody,
  namedOffersOf,
  saveConfig,
} = await import("@oneshot-gtm/core");
const { loadPrompt } = await import("@oneshot-gtm/intel");
const { namedOfferVersions, offerSetupOf } = await import("@oneshot-gtm/plays");
const { expireLearningProposals } = await import("../src/learning-expiry.ts");
const { listLearningProposalsRoute } = await import("../src/api/learning.ts");
const { checkedOfferRevision, refreshOfferLearning } = await import("../src/offer-learning.ts");

// A revised named offer is proposed from the notes the founder confirmed
// after conversations under the offer's current wording, and from nothing
// else. It is stored only if a Setup save would take it, and changes nothing
// until it is approved.

const ledger = getLedger();
const db = (ledger as unknown as { db: { exec: (sql: string) => void } }).db;
const DAY = 86_400_000;
const T0 = Date.parse("2026-11-10T09:00:00.000Z");

const named: NamedOffer = {
  id: "stalled-deals",
  name: "Stalled deals",
  problem: "deals that went quiet for timing are never picked up again",
  question: "when a deal stalls on timing, who goes back to it later?",
  work: "review an agreed batch of stalled deals and reopen the ones whose timing changed",
  verify: "reopened deals, counted against a definition agreed before the start",
};
const other: NamedOffer = { ...named, id: "late-invoices", name: "Late invoices" };
const revised = {
  ...namedOfferBody(named),
  question: "who owns a stalled deal once the quarter it slipped from has closed?",
};
const answer = (body: unknown) =>
  complete.mockResolvedValue({ content: JSON.stringify({ revised: body }) });

let people = 0;
function call(
  outcome: CallOutcome,
  notes: { objection?: string; currentProcess?: string; nextStep?: string } = {},
  offer: { id: string; version: number } = { id: named.id, version: 1 },
): number {
  return ledger.insertCall({
    prospectId: ledger.upsertProspect({ email: `p${++people}@acme.test` }),
    startedAt: new Date(T0 - DAY + people * 60_000).toISOString(),
    outcome,
    offer: {
      key: `key-${offer.id}-${offer.version}`,
      ref: `ref-${offer.id}-${offer.version}`,
      offer: "reopen your stalled deals",
      steps: "review the batch",
      evidence: [],
      named: offer,
    },
    ...notes,
  });
}
/** Conversations with a confirmed note under the first wording. */
const conversations = (n: number, objection = "They already chase these by hand") =>
  Array.from({ length: n }, () => call("not_now", { objection }));
const proposals = (status: "pending" | "all" = "pending") =>
  ledger.learning.list({ kind: "offer", status });
const prompt = () =>
  (complete.mock.calls.at(-1)![0] as { messages: Array<{ role: string; content: string }> })
    .messages;

const original = loadConfig();
beforeEach(() => {
  for (const table of [
    "learning_proposals",
    "learning_jobs",
    "calls",
    "named_offer_versions",
    "prospects",
  ])
    db.exec(`DELETE FROM ${table}`);
  saveConfig({ ...original, offers: [named, other] });
  expect(ledger.ensureNamedOfferVersion(named)).toBe(1);
  getReplyReviewStore().learning.setEnabled("default", true);
  reserve.mockReset().mockReturnValue({ granted: true, release: () => {} });
  complete.mockReset();
  answer(revised);
});
afterEach(() => {
  saveConfig(original);
});

describe("when a revision is proposed", () => {
  it("needs several conversations with confirmed notes under the current version", async () => {
    conversations(OFFER_REVISION_MIN_CONVERSATIONS - 1);
    // None of these is a conversation with something confirmed under this wording.
    call("no_answer");
    call("voicemail");
    call("gatekeeper");
    call("interested");
    call("interested", { objection: "Under another wording" }, { id: named.id, version: 2 });
    call("interested", { objection: "About another offer" }, { id: other.id, version: 1 });
    expect(await refreshOfferLearning(T0)).toBe(0);
    expect(complete).not.toHaveBeenCalled();
    expect(proposals("all")).toEqual([]);

    conversations(1);
    expect(await refreshOfferLearning(T0)).toBe(1);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("stores what would change, against what it read", async () => {
    const ids = conversations(3);
    ids.push(call("interested", { currentProcess: "A weekly spreadsheet review" }));
    ids.push(call("meeting_booked", { nextStep: "Send a sample batch" }));
    call("not_interested");
    await refreshOfferLearning(T0);
    expect(proposals()).toHaveLength(1);
    expect(proposals()[0]).toMatchObject({
      kind: "offer",
      scope: { offerId: named.id },
      current: named,
      proposed: revised,
      status: "pending",
      evidenceSummary:
        "6 conversations under version 1 (1 interested, 1 meeting booked, 3 not now, 1 not interested). You confirmed 1 objection, 1 current-process note, 1 next step.",
      evidence: {
        refs: ids.map((id) => ({ type: "call", id })),
        samples: [
          { label: "Objection (3)", text: "They already chase these by hand" },
          { label: "Current process (1)", text: "A weekly spreadsheet review" },
          { label: "Next step (1)", text: "Send a sample batch" },
        ],
        counts: { conversations: 6, version: 1 },
      },
    });
    expect(namedOffersOf(loadConfig())[0]).toEqual(named);
  });

  it("gives the model the offer and the confirmed notes, never the unconfirmed suggestion", async () => {
    const ids = conversations(OFFER_REVISION_MIN_CONVERSATIONS);
    db.exec(
      `UPDATE calls SET note = 'A free note about onboarding',
              transcript_json = '[{"speaker":"prospect","text":"Transcript: far too expensive"}]',
              summary_json = '${JSON.stringify({
                outcome: "not_interested",
                note: "Suggested: the price is too high",
                commitments: ["Suggested: send a quote"],
                findings: [{ label: "Concern", text: "Suggested: the price is too high" }],
              })}'
        WHERE id IN (${ids.join(",")})`,
    );
    saveConfig({ ...loadConfig(), productOneLiner: "Reopens deals a sales team gave up on" });
    await refreshOfferLearning(T0);
    const [system, user] = prompt();
    expect(system).toEqual({ role: "system", content: loadPrompt("learning-offer") });
    expect(JSON.parse(user!.content)).toMatchObject({
      product: "Reopens deals a sales team gave up on",
      offer: namedOfferBody(named),
      conversations: 5,
      outcomes: { not_now: 5 },
      objections: [{ text: "They already chase these by hand", count: 5 }],
      currentProcess: [],
      nextSteps: [],
    });
    expect(user!.content).not.toMatch(/price|quote|expensive|onboarding/i);
    // The name is the founder's label: no prompt reads it.
    expect(JSON.parse(user!.content).offer).toEqual(namedOfferBody(named));
    expect(JSON.stringify(proposals()[0]!.evidence)).not.toMatch(/price|quote|expensive/i);
  });

  it("reads the same notes once: a day later, only a new conversation asks again", async () => {
    answer(null);
    conversations(OFFER_REVISION_MIN_CONVERSATIONS);
    expect(await refreshOfferLearning(T0)).toBe(0);
    expect(proposals("all")).toEqual([]);
    await refreshOfferLearning(T0 + 2 * DAY);
    expect(complete).toHaveBeenCalledTimes(1);

    answer(revised);
    conversations(1, "No one owns a deal after the quarter closes");
    expect(await refreshOfferLearning(T0 + 3 * DAY)).toBe(1);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("asks at most once a day for one offer", async () => {
    answer(null);
    conversations(OFFER_REVISION_MIN_CONVERSATIONS);
    await refreshOfferLearning(T0);
    conversations(1);
    await refreshOfferLearning(T0 + DAY - 60_000);
    expect(complete).toHaveBeenCalledTimes(1);
    await refreshOfferLearning(T0 + DAY);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("keeps one pending per offer: a newer revision replaces the one waiting", async () => {
    conversations(OFFER_REVISION_MIN_CONVERSATIONS);
    await refreshOfferLearning(T0);
    const first = proposals()[0]!;
    // The same revision again is not a second proposal.
    conversations(1);
    await refreshOfferLearning(T0 + DAY);
    expect(proposals().map((p) => p.id)).toEqual([first.id]);

    answer({ ...revised, verify: "reopened deals, counted each month" });
    conversations(1);
    expect(await refreshOfferLearning(T0 + 2 * DAY)).toBe(1);
    expect(proposals()).toHaveLength(1);
    expect(proposals()[0]!.proposed).toMatchObject({
      verify: "reopened deals, counted each month",
    });
    expect(ledger.learning.get(first.id)).toMatchObject({
      status: "stale",
      decided: { reason: "superseded" },
    });
  });

  it("proposes nothing while learning is paused or the spend limit is reached", async () => {
    conversations(OFFER_REVISION_MIN_CONVERSATIONS);
    getReplyReviewStore().learning.setEnabled("default", false);
    expect(await refreshOfferLearning(T0)).toBe(0);
    getReplyReviewStore().learning.setEnabled("default", true);
    reserve.mockReturnValue({ granted: false, reason: "ceiling" });
    expect(await refreshOfferLearning(T0)).toBe(0);
    expect(complete).not.toHaveBeenCalled();
    expect(proposals("all")).toEqual([]);
  });

  it("stores nothing when the model call fails, and tries again a day later", async () => {
    conversations(OFFER_REVISION_MIN_CONVERSATIONS);
    complete.mockRejectedValueOnce(new Error("provider down"));
    expect(await refreshOfferLearning(T0)).toBe(0);
    expect(proposals("all")).toEqual([]);
    expect(await refreshOfferLearning(T0 + DAY)).toBe(1);
  });
});

describe("what is stored, whatever the model said", () => {
  const refused: Array<[string, unknown]> = [
    ["names an amount of money", { ...revised, work: "the same review for $400 a month" }],
    ["changes the id", { ...revised, id: "reopened-deals" }],
    ["takes another offer's id", { ...revised, id: other.id }],
    ["changes the name", { ...revised, name: "Reopened deals" }],
    ["exceeds a limit", { ...revised, problem: "deals stall ".repeat(40) }],
    ["drops a field", { ...revised, verify: "" }],
    ["equals the current body", namedOfferBody(named)],
    [
      "equals the current body but for spacing",
      { ...namedOfferBody(named), work: `  ${named.work} ` },
    ],
    ["is no change", null],
    ["is not an offer", "reword the question"],
  ];
  it.each(refused)("a proposal that %s is not stored", async (_why, body) => {
    expect(await checkedOfferRevision(loadConfig(), named, body)).toBeNull();
    answer(body);
    conversations(OFFER_REVISION_MIN_CONVERSATIONS);
    expect(await refreshOfferLearning(T0)).toBe(0);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(proposals("all")).toEqual([]);
    expect(namedOffersOf(loadConfig())).toEqual([named, other]);
  });

  it("keeps a revision a Setup save would take, as Setup would save it", async () => {
    expect(
      await checkedOfferRevision(loadConfig(), named, {
        ...revised,
        audience: "  sales leaders with a long cycle ",
        rationale: "ignored",
      }),
    ).toEqual({ ...revised, audience: "sales leaders with a long cycle" });
  });
});

describe("deciding a revision", () => {
  const pending = async () => {
    conversations(OFFER_REVISION_MIN_CONVERSATIONS);
    await refreshOfferLearning(T0);
    return proposals()[0]!;
  };
  const versions = () => namedOfferVersions(offerSetupOf(loadConfig()));

  it("approval changes the config body, and the next fit records the next version", async () => {
    const p = await pending();
    expect(versions().get(named.id)).toBe(1);
    decideLearning(ledger, p.id, "approve");
    expect(namedOffersOf(loadConfig())).toEqual([{ ...named, ...revised }, other]);
    expect(versions().get(named.id)).toBe(2);
    // The new wording starts with no conversations of its own.
    call("not_now", { objection: "Still no owner" }, { id: named.id, version: 2 });
    expect(await refreshOfferLearning(T0 + 2 * DAY)).toBe(0);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("roll back restores the earlier body, which reads as the earlier version", async () => {
    const p = await pending();
    decideLearning(ledger, p.id, "approve");
    expect(versions().get(named.id)).toBe(2);
    decideLearning(ledger, p.id, "rollback");
    expect(namedOffersOf(loadConfig())).toEqual([named, other]);
    expect(versions().get(named.id)).toBe(1);
    // The notes it was proposed from do not raise it again.
    expect(await refreshOfferLearning(T0 + 2 * DAY)).toBe(0);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("is refused after the offer was edited, and the proposal is retired", async () => {
    const p = await pending();
    const edited = { ...named, work: "review every stalled deal each month" };
    saveConfig({ ...loadConfig(), offers: [edited, other] });
    expect(() => decideLearning(ledger, p.id, "approve")).toThrow(/has changed since/);
    expect(namedOffersOf(loadConfig())[0]).toEqual(edited);
    await refreshOfferLearning(T0 + 60_000);
    expect(ledger.learning.get(p.id)?.status).toBe("stale");
    expect(() => decideLearning(ledger, p.id, "approve")).toThrow(/is stale/);
  });

  it("is refused after the offer was removed, and the proposal is retired", async () => {
    const p = await pending();
    saveConfig({ ...loadConfig(), offers: [other] });
    expect(() => decideLearning(ledger, p.id, "approve")).toThrow(/has changed since/);
    await refreshOfferLearning(T0 + 60_000);
    expect(ledger.learning.get(p.id)?.status).toBe("stale");
    expect(namedOffersOf(loadConfig())).toEqual([other]);
  });

  it("a dismissed revision does not come back from the same notes, or as the same wording", async () => {
    const p = await pending();
    decideLearning(ledger, p.id, "dismiss");
    expect(await refreshOfferLearning(T0 + 2 * DAY)).toBe(0);
    expect(complete).toHaveBeenCalledTimes(1);
    conversations(1);
    expect(await refreshOfferLearning(T0 + 3 * DAY)).toBe(0);
    expect(complete).toHaveBeenCalledTimes(2);
    // Other wording, backed by a conversation the dismissed one never read, may be raised.
    answer({ ...revised, verify: "reopened deals, counted each month" });
    conversations(1);
    expect(await refreshOfferLearning(T0 + 4 * DAY)).toBe(1);
  });

  it("expires like any proposal, and is not raised again", async () => {
    const p = await pending();
    expect(expireLearningProposals(T0 + 6 * DAY)).toBe(0);
    expect(expireLearningProposals(T0 + 8 * DAY)).toBe(1);
    expect(ledger.learning.get(p.id)).toMatchObject({
      status: "stale",
      decided: { reason: "expired" },
    });
    conversations(1);
    expect(await refreshOfferLearning(T0 + 9 * DAY)).toBe(0);
    expect(namedOffersOf(loadConfig())[0]).toEqual(named);
  });

  it("is listed with the other learnings, and by its kind", async () => {
    const p = await pending();
    const list = async (qs: string) =>
      (
        (await listLearningProposalsRoute(
          new Request(`http://x/api/learning/proposals${qs}`),
        ).json()) as { proposals: Array<{ id: string; kind: string }> }
      ).proposals.map((row) => row.id);
    expect(await list("")).toEqual([p.id]);
    expect(await list("?kind=offer")).toEqual([p.id]);
    expect(await list("?kind=icp")).toEqual([]);
  });
});
