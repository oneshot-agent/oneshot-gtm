import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "../../../packages/core/src/ledger.ts";

// POST /api/queue/:id/offer: the founder's own offer is saved as theirs;
// a fresh one comes from the row's research; only live rows change.

const state = vi.hoisted(() => ({
  row: null as null | Record<string, unknown>,
  patched: [] as Array<{ id: number; patch: Record<string, unknown>; expect?: unknown }>,
  /** Writes whose compare-and-set held: what actually landed. */
  written: [] as Array<{ id: number; patch: Record<string, unknown> }>,
  /** The payload as the ledger holds it at write time; null: the row as read. */
  dbPayload: null as null | Record<string, unknown>,
  live: true,
  derived: null as null | Record<string, unknown>,
  /** The fresh set's candidates; null: `derived` and a second one. */
  derivedCandidates: null as null | Array<Record<string, unknown>>,
  /** The writer declines with this skip (wins over `derived`). */
  skipped: null as null | Record<string, unknown>,
  brief: "Acme books crews into open slots.",
  /** What each fresh set was asked for. */
  deriveInputs: [] as Array<Record<string, unknown>>,
  /** A real ledger the route reads and writes instead of the fake below. */
  real: null as null | object,
}));

vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  loadConfig: () => ({ productBrief: state.brief }),
  getLedger: () =>
    state.real ?? {
      getQueueRow: () => state.row,
      getTrigger: () => null,
      patchLiveQueuePayload: (input: {
        id: number;
        patch: Record<string, unknown>;
        expect?: Array<{ path: string; value: string | null }>;
      }) => {
        state.patched.push(input);
        const db =
          state.dbPayload ??
          (JSON.parse(String(state.row?.["payload_json"] ?? "{}")) as Record<string, unknown>);
        // The guard as the ledger checks it: `$.a.b` must still hold the value (null: absent).
        const holds = (input.expect ?? []).every(
          (g) =>
            (g.path
              .slice(2)
              .split(".")
              .reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], db) ??
              null) === g.value,
        );
        if (!state.live || !holds) return false;
        state.written.push(input);
        return true;
      },
    },
}));
vi.mock("@oneshot-gtm/plays", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays")),
  deriveOfferSet: async (input: Record<string, unknown>) => {
    state.deriveInputs.push(input);
    if (state.skipped) return { skipped: state.skipped };
    return state.derived
      ? {
          offer: state.derived,
          candidates: state.derivedCandidates ?? [state.derived, { offer: "second" }],
        }
      : null;
  },
  // Angles are written for whichever offer becomes active.
  withOfferAngles: async (offer: Record<string, unknown>) => ({ ...offer, angles: ["why"] }),
}));

const { queueOfferRoute } = await import("../src/api/queue-offer.ts");
const { offerProductHash } = await import("@oneshot-gtm/plays");

/** `offerProductHash` of a workspace whose only product config is this brief (as `loadConfig` here). */
function briefHash(brief: string): string {
  return offerProductHash({ productBrief: brief } as Parameters<typeof offerProductHash>[0]);
}

function post(body: unknown): Request {
  return new Request("http://x/api/queue/5/offer", { method: "POST", body: JSON.stringify(body) });
}

beforeEach(() => {
  state.row = {
    id: 5,
    play_name: "show-hn",
    status: "approved",
    source: "show-hn",
    payload_json: JSON.stringify({
      name: "Dana",
      offer: {
        offer: "old",
        steps: "a, b",
        evidence: ["e"],
        stage: "startup",
        level: "researched",
      },
    }),
  };
  state.patched = [];
  state.written = [];
  state.dbPayload = null;
  state.live = true;
  state.derived = null;
  state.derivedCandidates = null;
  state.skipped = null;
  state.brief = "Acme books crews into open slots.";
  state.deriveInputs = [];
});

describe("queueOfferRoute", () => {
  it("saves the founder's offer as theirs, without the old offer's reasoning", async () => {
    const res = await queueOfferRoute(
      post({ offer: "  new offer  ", return: " cash collected " }),
      { id: "5" },
    );
    expect(res.status).toBe(200);
    const offer = state.patched[0]!.patch["offer"] as Record<string, unknown>;
    expect(offer).toMatchObject({
      offer: "new offer",
      steps: "",
      evidence: [],
      return: "cash collected",
      angles: ["why"],
      editedBy: "founder",
    });
  });

  it("refuses a founder's offer when there is no product brief", async () => {
    state.brief = "";
    expect((await queueOfferRoute(post({ offer: "x" }), { id: "5" })).status).toBe(422);
    expect(state.patched).toHaveLength(0);
  });

  it("refuses a body that is not a JSON object", async () => {
    expect((await queueOfferRoute(post(null), { id: "5" })).status).toBe(400);
  });

  it("writes a fresh one on regenerate", async () => {
    state.derived = { offer: "fresh", steps: "x, y" };
    const res = await queueOfferRoute(post({ regenerate: true }), { id: "5" });
    expect(res.status).toBe(200);
    // The old offer's keys the new one lacks are deleted, not merged onto it.
    expect(state.patched[0]!.patch["offer"]).toEqual({
      ...state.derived,
      evidence: null,
      stage: null,
      level: null,
    });
    expect(state.patched[0]!.patch["offerCandidates"]).toEqual([
      state.derived,
      { offer: "second" },
    ]);
  });

  it("New offers keeps the row's strong offers after the new ones, dropping weak and stale ones", async () => {
    const { OFFER_PROMPT_VERSION } = await import("@oneshot-gtm/plays");
    const offer = (text: string, extra: Record<string, unknown> = {}) => ({
      offer: text,
      steps: "books jobs, texts customers",
      evidence: [],
      stage: "startup",
      level: "researched",
      version: OFFER_PROMPT_VERSION,
      relevance: "relevant",
      productHash: briefHash(state.brief),
      ...extra,
    });
    const strongActive = offer("refill the depot's cancelled slots");
    const strongOther = offer("book the boiler renewals before they lapse");
    const weak = offer("tidy the depot's spreadsheets", { relevance: "weak" });
    const stale = offer("an offer from an old prompt", { version: "offer-v1" });
    state.row = {
      ...state.row!,
      payload_json: JSON.stringify({
        name: "Dana",
        offer: strongActive,
        offerCandidates: [strongActive, weak, strongOther, stale],
      }),
    };
    const lead = offer("win back customers whose jobs were cancelled");
    const next = offer("fill the empty friday afternoons");
    state.derived = lead;
    state.derivedCandidates = [lead, next];
    const res = await queueOfferRoute(post({ regenerate: true }), { id: "5" });
    expect(res.status).toBe(200);
    const patch = state.patched[0]!.patch;
    expect((patch["offer"] as Record<string, unknown>)["offer"]).toBe(lead.offer);
    expect((patch["offerCandidates"] as Array<{ offer: string }>).map((o) => o.offer)).toEqual([
      lead.offer,
      next.offer,
      strongActive.offer,
      strongOther.offer,
    ]);
    const body = (await res.json()) as { candidates: Array<{ offer: string }> };
    expect(body.candidates).toHaveLength(4);
  });

  it("New offers keeps at most five, the new ones first", async () => {
    const { OFFER_PROMPT_VERSION } = await import("@oneshot-gtm/plays");
    const offer = (text: string) => ({
      offer: text,
      steps: "books jobs",
      evidence: [],
      stage: "startup",
      level: "researched",
      version: OFFER_PROMPT_VERSION,
      relevance: "relevant",
      productHash: briefHash(state.brief),
    });
    const old = ["old one", "old two", "old three"].map(offer);
    state.row = {
      ...state.row!,
      payload_json: JSON.stringify({ name: "Dana", offer: old[0], offerCandidates: old }),
    };
    const fresh = ["new one", "new two", "new three"].map(offer);
    state.derived = fresh[0]!;
    state.derivedCandidates = fresh;
    await queueOfferRoute(post({ regenerate: true }), { id: "5" });
    const kept = state.patched[0]!.patch["offerCandidates"] as Array<{ offer: string }>;
    expect(kept.map((o) => o.offer)).toEqual([
      "new one",
      "new two",
      "new three",
      "old one",
      "old two",
    ]);
  });

  it("New offers keeps the founder's own offer when five new ones pass", async () => {
    const { OFFER_PROMPT_VERSION } = await import("@oneshot-gtm/plays");
    const offer = (text: string) => ({
      offer: text,
      steps: "books jobs",
      evidence: [],
      stage: "startup",
      level: "researched",
      version: OFFER_PROMPT_VERSION,
      relevance: "relevant",
      productHash: briefHash(state.brief),
    });
    const mine = {
      offer: "call every customer the depot lost in march",
      steps: "",
      editedBy: "founder",
      version: "offer-v4",
    };
    state.row = {
      ...state.row!,
      payload_json: JSON.stringify({ name: "Dana", offer: mine, offerCandidates: [mine] }),
    };
    const fresh = ["new one", "new two", "new three", "new four", "new five"].map(offer);
    state.derived = fresh[0]!;
    state.derivedCandidates = fresh;
    expect((await queueOfferRoute(post({ regenerate: true }), { id: "5" })).status).toBe(200);
    const kept = state.patched[0]!.patch["offerCandidates"] as Array<{ offer: string }>;
    expect(kept.map((o) => o.offer)).toEqual([
      "new one",
      "new two",
      "new three",
      "new four",
      mine.offer,
    ]);
  });

  it("New offers drops an old passing offer written from another product brief", async () => {
    const { OFFER_PROMPT_VERSION } = await import("@oneshot-gtm/plays");
    const offer = (text: string, brief: string) => ({
      offer: text,
      steps: "books jobs",
      evidence: [],
      stage: "startup",
      level: "researched",
      version: OFFER_PROMPT_VERSION,
      relevance: "relevant",
      productHash: briefHash(brief),
    });
    const before = offer("refill the cancelled slots", "Acme used to sell route maps.");
    const today = offer("book the boiler renewals", state.brief);
    state.row = {
      ...state.row!,
      payload_json: JSON.stringify({
        name: "Dana",
        offer: before,
        offerCandidates: [before, today],
      }),
    };
    const lead = offer("fill the empty friday afternoons", state.brief);
    state.derived = lead;
    state.derivedCandidates = [lead];
    await queueOfferRoute(post({ regenerate: true }), { id: "5" });
    const kept = state.patched[0]!.patch["offerCandidates"] as Array<{ offer: string }>;
    expect(kept.map((o) => o.offer)).toEqual([lead.offer, today.offer]);
  });

  it("asks for jobs other than the ones on screen, and lets a weak set read the firm first", async () => {
    const { CLICK_RESEARCH_WAIT_MS } = await import("@oneshot-gtm/find");
    const payload = JSON.parse(String(state.row!["payload_json"])) as Record<string, unknown>;
    state.row!["payload_json"] = JSON.stringify({
      ...payload,
      offerCandidates: [payload["offer"], { offer: "other", steps: "c, d" }],
    });
    state.derived = { offer: "fresh", steps: "x, y" };
    expect((await queueOfferRoute(post({ regenerate: true }), { id: "5" })).status).toBe(200);
    expect(state.deriveInputs[0]).toMatchObject({
      avoid: ["old", "other"],
      research: { queueRowId: 5, source: "show-hn", waitMs: CLICK_RESEARCH_WAIT_MS },
    });
  });

  it("keeps a writer skip on the row and answers 422 with its why, deleting a stale offer", async () => {
    state.skipped = {
      why: "They left the firm in October",
      version: "offer-v4",
      inputHash: "h",
      productHash: "p",
      skippedAt: "2026-10-22T00:00:00.000Z",
    };
    const res = await queueOfferRoute(post({ regenerate: true }), { id: "5" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["error"]).toBe("No offer: They left the firm in October");
    expect(body["offerSkip"]).toEqual(state.skipped);
    // The row's offer predates today's prompt: it goes, and the row is held no-offer.
    expect(state.written).toEqual([
      {
        id: 5,
        patch: { offerSkip: state.skipped, offer: null, offerCandidates: null },
        discardDraftOnOfferChange: true,
      },
    ]);
  });

  it("a skip after New offers leaves an offer that stands: the founder's own", async () => {
    state.skipped = {
      why: "no offer passed the relevance check after 3 rewrites",
      version: "offer-v9",
      inputHash: "h",
      productHash: "p",
      skippedAt: "2026-10-29T00:00:00.000Z",
    };
    state.row = {
      ...state.row!,
      payload_json: JSON.stringify({
        name: "Dana",
        offer: { offer: "mine", steps: "", editedBy: "founder", version: "offer-v4" },
      }),
    };
    const res = await queueOfferRoute(post({ regenerate: true }), { id: "5" });
    expect(res.status).toBe(422);
    expect(state.written).toEqual([
      { id: 5, patch: { offerSkip: state.skipped }, discardDraftOnOfferChange: true },
    ]);
  });

  it("drops a stored skip when the founder writes the offer", async () => {
    await queueOfferRoute(post({ offer: "new offer" }), { id: "5" });
    expect(state.patched[0]!.patch["offerSkip"]).toBeNull();
  });

  it("makes another of the row's offers active, with its angles", async () => {
    const first = { offer: "first", steps: "a, b", angles: ["one"] };
    const second = { offer: "second", steps: "c, d", return: "cash collected" };
    state.row = {
      ...state.row!,
      payload_json: JSON.stringify({
        name: "Dana",
        offer: first,
        offerCandidates: [first, second],
      }),
    };
    const res = await queueOfferRoute(post({ select: 1 }), { id: "5" });
    expect(res.status).toBe(200);
    expect(state.patched[0]!.patch["offer"]).toEqual({ ...second, angles: ["why"] });
    expect(state.patched[0]!.patch["offerCandidates"]).toEqual([
      first,
      { ...second, angles: ["why"] },
    ]);
    expect((await queueOfferRoute(post({ select: 7 }), { id: "5" })).status).toBe(400);
  });

  it("says so when no offer can be written", async () => {
    const res = await queueOfferRoute(post({ regenerate: true }), { id: "5" });
    expect(res.status).toBe(422);
    expect(state.patched).toHaveLength(0);
  });

  it("refuses an empty offer and a play that makes no offer", async () => {
    expect((await queueOfferRoute(post({ offer: " " }), { id: "5" })).status).toBe(400);
    state.row = { ...state.row!, play_name: "pmf-survey" };
    expect((await queueOfferRoute(post({ offer: "x" }), { id: "5" })).status).toBe(400);
  });

  it("leaves a row that is no longer live", async () => {
    state.live = false;
    expect((await queueOfferRoute(post({ offer: "x" }), { id: "5" })).status).toBe(409);
  });

  describe("approveWeak", () => {
    const weak = {
      offer: "old",
      steps: "a, b",
      evidence: [],
      stage: "startup",
      level: "researched",
      relevance: "weak",
    };
    beforeEach(() => {
      state.row = {
        ...state.row!,
        payload_json: JSON.stringify({ name: "Dana", offer: weak, offerCandidates: [weak] }),
      };
    });

    it("stamps the approval on the active offer only", async () => {
      const res = await queueOfferRoute(post({ approveWeak: true }), { id: "5" });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { offer: Record<string, unknown> };
      expect(body.offer).toMatchObject({ ...weak, weakApprovedAt: expect.any(String) });
      expect(state.written).toEqual([
        expect.objectContaining({
          id: 5,
          patch: { offer: { weakApprovedAt: body.offer["weakApprovedAt"] } },
        }),
      ]);
    });

    it("approves nothing when another offer became active after it was read", async () => {
      const other = { ...weak, offer: "a different weak offer", derivedAt: "later" };
      state.dbPayload = { name: "Dana", offer: other, offerCandidates: [weak, other] };
      const res = await queueOfferRoute(post({ approveWeak: true }), { id: "5" });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain("its offer changed");
      expect(state.written).toHaveLength(0);
    });

    it("refuses an offer that is not rated weak, or is the founder's", async () => {
      for (const offer of [
        { ...weak, relevance: "relevant" },
        { ...weak, editedBy: "founder" },
      ]) {
        state.row = { ...state.row!, payload_json: JSON.stringify({ offer }) };
        expect((await queueOfferRoute(post({ approveWeak: true }), { id: "5" })).status).toBe(400);
      }
      expect(state.patched).toHaveLength(0);
    });

    it("refuses a row that is no longer live", async () => {
      state.live = false;
      expect((await queueOfferRoute(post({ approveWeak: true }), { id: "5" })).status).toBe(409);
    });
  });
});

describe("queueOfferRoute: the stored draft", () => {
  let ledger: Ledger;
  const first = { offer: "old", steps: "a, b", evidence: [], stage: "startup", level: "role" };
  const second = { offer: "other", steps: "c, d", evidence: [], stage: "startup", level: "role" };
  const weak = { ...first, relevance: "weak", derivedAt: "t", inputHash: "h" };

  beforeEach(() => {
    ledger = new Ledger(":memory:");
    state.real = ledger;
  });
  afterEach(() => {
    state.real = null;
    ledger.close();
  });

  /** A row with a stored draft written for `offer`. */
  function drafted(offer: Record<string, unknown>, status?: "approved"): number {
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Dana", email: "dana@acme.test", offer, offerCandidates: [offer, second] },
      dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
      source: "find:show-hn",
    })!;
    if (status) ledger.setQueueStatus({ id, status });
    ledger.setQueueDraft({
      id,
      draft: {
        subject: "s",
        body: "about the old offer",
        flags: [],
        sent: false,
        receiptIds: [],
        dryRun: true,
      },
    });
    return id;
  }
  const change = (id: number, body: unknown) => queueOfferRoute(post(body), { id: String(id) });
  const draftOf = (id: number) => ledger.getQueueRow(id)!.last_draft_json;

  it("drops the draft written for the old offer when another is picked, written or regenerated", async () => {
    state.derived = { offer: "fresh", steps: "x, y" };
    for (const body of [{ select: 1 }, { offer: "my own offer" }, { regenerate: true }]) {
      const id = drafted(first);
      expect((await change(id, body)).status).toBe(200);
      expect(draftOf(id)).toBeNull();
      expect(ledger.draftVersionsFor({ queueId: id })).toMatchObject([
        { outcome: "discarded", discard_reason: "redraft" },
      ]);
    }
  });

  it("drops it when the writer declines and the row's stale offer goes with it", async () => {
    state.skipped = {
      why: "They left the firm",
      version: "offer-v4",
      inputHash: "h",
      productHash: "p",
      skippedAt: "2026-10-22T00:00:00.000Z",
    };
    const id = drafted(first);
    expect((await change(id, { regenerate: true })).status).toBe(422);
    expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).not.toHaveProperty("offer");
    expect(draftOf(id)).toBeNull();
  });

  it("keeps the draft when the offer it restates is unchanged", async () => {
    // Picking the offer already active, and approving a weak one: same text, steps and return.
    const same = drafted(first);
    expect((await change(same, { select: 0 })).status).toBe(200);
    expect(draftOf(same)).not.toBeNull();
    const approved = drafted(weak);
    expect((await change(approved, { approveWeak: true })).status).toBe(200);
    expect(draftOf(approved)).toContain("about the old offer");
    expect(ledger.draftVersionsFor({ queueId: approved }).map((v) => v.outcome)).toEqual(["open"]);
  });

  it("keeps an approved hand-sent row's draft for Mark sent alone, with the offer key the draft carries", async () => {
    const { markSentRoute, sendDraftRoute, toView } = await import("../src/api/queue.ts");
    const draft = { subject: "s", flags: [], sent: false, receiptIds: [], dryRun: true };
    const onX = (handle: string, status?: "approved", bound: { offerKey?: string } = {}) => {
      const id = ledger.enqueueTarget({
        playName: "show-hn",
        channel: "x",
        payload: { name: "Dana", handle, offer: first, offerCandidates: [first, second] },
        dedupeKey: `x:${handle}`,
        source: "find:show-hn",
      })!;
      if (status) ledger.setQueueStatus({ id, status });
      ledger.setQueueDraft({ id, draft: { ...draft, ...bound, body: "about the old offer" } });
      return id;
    };
    const sentAs = async (id: number) => {
      expect((await markSentRoute(post({}), { id: String(id) })).status).toBe(200);
      const sent = ledger.getQueueRow(id)!;
      expect(sent.status).toBe("sent");
      const [event] = ledger.listSequenceEventsForProspect(sent.prospect_id!);
      return JSON.parse(event!.metadata_json!) as Record<string, unknown>;
    };
    // A draft that names the offer it was written from: not the row's offer at any later time.
    const key = "0123456789abcdef";
    expect(key).not.toBe(ledger.offerVersionKey(first));
    const id = onX("dana_lee", "approved", { offerKey: key });
    expect(ledger.getQueueRow(id)!.channel).toBe("x");
    // The founder copied and sent it; the offer is changed before they press Mark sent.
    expect((await change(id, { select: 1 })).status).toBe(200);
    const stamped = { body: "about the old offer", offerChanged: { offerKey: key } };
    expect(JSON.parse(draftOf(id)!)).toMatchObject(stamped);
    expect(ledger.draftVersionsFor({ queueId: id }).map((v) => v.outcome)).toEqual(["open"]);
    // Not the current draft: the view marks it, and nothing sends it.
    expect(toView(ledger.getQueueRow(id)!).lastDraft).toMatchObject(stamped);
    expect((await sendDraftRoute(post({}), { id: String(id) })).status).toBe(400);
    // Changed a second time: still the draft's own key.
    expect((await change(id, { offer: "my own offer" })).status).toBe(200);
    expect(JSON.parse(draftOf(id)!).offerChanged).toEqual({ offerKey: key });
    expect(await sentAs(id)).toMatchObject({
      body: "about the old offer",
      offerKey: key,
      manual: true,
    });
    expect(ledger.draftVersionsFor({ queueId: id }).map((v) => v.outcome)).toEqual(["sent"]);

    // A draft that names none (written before drafts named one): the change
    // is stamped without a key, and Mark sent records no offer for it.
    const unbound = onX("kim_oh", "approved");
    expect((await change(unbound, { select: 1 })).status).toBe(200);
    expect(JSON.parse(draftOf(unbound)!).offerChanged).toEqual({});
    expect(toView(ledger.getQueueRow(unbound)!).lastDraft!.offerChanged).toEqual({});
    const recorded = await sentAs(unbound);
    expect(recorded).toMatchObject({ body: "about the old offer", manual: true });
    expect(recorded).not.toHaveProperty("offerKey");

    // Regenerate is the other way forward: the new draft is the current one.
    const redone = onX("lee_park", "approved");
    expect((await change(redone, { select: 1 })).status).toBe(200);
    ledger.setQueueDraft({
      id: redone,
      draft: { ...draft, body: "about the other offer" },
      discardReason: "regenerate",
    });
    expect(JSON.parse(draftOf(redone)!)).not.toHaveProperty("offerChanged");
    // Not approved: it was never offered to copy, so it is dropped as on any row.
    const pending = onX("sam_roe");
    expect((await change(pending, { select: 1 })).status).toBe(200);
    expect(draftOf(pending)).toBeNull();
  });

  it("keeps an approved LinkedIn row's reviewed note, marked, and never sends it for the new offer", async () => {
    const { sendDraftRoute, toView } = await import("../src/api/queue.ts");
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      channel: "linkedin",
      payload: {
        name: "Dana",
        linkedinUrl: "https://www.linkedin.com/in/dana-lee",
        offer: first,
        offerCandidates: [first, second],
      },
      dedupeKey: "li:dana-lee",
      source: "find:show-hn",
    })!;
    ledger.setQueueStatus({ id, status: "approved" });
    ledger.setQueueDraft({
      id,
      draft: {
        subject: "LinkedIn invite",
        body: "about the old offer",
        flags: [],
        sent: false,
        receiptIds: [],
        dryRun: true,
      },
    });
    expect((await change(id, { select: 1 })).status).toBe(200);
    const row = ledger.getQueueRow(id)!;
    expect(row).toMatchObject({ channel: "linkedin", status: "approved" });
    const kept = { body: "about the old offer", offerChanged: {} };
    expect(JSON.parse(row.last_draft_json!)).toMatchObject(kept);
    expect(toView(row).lastDraft).toMatchObject(kept);
    const sent = await sendDraftRoute(post({}), { id: String(id) });
    expect(sent.status).toBe(409);
    expect(await sent.json()).toEqual({
      error: "the offer changed after this draft was written; regenerate it before sending",
    });
    expect(ledger.getQueueRow(id)!.status).toBe("approved");
  });

  it("an approved row keeps its approval and has no draft left to send as reviewed", async () => {
    const id = drafted(first, "approved");
    expect((await change(id, { select: 1 })).status).toBe(200);
    const row = ledger.getQueueRow(id)!;
    expect(row.status).toBe("approved");
    expect(row.last_draft_json).toBeNull();
    expect((JSON.parse(row.payload_json) as { offer: { offer: string } }).offer.offer).toBe(
      "other",
    );
  });
});
