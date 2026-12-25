import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Named offers and approved terms: each prospect's offer is fitted from one
// named offer, keeps what is assumed apart from what the research shows, and
// the passing ones are ordered by the judge's scores. With neither set,
// nothing about an offer changes.

const llm = {
  replies: [] as string[],
  inputs: [] as string[],
  judge: [] as string[],
  judgeInputs: [] as string[],
  /** Every prompt read: its name and the options it was read with. */
  prompts: [] as Array<[name: string, options: unknown]>,
  /** The output room each writer call asked for. */
  maxTokens: [] as Array<number | undefined>,
};
const cfg: Record<string, unknown> & { productBrief: string; productOneLiner: string } = {
  founderName: "Founder",
  productOneLiner: "Acme brings quiet deals back into pipeline",
  productBrief:
    "Acme reads deals that went quiet, checks which accounts changed since, drafts the re-opening note and books the follow-up call.",
  pilotOffer: "a pilot on one agreed batch",
  llmModel: "main/writer",
};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return { ...actual, loadConfig: () => cfg, logEvent: () => {}, getCachedNewsfeed: () => null };
});

vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: (name: string, options?: unknown) => {
      llm.prompts.push([name, options]);
      return name;
    },
    complete: async (input: {
      messages: Array<{ role: string; content: string }>;
      maxTokens?: number;
    }) => {
      if (input.messages[0]?.content === "prospect-offer-judge") {
        llm.judgeInputs.push(input.messages.at(-1)?.content ?? "");
        return { content: llm.judge.shift() ?? "{}", provider: "t", model: "t", costUsd: 0.001 };
      }
      llm.inputs.push(input.messages.at(-1)?.content ?? "");
      llm.maxTokens.push(input.maxTokens);
      return {
        content: llm.replies.shift() ?? "{}",
        provider: "t",
        model: "main/writer",
        costUsd: 0.002,
      };
    },
  };
});

const {
  deriveOffers,
  ensureOfferSet,
  lintOffer,
  mergeKeptOffers,
  offerProductHash,
  offerResearchText,
  offerSetForDraft,
  offerSetupCurrent,
  offerSetupHash,
  offerSkipIsCurrent,
  offerSkipPatch,
  offerInputHash,
  rankByScores,
  OFFER_PROMPT_VERSION,
} = await import("../src/_prospect-offer.ts");
const { getLedger } = await import("@oneshot-gtm/core");

const target = {
  name: "Mira Solberg",
  company: "Harrow Fleet Leasing",
  title: "VP Sales",
  email: "mira@harrowfleet.example",
  signal: "paused the quarterly closed-lost review after moving CRM in March",
  note: "about 140 closed-lost deals a year",
};
const research = offerResearchText(target);

const NAMED = {
  id: "stalled-deals",
  name: "Stalled deals",
  problem: "deals that went quiet for timing are never picked up again",
  question: "when a deal stalls on timing, who goes back to it six months later?",
  work: "review an agreed batch of stalled deals and reopen the ones whose timing changed",
  verify: "reopened deals, counted against a definition agreed before the start",
  audience: "sales leaders with a pipeline older than a year",
};
const PILOT = "A four-week pilot on one agreed batch at $2,000.";
const TERMS = [PILOT, "Month to month after the pilot, cancel any time."];

const plain = {
  offer: "reopen the closed-lost deals parked since the march crm move",
  steps:
    "reads deals that went quiet, checks which accounts changed since and drafts the re-opening note",
  evidence: ["paused the quarterly closed-lost review after moving CRM in March"],
  stage: "established company",
  level: "researched",
  return: "reopened deals back in pipeline, counted per deal that books a follow-up call",
};
const fitted = {
  ...plain,
  named: "stalled-deals",
  value: "could bring back deals lost to timing since the review stopped",
  stall: "the quarterly review may have lapsed with the crm move",
  verify: "reopened deals counted against a definition agreed before the start",
  terms: "a four-week pilot  on one agreed batch at $2,000",
  hypotheses: [
    "nobody owns closed-lost deals once the quarter ends",
    "closed-lost records survived the crm move",
  ],
};
const second = {
  ...fitted,
  offer: "book follow-up calls with the accounts that changed owner since their deal closed lost",
  evidence: ["about 140 closed-lost deals a year"],
  return: "follow-up calls booked with changed accounts, counted for each call held",
  terms: "",
};
const third = {
  ...fitted,
  offer: "work the year's closed-lost list down to the deals worth a second conversation",
  evidence: ["about 140 closed-lost deals a year"],
  return: "deals moved back to an open stage, counted per deal with a next step",
};

type Score = [value: number, stall: number, delivery: number, verify: number, terms: number];
const scored = (rows: Array<[label: string, scores: Score | null]>): string =>
  JSON.stringify({
    judgements: rows.map(([label, s], i) => ({
      offer: i + 1,
      label,
      why: "ok",
      ...(s
        ? { scores: { value: s[0], stall: s[1], delivery: s[2], verify: s[3], terms: s[4] } }
        : {}),
    })),
  });

/** Scores that total `total`, on one line. */
const totalOf = (total: number) => ({ value: total, stall: 0, delivery: 0, verify: 0, terms: 0 });

/** A decisions-engine answer: one choice per offer. */
const decisions = (choices: string[]): Response =>
  new Response(
    JSON.stringify({
      model: "test/decisions-model",
      answers: Object.fromEntries(
        choices.map((choice, i) => [
          `offer_${i + 1}`,
          { type: "choice", choice, confidence: 0.9, probabilities: { [choice]: 0.9 } },
        ]),
      ),
      usage: { cost: 0.001 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

beforeEach(() => {
  llm.replies = [];
  llm.inputs = [];
  llm.judge = [];
  llm.judgeInputs = [];
  llm.prompts = [];
  llm.maxTokens = [];
  delete cfg["offers"];
  delete cfg["approvedTerms"];
  delete cfg["offerJudge"];
  delete process.env["OPENROUTER_API_KEY"];
});

describe("with no named offers and no approved terms, nothing changes", () => {
  it("the writer and judge prompts are the offer-v10 text, byte for byte", async () => {
    const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
    const sha = (name: string): string =>
      createHash("sha256").update(actual.loadPrompt(name)).digest("hex");
    // The text both prompts had before named offers. An edit to either bumps
    // OFFER_PROMPT_VERSION, and these two with it.
    expect(OFFER_PROMPT_VERSION).toBe("offer-v10");
    expect(sha("prospect-offer")).toBe(
      "0300285603af905778c9da5144087f93aa8dd4bf8d91333369b34362937c854b",
    );
    expect(sha("prospect-offer-judge")).toBe(
      "5ffbcb04cfa6938622de3412f04994a71c5067186bc3a26ebe88abf3fceaf091",
    );
  });

  it("the writer's message, the judge's, the parsed offer and the stored one are as before", async () => {
    // A reply that carries the new fields anyway: none of them is read.
    llm.replies = [JSON.stringify({ offers: [fitted] })];
    llm.judge = [scored([["relevant", [2, 2, 2, 2, 2]]])];
    const { offers } = await deriveOffers({ target, playName: "new-business" });
    expect(llm.prompts).toEqual([
      ["prospect-offer", undefined],
      ["prospect-offer-judge", undefined],
    ]);
    expect(llm.inputs[0]).toBe(
      [
        `PRODUCT: ${cfg.productOneLiner}`,
        `PRODUCT BRIEF:\n${cfg.productBrief}`,
        "OFFER TERMS: a pilot on one agreed batch",
        "PLAY: new-business",
        "PROSPECT: Mira Solberg",
        "TITLE: VP Sales",
        "COMPANY: Harrow Fleet Leasing",
        `RESEARCH:\n${research}`,
      ].join("\n\n"),
    );
    expect(llm.judgeInputs[0]).toBe(
      [
        "COMPANY: Harrow Fleet Leasing",
        "TITLE: VP Sales",
        `RESEARCH:\n${research}`,
        [
          "OFFERS:\n1.",
          `offer: ${plain.offer}`,
          `returns: ${plain.return}`,
          `evidence: ${JSON.stringify(plain.evidence[0])}`,
        ].join("\n"),
      ].join("\n\n"),
    );
    const { derivedAt, ...stored } = offers[0]!;
    expect(typeof derivedAt).toBe("string");
    // Key for key, in the order an offer has always been stored in.
    expect(JSON.stringify(stored)).toBe(
      JSON.stringify({
        ...plain,
        writtenBy: "main/writer",
        relevance: "relevant",
        relevanceWhy: "ok",
        relevanceClassifier: "llm:main/writer",
        version: OFFER_PROMPT_VERSION,
        inputHash: offerInputHash(research, cfg as never),
        productHash: offerProductHash(cfg as never),
        exclusionsHash: offers[0]!.exclusionsHash,
        rulesHash: offers[0]!.rulesHash,
      }),
    );
    expect(offerSetupHash(cfg as never)).toBeNull();
    expect(Object.keys(offers[0]!).at(-1)).toBe("derivedAt");
    expect(llm.maxTokens).toEqual([3000]);
  });

  it("keeps the model's order whatever scores a judge returned", async () => {
    llm.replies = [JSON.stringify({ offers: [plain, second] })];
    llm.judge = [
      scored([
        ["relevant", [0, 0, 0, 0, 0]],
        ["relevant", [2, 2, 2, 2, 2]],
      ]),
    ];
    const { offers } = await deriveOffers({ target, playName: "new-business" });
    expect(offers.map((o) => o.offer)).toEqual([plain.offer, second.offer]);
    expect(offers[0]).not.toHaveProperty("scores");
  });
});

describe("an offer fitted from a named offer", () => {
  beforeEach(() => {
    cfg["offers"] = [NAMED];
    cfg["approvedTerms"] = TERMS;
  });

  it("carries the named offer's version, the new fields and the approved term as written", async () => {
    llm.replies = [JSON.stringify({ offers: [fitted] })];
    llm.judge = [scored([["relevant", [2, 1, 2, 2, 2]]])];
    const { offers } = await deriveOffers({ target, playName: "new-business" });
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({
      offer: plain.offer,
      evidence: plain.evidence,
      named: { id: "stalled-deals", version: 1 },
      value: fitted.value,
      stall: fitted.stall,
      verify: fitted.verify,
      terms: PILOT,
      hypotheses: fitted.hypotheses,
      scores: { value: 2, stall: 1, delivery: 2, verify: 2, terms: 2 },
      setupHash: offerSetupHash(cfg as never),
    });
    expect(
      getLedger().getNamedOfferVersion({ id: "stalled-deals", version: 1 })?.body.question,
    ).toBe(NAMED.question);
  });

  it("gives the writer and the judge the named offers and approved terms, and asks for the sections", async () => {
    llm.replies = [JSON.stringify({ offers: [fitted] })];
    llm.judge = [scored([["relevant", [2, 1, 2, 2, 2]]])];
    await deriveOffers({ target, playName: "new-business" });
    expect(llm.prompts).toEqual([
      ["prospect-offer", { sections: ["named-offers"] }],
      ["prospect-offer-judge", { sections: ["named-offers"] }],
    ]);
    const block = [
      "NAMED OFFERS:",
      "- id: stalled-deals",
      `  problem: ${NAMED.problem}`,
      `  question: ${NAMED.question}`,
      `  work: ${NAMED.work}`,
      `  verify: ${NAMED.verify}`,
      `  audience: ${NAMED.audience}`,
      "",
      "APPROVED TERMS:",
      `- ${TERMS[0]}`,
      `- ${TERMS[1]}`,
    ].join("\n");
    expect(llm.inputs[0]).toContain(block);
    // The founder's label is never shown to a model.
    expect(llm.inputs[0]).not.toContain("Stalled deals");
    expect(llm.judgeInputs[0]).toContain(block);
    expect(llm.judgeInputs[0]).toContain(`PRODUCT BRIEF:\n${cfg.productBrief}`);
    expect(llm.judgeInputs[0]).toContain(
      [
        "named: stalled-deals",
        `how: ${fitted.steps}`,
        `could recover: ${fitted.value}`,
        `may have stalled: ${fitted.stall}`,
        `verified by: ${fitted.verify}`,
        `terms: ${PILOT}`,
        `assumes: ${fitted.hypotheses.join("; ")}`,
      ].join("\n"),
    );
  });

  it("a body edit is the next version, a rename is not", async () => {
    const derive = async () => {
      llm.replies = [JSON.stringify({ offers: [fitted] })];
      llm.judge = [scored([["relevant", [1, 1, 1, 1, 1]]])];
      return (await deriveOffers({ target, playName: "new-business" })).offers[0]!;
    };
    const first = await derive();
    cfg["offers"] = [{ ...NAMED, name: "Dormant pipeline" }];
    const renamed = await derive();
    expect(renamed.named).toEqual(first.named);
    expect(renamed.setupHash).toBe(first.setupHash);
    cfg["offers"] = [{ ...NAMED, work: "reopen every stalled deal in an agreed batch" }];
    const edited = await derive();
    expect(edited.named).toEqual({ id: "stalled-deals", version: first.named!.version + 1 });
    expect(edited.setupHash).not.toBe(first.setupHash);
  });

  it("asks again for an offer that names no configured offer, and says what the flag means", async () => {
    llm.replies = [
      JSON.stringify({ offers: [{ ...fitted, named: "another-offer" }] }),
      JSON.stringify({ offers: [fitted] }),
    ];
    llm.judge = [scored([["relevant", [1, 1, 1, 1, 1]]])];
    const { offers } = await deriveOffers({ target, playName: "new-business" });
    expect(llm.inputs[1]).toContain("offer 1: no-named-offer");
    expect(llm.inputs[1]).toContain("`named` must be the id of one entry of NAMED OFFERS");
    expect(llm.inputs[1]).toContain("Return every offer that fits a named offer again");
    expect(offers.map((o) => o.named?.id)).toEqual(["stalled-deals"]);
  });

  it("gives every writer round room for five fitted offers", async () => {
    cfg["offerWriter"] = { rounds: 2 };
    // A lint repair, then a replacement and a rescue after the judge passes none.
    llm.replies = [
      JSON.stringify({ offers: [{ ...fitted, named: "another-offer" }] }),
      JSON.stringify({ offers: [fitted] }),
      JSON.stringify({ offers: [second] }),
      JSON.stringify({ offers: [third] }),
    ];
    llm.judge = [scored([["weak", null]]), scored([["weak", null]]), scored([["weak", null]])];
    await deriveOffers({ target, playName: "new-business" });
    delete cfg["offerWriter"];
    expect(llm.maxTokens).toEqual([6000, 6000, 6000, 6000]);
  });

  it("mid-sequence the thread's work comes first: an offer may fit no named offer", async () => {
    const { named: _named, ...unnamed } = fitted;
    llm.replies = [JSON.stringify({ offers: [unnamed] })];
    llm.judge = [scored([["relevant", [1, 1, 1, 1, 1]]])];
    const { offers } = await deriveOffers({
      target,
      playName: "new-business",
      thread: [{ subject: "closed-lost review", body: "About the review you paused in March." }],
    });
    expect(llm.inputs).toHaveLength(1);
    expect(offers[0]).toMatchObject({ offer: plain.offer, value: fitted.value });
    expect(offers[0]).not.toHaveProperty("named");
  });

  it("with approved terms alone, an offer needs no named offer", async () => {
    delete cfg["offers"];
    const { named: _named, ...unnamed } = fitted;
    llm.replies = [JSON.stringify({ offers: [unnamed] })];
    llm.judge = [scored([["relevant", [1, 1, 1, 1, 2]]])];
    const { offers } = await deriveOffers({ target, playName: "new-business" });
    expect(offers[0]).toMatchObject({ terms: PILOT, value: fitted.value });
    expect(offers[0]).not.toHaveProperty("named");
    expect(llm.inputs[0]).not.toContain("NAMED OFFERS");
    expect(llm.inputs[0]).toContain("APPROVED TERMS:");
  });
});

describe("the fitted offer's lint", () => {
  const setup = { named: [NAMED], terms: TERMS };
  const parts = {
    ...plain,
    level: "researched" as const,
    named: { id: "stalled-deals", version: 1 },
    value: fitted.value,
    stall: fitted.stall,
    verify: fitted.verify,
    terms: PILOT,
    hypotheses: fitted.hypotheses,
  };
  const flags = (over: Record<string, unknown>) =>
    lintOffer({ ...parts, ...over }, research, "", "", [], setup);

  it("passes an offer fitted within every rule", () => {
    expect(flags({})).toEqual([]);
    expect(flags({ terms: "" })).toEqual([]);
    // A number the research holds is a fact, wherever it is repeated.
    expect(flags({ value: "could reopen some of the 140 deals closed lost each year" })).toEqual(
      [],
    );
  });

  it("terms-not-approved: the term must be an approved entry", () => {
    expect(flags({ terms: "A four-week pilot on one agreed batch at $1,500." })).toEqual([
      "terms-not-approved",
    ]);
    expect(flags({ terms: "free for the first month" })).toEqual(["terms-not-approved"]);
    expect(lintOffer(parts, research, "", "", [], { named: [NAMED], terms: [] })).toEqual([
      "terms-not-approved",
    ]);
  });

  it("hypothesis-as-fact: an assumption carries no number the research lacks", () => {
    expect(flags({ value: "could bring back 45 deals a quarter" })).toEqual([
      "hypothesis-as-fact:45",
    ]);
    expect(flags({ stall: "the review lapsed 6 months ago" })).toEqual(["hypothesis-as-fact:6"]);
    expect(flags({ hypotheses: ["they lose 30% of deals to timing"] })).toEqual([
      "hypothesis-as-fact:30",
    ]);
  });

  it("reads a number whole: one inside a longer number is not that number", () => {
    const dated = `${research}\nfounded in 2020, 1,200 accounts, a 0.25 point rise`;
    const value = (text: string) => lintOffer({ ...parts, value: text }, dated, "", "", [], setup);
    expect(value("could reopen 20 deals")).toEqual(["hypothesis-as-fact:20"]);
    expect(value("could reopen 200 deals")).toEqual(["hypothesis-as-fact:200"]);
    expect(value("could move the rate 25 points")).toEqual(["hypothesis-as-fact:25"]);
    expect(value("could reopen some of the 1,200 accounts, as in 2020.")).toEqual([]);
    expect(
      lintOffer({ ...parts, verify: "reopened deals within 20 days" }, dated, "", "", [], setup),
    ).toEqual(["number-not-in-research:20"]);
  });

  it("a fitted offer may repeat a number its own named offer states", () => {
    const sized = {
      ...NAMED,
      work: "review the last 12 months of stalled deals and reopen up to 50 of them",
    };
    const fit = {
      ...parts,
      offer: "reopen up to 50 of the deals closed lost in the last 12 months",
      return: "reopened deals from the last 12 months, counted per booked follow-up",
      fit: "their firm: the review of the last 12 months stopped with the crm move",
    };
    const under = (named: typeof NAMED, over: Record<string, unknown> = {}) =>
      lintOffer({ ...fit, ...over }, research, "", "", [], { named: [named], terms: TERMS });
    expect(under(sized)).toEqual([]);
    // Not from another named offer, not inside a longer number, and not for an unfitted offer.
    expect(under(NAMED)).toEqual([
      "number-not-in-research:50",
      "number-not-in-research:12",
      "number-not-in-research:12",
      "number-not-in-research:12",
    ]);
    expect(under(sized, { steps: "reads 5 deals a day, checks which accounts changed" })).toEqual([
      "number-not-in-research:5",
    ]);
    expect(lintOffer(fit, research).length).toBe(4);
    // What is assumed still needs the research, whatever the named offer says.
    expect(under(sized, { value: "could reopen 50 deals" })).toEqual(["hypothesis-as-fact:50"]);
  });

  it("a number in the named offer's problem is a hypothesis, not a fact to repeat", () => {
    const guessed = { ...NAMED, problem: "teams lose about 18% of renewals to timing" };
    const flags = lintOffer(
      { ...parts, offer: "win back the 18% of renewals lost to timing since the crm move" },
      research,
      "",
      "",
      [],
      { named: [guessed], terms: TERMS },
    );
    expect(flags).toEqual(["number-not-in-research:18"]);
  });

  it("checks a role-level offer's evidence against the research once a setup is configured", () => {
    const role = { ...parts, level: "role" as const };
    const quoting = (evidence: string[]) =>
      lintOffer({ ...role, evidence }, research, "", "", [], setup);
    // A named offer or an approved term is the founder's text, never a fact about the firm.
    expect(quoting([NAMED.problem])).toEqual([
      `evidence-not-in-research:${NAMED.problem.slice(0, 39)}…`,
    ]);
    expect(quoting([PILOT])).toEqual([`evidence-not-in-research:${PILOT.slice(0, 39)}…`]);
    // Quoted from the research, or none at all: a role-level offer still needs no evidence.
    expect(quoting(plain.evidence)).toEqual([]);
    expect(quoting([])).toEqual([]);
    // Without a setup a role-level offer's evidence is read as it always was.
    expect(lintOffer({ ...plain, level: "role", evidence: [NAMED.problem] }, research)).toEqual([]);
  });

  it("a price written with a currency word is a price, even on a number the research holds", () => {
    // 140 is in the research: the amount is still no assumption to state.
    expect(flags({ value: "could recover 140 dollars a deal" })).toEqual(["price"]);
    expect(flags({ hypotheses: ["they pay 140 euros for each lost deal"] })).toEqual(["price"]);
    expect(flags({ value: "could reopen some of the 140 deals closed lost each year" })).toEqual(
      [],
    );
    // The approved entry in `terms` is where a price stands.
    expect(flags({ terms: PILOT })).toEqual([]);
  });

  it("matches a term ending in a long run of dots without slowing down", async () => {
    const { approvedTerm } = await import("../src/_prospect-offer.ts");
    expect(approvedTerm("A four-week pilot on one agreed batch at $2,000...", TERMS)).toBe(PILOT);
    expect(approvedTerm(`${".".repeat(200_000)}x`, TERMS)).toBeNull();
  });

  it("reads fullwidth digits as the numbers they are, in the field and in the research", () => {
    expect(flags({ value: "could bring back \uFF14\uFF15 deals a quarter" })).toEqual([
      "hypothesis-as-fact:45",
    ]);
    const wide = research.replace("140", "\uFF11\uFF14\uFF10");
    expect(
      lintOffer({ ...parts, value: "could reopen some of the 140 deals" }, wide, "", "", [], setup),
    ).toEqual([]);
  });

  it("keeps the price, guarantee and number checks on the new fields", () => {
    expect(flags({ value: "could recover $50,000 of pipeline" })).toEqual([
      "hypothesis-as-fact:50,000",
      "price",
    ]);
    expect(flags({ verify: "reopened deals, guaranteed within 90 days" })).toEqual([
      "number-not-in-research:90",
      "guarantee",
    ]);
    // The check may count in the named offer's own words.
    const dated = { ...NAMED, verify: "reopened deals within 30 days of the start" };
    expect(
      lintOffer(
        { ...parts, verify: "reopened deals counted within 30 days of the start" },
        research,
        "",
        "",
        [],
        { named: [dated], terms: TERMS },
      ),
    ).toEqual([]);
    expect(flags({ value: "v".repeat(201) })).toEqual(["value-too-long"]);
  });

  it("no-named-offer: with named offers, an offer is fitted from one of them", () => {
    expect(flags({ named: undefined })).toEqual(["no-named-offer"]);
    expect(flags({ named: { id: "another-offer", version: 1 } })).toEqual(["no-named-offer"]);
  });

  it("runs none of it without a setup", () => {
    expect(lintOffer({ ...parts, terms: "anything at $9", value: "40 deals" }, research)).toEqual(
      [],
    );
  });
});

describe("the judge's scores order the offers that pass", () => {
  beforeEach(() => {
    cfg["offers"] = [NAMED];
    cfg["approvedTerms"] = TERMS;
  });

  it("highest total first, and a tie keeps the writer's order", async () => {
    llm.replies = [JSON.stringify({ offers: [fitted, second, third] })];
    llm.judge = [
      scored([
        ["relevant", [1, 1, 1, 1, 1]],
        ["relevant", [2, 1, 2, 2, 1]],
        ["relevant", [2, 2, 2, 1, 1]],
      ]),
    ];
    const { offers } = await deriveOffers({ target, playName: "new-business" });
    expect(offers.map((o) => o.offer)).toEqual([second.offer, third.offer, fitted.offer]);
  });

  it("a score never passes an offer the judge did not", async () => {
    cfg["offerWriter"] = { rounds: 0 };
    llm.replies = [JSON.stringify({ offers: [fitted, second] })];
    llm.judge = [
      scored([
        ["relevant", [0, 0, 1, 0, 1]],
        ["weak", [2, 2, 2, 2, 2]],
      ]),
    ];
    const { offers } = await deriveOffers({ target, playName: "new-business" });
    delete cfg["offerWriter"];
    expect(offers.map((o) => o.offer)).toEqual([fitted.offer]);
  });

  it("leaves the writer's order when a score is missing or unreadable", async () => {
    llm.replies = [JSON.stringify({ offers: [fitted, second] })];
    llm.judge = [
      JSON.stringify({
        judgements: [
          { offer: 1, label: "relevant", why: "ok", scores: { value: 0, stall: 0 } },
          {
            offer: 2,
            label: "relevant",
            why: "ok",
            scores: { value: 3, stall: 2, delivery: 2, verify: 2, terms: 2 },
          },
        ],
      }),
    ];
    const { offers } = await deriveOffers({ target, playName: "new-business" });
    expect(offers.map((o) => o.offer)).toEqual([fitted.offer, second.offer]);
    expect(offers.every((o) => o.scores === undefined)).toBe(true);
  });

  it("rankByScores is stable and leaves a partly scored set alone", () => {
    const set: Array<{ id: string; scores?: ReturnType<typeof totalOf> }> = [
      { id: "a", scores: totalOf(1) },
      { id: "b", scores: totalOf(2) },
      { id: "c", scores: totalOf(2) },
    ];
    expect(rankByScores(set).map((o) => o.id)).toEqual(["b", "c", "a"]);
    expect(rankByScores([...set, { id: "d" }]).map((o) => o.id)).toEqual(["a", "b", "c", "d"]);
  });

  describe("with the decisions engine", () => {
    beforeEach(() => {
      cfg["offerJudge"] = { engine: "decisions", model: "test/decisions-model" };
      process.env["OPENROUTER_API_KEY"] = "test-key";
    });
    afterEach(() => {
      delete process.env["OPENROUTER_API_KEY"];
    });

    it("asks the judge prompt for the scores, and keeps the engine's own verdicts", async () => {
      llm.replies = [JSON.stringify({ offers: [fitted, second] })];
      // The prompt's labels are not read: only its scores are.
      llm.judge = [
        scored([
          ["irrelevant", [1, 0, 1, 1, 1]],
          ["weak", [2, 2, 2, 2, 1]],
        ]),
      ];
      const fetchImpl = vi.fn(async () => decisions(["relevant", "relevant"]));
      const { offers } = await deriveOffers({
        target,
        playName: "new-business",
        fetchImpl: fetchImpl as never,
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(llm.judgeInputs).toHaveLength(1);
      expect(offers.map((o) => [o.offer, o.relevance, o.relevanceClassifier])).toEqual([
        [second.offer, "relevant", "decisions:test/decisions-model"],
        [fitted.offer, "relevant", "decisions:test/decisions-model"],
      ]);
    });

    it("asks for no scores when nothing passed, or with no setup", async () => {
      cfg["offerWriter"] = { rounds: 0 };
      llm.replies = [JSON.stringify({ offers: [fitted] })];
      await deriveOffers({
        target,
        playName: "new-business",
        fetchImpl: (async () => decisions(["weak"])) as never,
      });
      expect(llm.judgeInputs).toHaveLength(0);
      delete cfg["offers"];
      delete cfg["approvedTerms"];
      llm.replies = [JSON.stringify({ offers: [plain] })];
      await deriveOffers({
        target,
        playName: "new-business",
        fetchImpl: (async () => decisions(["relevant"])) as never,
      });
      delete cfg["offerWriter"];
      expect(llm.judgeInputs).toHaveLength(0);
    });
  });
});

describe("offerSetupHash: unsent, unedited offers follow the named offers and terms", () => {
  const stored = (over: Record<string, unknown> = {}) => ({
    ...plain,
    level: "researched" as const,
    relevance: "relevant" as const,
    version: OFFER_PROMPT_VERSION,
    inputHash: offerInputHash(research, cfg as never),
    productHash: offerProductHash(cfg as never),
    angles: [],
    derivedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  });
  const reply = (offer: Record<string, unknown>) => {
    llm.replies = [JSON.stringify({ offers: [offer] }), JSON.stringify({ angles: [] })];
    llm.judge = [scored([["relevant", [1, 1, 1, 1, 1]]])];
  };

  it("is null with neither, the same for the same setup, and blind to a name", () => {
    expect(offerSetupHash({})).toBeNull();
    expect(offerSetupHash({ offers: [], approvedTerms: [" "] })).toBeNull();
    const hash = offerSetupHash({ offers: [NAMED], approvedTerms: TERMS });
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(
      offerSetupHash({ offers: [{ ...NAMED, name: "Another label" }], approvedTerms: TERMS }),
    ).toBe(hash);
    expect(offerSetupHash({ offers: [NAMED], approvedTerms: [TERMS[0]] })).not.toBe(hash);
    expect(offerSetupHash({ offers: [{ ...NAMED, verify: "v" }], approvedTerms: TERMS })).not.toBe(
      hash,
    );
    expect(offerSetupCurrent({}, {})).toBe(true);
    expect(offerSetupCurrent({}, { offers: [NAMED] })).toBe(false);
    expect(offerSetupCurrent({ setupHash: hash }, { offers: [NAMED], approvedTerms: TERMS })).toBe(
      true,
    );
    expect(offerSetupCurrent({ setupHash: hash }, {})).toBe(false);
  });

  it("keeps a stored offer while nothing is configured", async () => {
    const offer = stored();
    const out = await ensureOfferSet({ target: { ...target, offer }, playName: "new-business" });
    expect(out).toMatchObject({ changed: false, offer });
    expect(llm.inputs).toHaveLength(0);
  });

  it("writes an unedited offer again once a named offer is added, and again when it changes", async () => {
    cfg["offers"] = [NAMED];
    reply({ ...fitted, terms: "" });
    const first = await ensureOfferSet({
      target: { ...target, offer: stored() },
      playName: "new-business",
    });
    expect(first).toMatchObject({ changed: true, offer: { named: { id: "stalled-deals" } } });
    const fresh = (first as unknown as { offer: Record<string, unknown> }).offer;
    // Current now: nothing is written while the setup stands.
    llm.inputs = [];
    const kept = await ensureOfferSet({
      target: { ...target, offer: fresh },
      playName: "new-business",
    });
    expect(kept?.changed).toBe(false);
    expect(llm.inputs).toHaveLength(0);
    cfg["approvedTerms"] = TERMS;
    reply(fitted);
    const again = await ensureOfferSet({
      target: { ...target, offer: fresh },
      playName: "new-business",
    });
    expect(again?.changed).toBe(true);
    // Before a draft as well.
    reply(fitted);
    const draft = await offerSetForDraft({
      target: { ...target, offer: fresh },
      playName: "new-business",
    });
    expect(draft?.derived).toBe(true);
  });

  it("never rewrites an offer the founder edited or approved", async () => {
    cfg["offers"] = [NAMED];
    cfg["approvedTerms"] = TERMS;
    const edited = stored({ editedBy: "founder", inputHash: "founder" });
    const approved = stored({ relevance: "weak", weakApprovedAt: "2026-12-02T00:00:00.000Z" });
    for (const offer of [edited, approved]) {
      const kept = await ensureOfferSet({ target: { ...target, offer }, playName: "new-business" });
      expect(kept).toMatchObject({ changed: false, offer });
      const draft = await offerSetForDraft({
        target: { ...target, offer },
        playName: "new-business",
      });
      expect(draft).toMatchObject({ derived: false, offer });
    }
    expect(llm.inputs).toHaveLength(0);
  });

  it("asks the writer again after a skip written under another setup", () => {
    const skip = {
      why: "nothing fits",
      version: OFFER_PROMPT_VERSION,
      inputHash: "h",
      productHash: "p",
      skippedAt: "2026-12-01T00:00:00.000Z",
    };
    expect(offerSkipIsCurrent(skip, "h", {})).toBe(true);
    expect(offerSkipIsCurrent(skip, "h", { offers: [NAMED] })).toBe(false);
    const under = { ...skip, setupHash: offerSetupHash({ offers: [NAMED] })! };
    expect(offerSkipIsCurrent(under, "h", { offers: [NAMED] })).toBe(true);
    expect(offerSkipIsCurrent(under, "h", {})).toBe(false);
  });

  it("a skip written after the setup is cleared carries none of the old skip's stamps", () => {
    const old = {
      why: "no offer passed the relevance check after 3 rewrites",
      version: OFFER_PROMPT_VERSION,
      inputHash: "h",
      productHash: "p",
      setupHash: offerSetupHash({ offers: [NAMED] })!,
      writerHash: "w",
      skippedAt: "2026-12-01T00:00:00.000Z",
    };
    const fresh = { ...old, why: "nothing fits", skippedAt: "2026-12-02T00:00:00.000Z" };
    const { setupHash: _setup, writerHash: _writer, ...plainSkip } = fresh;
    const patch = offerSkipPatch(null, plainSkip, {}, old);
    expect(patch.offerSkip).toEqual({ ...plainSkip, setupHash: null, writerHash: null });
    // As the ledger applies it: a merge patch, where only a null removes a key.
    const db = new Database(":memory:");
    const merged = (p: unknown) =>
      JSON.parse(
        (
          db
            .query("SELECT json_patch(?, ?) AS j")
            .get(JSON.stringify({ offerSkip: old }), JSON.stringify(p)) as { j: string }
        ).j,
      ) as { offerSkip: typeof old };
    expect(merged(patch).offerSkip).toEqual(plainSkip);
    expect(offerSkipIsCurrent(merged(patch).offerSkip, "h", {})).toBe(true);
    // Without the nulls the old stamp stays, and the writer is asked on every pass.
    expect(offerSkipIsCurrent(merged({ offerSkip: plainSkip }).offerSkip, "h", {})).toBe(false);
    db.close();
    // No skip before, or one with the same keys: the patch is the skip itself.
    expect(offerSkipPatch(null, plainSkip, {}).offerSkip).toEqual(plainSkip);
    expect(offerSkipPatch(null, fresh, {}, old).offerSkip).toEqual(fresh);
  });

  it("New offers keeps no strong offer written under another setup", () => {
    const old = stored();
    const fresh = stored({ offer: "a new fitted offer", setupHash: "abc" });
    const productHash = offerProductHash(cfg as never);
    const kept = (setupHash: string | null) =>
      mergeKeptOffers([fresh as never], old, [], productHash, undefined, undefined, setupHash).map(
        (o) => o.offer,
      );
    expect(kept(null)).toEqual([fresh.offer, old.offer]);
    expect(kept("abc")).toEqual([fresh.offer]);
  });
});
