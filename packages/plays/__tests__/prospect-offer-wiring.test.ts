import { beforeEach, describe, expect, it, vi } from "vitest";

// A play run writes the prospect offer first, opens the draft's input with
// it, and records it on the send so every later touch carries the same one.

const calls = {
  inputs: [] as string[],
  events: [] as Array<Record<string, unknown>>,
  /** The draft's body; null: a clean one that opens with the offer. */
  body: null as string | null,
  /** The workspace's `messageOpening`; undefined: unset. */
  opening: undefined as string | undefined,
  /** The workspace's named `offers`; undefined: none. */
  offers: undefined as unknown[] | undefined,
  /** The status of the queue row a run is given by `queueId`. */
  rowStatus: "pending",
};
const OFFER = {
  offer: "get every enterprise corp renewal quote out the same day it is asked for",
  steps: "drafts the quote, checks the price list and sends it for approval",
  evidence: ["renewal quotes"],
  stage: "enterprise",
  level: "researched",
  return: "renewals closed before the customer shops around, counted per renewal",
};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    loadConfig: () => ({
      llmProvider: "anthropic",
      llmModel: "test",
      founderName: "Founder",
      productOneLiner: "thing",
      productBrief: "Thing drafts quotes, checks price lists and sends them for approval.",
      pilotOffer: "a month on one team",
      productDomain: null,
      founderCredentials: null,
      productPortfolio: null,
      partners: null,
      mobileSignature: false,
      clientId: "test",
      ...(calls.opening !== undefined ? { messageOpening: calls.opening } : {}),
      ...(calls.offers ? { offers: calls.offers } : {}),
    }),
    enrichProfile: async () => ({ result: { profile: { note: "renewal quotes" } }, receiptId: 1 }),
    sendEmail: async () => ({ receiptId: 3 }),
    getCachedNewsfeed: () => null,
    getLedger: () => ({
      getQueueRow: (id: number) => ({ id, status: calls.rowStatus }),
      getCadence: () => null,
      upsertProspect: () => 1,
      recordSequenceEvent: (e: Record<string, unknown>) => {
        calls.events.push(e);
        return 1;
      },
      hasSentSequenceEvent: () => false,
      skippedCountry: () => null,
      findProspectByEmail: () => ({ id: 1 }),
      getProspectById: () => null,
      listSequenceEventsForProspectPlay: () => [],
      prospectHasFirstTouch: () => false,
      getCachedEnrichment: () => null,
      setCachedEnrichment: () => {},
      enrollCadence: () => {},
    }),
    receiptUrlForId: (id: number) => `oneshot://receipt/${id}`,
  };
});

vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: (name: string) => name,
    complete: async (input: { messages: Array<{ role: string; content: string }> }) => {
      const system = input.messages[0]?.content ?? "";
      calls.inputs.push(`${system}\n---\n${input.messages.at(-1)?.content ?? ""}`);
      return {
        content: system.startsWith("prospect-offer")
          ? JSON.stringify(OFFER)
          : JSON.stringify({
              subject: "s",
              body: calls.body ?? `I can ${OFFER.offer}. Worth it?`,
            }),
        provider: "t",
        model: "t",
      };
    },
  };
});

const { runDesignPartnerLoi } = await import("../src/design-partner-loi.ts");

const base = {
  name: "Jamie Buyer",
  email: "jamie@enterprise-corp.com",
  company: "Enterprise Corp",
  buyerType: "enterprise",
  yourEdge: "quotes the same day",
};

beforeEach(() => {
  calls.inputs = [];
  calls.events = [];
  calls.body = null;
  calls.opening = undefined;
  calls.offers = undefined;
  calls.rowStatus = "pending";
});

describe("prospect offer in a play run", () => {
  it("writes the offer, then drafts with it", async () => {
    await runDesignPartnerLoi({ dryRun: true, targets: [{ ...base }] });
    expect(calls.inputs[0]).toMatch(/^prospect-offer/);
    const draft = calls.inputs.find((i) => i.startsWith("design-partner-loi-email"))!;
    expect(draft).toContain(
      `OFFER (what you offer to do for them; the message opens with it): ${OFFER.offer}`,
    );
    expect(draft).toContain(
      "OFFER TERMS (the founder's general terms; never a price): a month on one team",
    );
    expect(draft).toContain("PRODUCT BRIEF (the only source of product claims)");
  });

  it("uses a stored offer as it stands", async () => {
    const { offerProductHash, OFFER_PROMPT_VERSION } = await import("../src/_prospect-offer.ts");
    const productHash = offerProductHash({
      productOneLiner: "thing",
      productBrief: "Thing drafts quotes, checks price lists and sends them for approval.",
      pilotOffer: "a month on one team",
    });
    const stored = {
      productHash,
      ...OFFER,
      offer: "the stored one",
      version: OFFER_PROMPT_VERSION,
      inputHash: "h",
      derivedAt: "",
    };
    await runDesignPartnerLoi({
      dryRun: true,
      targets: [{ ...base, offer: stored } as typeof base],
    });
    expect(calls.inputs.some((i) => i.startsWith("prospect-offer"))).toBe(false);
    expect(calls.inputs.find((i) => i.startsWith("design-partner-loi-email"))).toContain(
      "the stored one",
    );
  });

  it("drafts an approved row with its reviewed offer when only the named offers changed", async () => {
    const { offerProductHash, OFFER_PROMPT_VERSION } = await import("../src/_prospect-offer.ts");
    const stored = {
      productHash: offerProductHash({
        productOneLiner: "thing",
        productBrief: "Thing drafts quotes, checks price lists and sends them for approval.",
        pilotOffer: "a month on one team",
      }),
      ...OFFER,
      offer: "the stored one",
      version: OFFER_PROMPT_VERSION,
      inputHash: "h",
      derivedAt: "",
    };
    // A named offer added after the row's offer was written and reviewed.
    calls.offers = [
      { id: "quotes", name: "Quotes", problem: "p", question: "q?", work: "w", verify: "v" },
    ];
    const run = async (rowStatus: string) => {
      calls.inputs = [];
      calls.rowStatus = rowStatus;
      // As the drain runs a play: with the id of the row being sent.
      const asDrain = { dryRun: true, targets: [{ ...base, offer: stored }], queueId: 9 };
      await runDesignPartnerLoi(asDrain);
      return calls.inputs.some((i) => i.startsWith("prospect-offer"));
    };
    expect(await run("approved")).toBe(false);
    expect(calls.inputs.find((i) => i.startsWith("design-partner-loi-email"))).toContain(
      "the stored one",
    );
    // Still in review, the offer is written again for the draft.
    expect(await run("pending")).toBe(true);
  });

  it("holds an approved row whose writer skip predates a named-offer change, without asking again", async () => {
    const { offerProductHash, OFFER_PROMPT_VERSION } = await import("../src/_prospect-offer.ts");
    const offerSkip = {
      why: "nothing in the research supports an offer",
      version: OFFER_PROMPT_VERSION,
      inputHash: "h",
      productHash: offerProductHash({
        productOneLiner: "thing",
        productBrief: "Thing drafts quotes, checks price lists and sends them for approval.",
        pilotOffer: "a month on one team",
      }),
      skippedAt: "2026-12-01T00:00:00.000Z",
    };
    calls.offers = [
      { id: "quotes", name: "Quotes", problem: "p", question: "q?", work: "w", verify: "v" },
    ];
    const run = async (rowStatus: string) => {
      calls.inputs = [];
      calls.rowStatus = rowStatus;
      const asDrain = { dryRun: true, targets: [{ ...base, offerSkip }], queueId: 9 };
      const out = await runDesignPartnerLoi(asDrain);
      return {
        asked: calls.inputs.some((i) => i.startsWith("prospect-offer")),
        flags: out.drafted[0]!.flags,
      };
    };
    // Approved: no writer call, and the draft is held for want of an offer.
    expect(await run("approved")).toEqual({ asked: false, flags: ["no-offer"] });
    // Still in review, the writer is asked again.
    expect((await run("pending")).asked).toBe(true);
  });

  it("records the offer on the first send", async () => {
    await runDesignPartnerLoi({ dryRun: false, targets: [{ ...base }] });
    const step0 =
      calls.events.find((e) => e["stepIndex"] === 0 || e["step_index"] === 0) ?? calls.events[0];
    expect(JSON.stringify(step0)).toContain(OFFER.offer);
  });

  it("writes a stored weak offer again before the draft, and sends one the founder approved", async () => {
    const { offerProductHash, OFFER_PROMPT_VERSION } = await import("../src/_prospect-offer.ts");
    const weak = {
      productHash: offerProductHash({
        productOneLiner: "thing",
        productBrief: "Thing drafts quotes, checks price lists and sends them for approval.",
        pilotOffer: "a month on one team",
      }),
      ...OFFER,
      offer: "the weak one",
      relevance: "weak",
      version: OFFER_PROMPT_VERSION,
      inputHash: "h",
      derivedAt: "",
    };
    const rewritten = await runDesignPartnerLoi({
      dryRun: false,
      targets: [{ ...base, offer: weak } as typeof base],
    });
    // Never drafted from: the writer was asked again and the draft opens on its offer.
    expect(calls.inputs.some((i) => i.startsWith("prospect-offer\n"))).toBe(true);
    const draft = calls.inputs.find((i) => i.startsWith("design-partner-loi-email"))!;
    expect(draft).toContain(`: ${OFFER.offer}`);
    expect(draft).not.toContain("the weak one");
    expect(rewritten.drafted[0]).toMatchObject({ sent: true, offer: { offer: OFFER.offer } });

    calls.inputs = [];
    const approvedOffer = { ...weak, weakApprovedAt: "2026-10-19T00:00:00Z" };
    const approved = await runDesignPartnerLoi({
      dryRun: false,
      targets: [{ ...base, offer: approvedOffer } as typeof base],
    });
    expect(calls.inputs.some((i) => i.startsWith("prospect-offer\n"))).toBe(false);
    expect(approved.drafted[0]).toMatchObject({
      sent: true,
      flags: [],
      offer: { offer: "the weak one" },
    });
  });
});

describe("messageOpening on the first email", () => {
  const draftInput = () => calls.inputs.find((i) => i.startsWith("design-partner-loi-email"))!;
  const problemFirst = `I'd bet renewal quotes wait days for someone to price them.\n\nI can ${OFFER.offer}. Worth it?`;

  it("unset or offer: the input carries no OPENING line, the same input either way", async () => {
    await runDesignPartnerLoi({ dryRun: true, targets: [{ ...base }] });
    const unset = draftInput();
    expect(unset).not.toContain("OPENING:");
    calls.inputs = [];
    calls.opening = "offer";
    await runDesignPartnerLoi({ dryRun: true, targets: [{ ...base }] });
    expect(draftInput()).toBe(unset);
  });

  it("problem: the input carries OPENING: problem after the offer, and a problem line first is not flagged", async () => {
    calls.opening = "problem";
    calls.body = problemFirst;
    const out = await runDesignPartnerLoi({ dryRun: true, targets: [{ ...base }] });
    expect(draftInput()).toMatch(/^OFFER \(what you offer[^\n]*\n(?:.*\n)*?OPENING: problem$/m);
    expect(out.drafted[0]?.flags ?? []).not.toContain("opens-without-offer");
  });

  it("mixed: the input asks for the shape assigned to each prospect", async () => {
    calls.opening = "mixed";
    const { openingLine, openingShapeFor } = await import("../src/_opening.ts");
    const seen = new Set<string>();
    for (let i = 0; i < 8; i++) {
      calls.inputs = [];
      const email = `jamie${i}@enterprise-corp.com`;
      await runDesignPartnerLoi({ dryRun: true, targets: [{ ...base, email }] });
      const expected = openingLine(
        openingShapeFor({ messageOpening: "mixed", productBrief: "no numbers" }, email, 0),
      );
      const found = draftInput().match(/^OPENING: \w+$/m)?.[0] ?? null;
      expect(found).toBe(expected);
      seen.add(String(found));
    }
    expect(seen.size).toBeGreaterThan(1);
  });

  it("unset: the same problem line first is flagged opens-without-offer", async () => {
    calls.body = problemFirst;
    const out = await runDesignPartnerLoi({ dryRun: true, targets: [{ ...base }] });
    expect(out.drafted[0]?.flags ?? []).toContain("opens-without-offer");
  });
});
