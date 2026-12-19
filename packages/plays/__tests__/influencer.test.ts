import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InfluencerTarget } from "../src/influencer.ts";

// The influencer play (#1110) asks one thing of someone whose audience is the
// founder's buyers. The ask is workspace config, never text in code: `goal`,
// `paid`, or one of the two per row under `split`. A row with no email is an
// X DM draft the app never sends.

const GOAL =
  "We carry one goal for your own project, start to finish, and you post about it only if you like the result.";
const PAID = "What are your rates for a sponsored post, and do you have a slot open next month?";

let asks: unknown = { goal: GOAL, paid: PAID };
let mode: unknown;
let founderCohort: string | null = null;
/** Queue rows by id: the split hashes a row's dedupe key, and its channel decides the draft. */
let queueRows: Record<number, { dedupe_key: string; channel?: string }> = {};
/** Their cached feed, as a capture finishing in the background leaves it. */
let feed: unknown = null;
/** The email an earlier attempt left under the first touch's key, which the send resends as stored. */
let earlier: { subject: string; body: string } | null = null;
/** Runs when the model is called: what changes while a draft is being written. */
let duringModel: (() => void) | null = null;
const calls = {
  inputs: [] as string[],
  replies: [] as string[],
  enrich: 0,
  sends: 0,
  events: [] as Array<{ stepIndex: number; metadata: Record<string, unknown> }>,
};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    loadConfig: () => ({
      llmProvider: "anthropic",
      llmModel: "test",
      founderName: "Founder",
      productOneLiner: "a scheduling tool for clinics",
      productBrief: "It books follow-up visits by text.",
      founderCredentials: "Ran operations at a clinic group.",
      founderCohort,
      clientId: "test",
      influencerAsks: asks,
      influencerAskMode: mode,
    }),
    logEvent: () => {},
    getCachedNewsfeed: () => feed,
    enrichProfile: async () => {
      calls.enrich++;
      return { result: { profile: {} }, receiptId: 1 };
    },
    sendEmail: async () => {
      calls.sends++;
      return { receiptId: 3, ...(earlier ? { resent: true } : {}) };
    },
    getLedger: () => ({
      outboundSends: { get: () => earlier },
      upsertProspect: () => 1,
      recordSequenceEvent: (e: { stepIndex: number; metadata: Record<string, unknown> }) => {
        calls.events.push(e);
        return 1;
      },
      hasSentSequenceEvent: () => false,
      findProspectByEmail: () => null,
      getProspectById: () => null,
      getCachedEnrichment: () => null,
      setCachedEnrichment: () => {},
      setProspectIcpVerdict: () => {},
      getQueueRow: (id: number) => queueRows[id] ?? null,
    }),
    receiptUrlForId: (id: number) => `oneshot://receipt/${id}`,
  };
});

vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    complete: async (input: { messages: Array<{ role: string; content: string }> }) => {
      calls.inputs.push(input.messages.find((m) => m.role === "user")?.content ?? "");
      duringModel?.();
      return { content: calls.replies.shift() ?? EMAIL, provider: "t", model: "t" };
    },
  };
});

const { runInfluencer, influencerPreflight } = await import("../src/influencer.ts");
const {
  influencerAskKind,
  influencerChannel,
  influencerDmFlags,
  influencerMoneyFlags,
  influencerReadiness,
} = await import("../src/_influencer-ask.ts");
const { draftConfigKey } = await import("../src/_draft-config.ts");
const { playMetadata, reviewedIntroMetadata } = await import("../src/_metadata.ts");
const { PLAYS } = await import("../src/registry.ts");
const { firstTouchSender, loadConfig } = await import("@oneshot-gtm/core");

const EMAIL = JSON.stringify({
  subject: "your scheduling thread",
  body: "Hi Dana,\n\nYour thread on no-shows matched what we hear from clinic managers.\n\nI run a scheduling tool for clinics. I would carry one goal for your own project with it, and whether you post about it is your call.\n\nWould that be useful?\n\nFounder",
});
const DM =
  "your no-show thread was right. i'd carry one goal for your project; post only if you like it. open to that?";

const withEmail: InfluencerTarget = {
  name: "Dana Lee",
  email: "dana@clinicnotes.example",
  handle: "dana_lee",
  twitterUrl: "https://x.com/dana_lee",
  dossier: "Writes a newsletter for clinic managers.",
  recentPosts: [
    `${new Date().toISOString().slice(0, 10)}: Our no-show rate halved once reminders went out by text, not email.`,
  ],
};
const noEmail: InfluencerTarget = {
  name: "Sam Roe",
  handle: "sam_roe",
  recentPosts: [
    `${new Date().toISOString().slice(0, 10)}: Text reminders beat email reminders for our clinic, two to one.`,
  ],
};

beforeEach(() => {
  asks = { goal: GOAL, paid: PAID };
  mode = undefined;
  founderCohort = null;
  queueRows = {};
  feed = null;
  duringModel = null;
  earlier = null;
  calls.inputs = [];
  calls.replies = [];
  calls.enrich = 0;
  calls.sends = 0;
  calls.events = [];
});
afterEach(() => vi.clearAllMocks());

describe("the ask comes from config, one per row", () => {
  it("goal (the default): the email is written from the goal ask and founder facts from config only", async () => {
    const { drafted } = await runInfluencer({ dryRun: true, targets: [withEmail] });
    const input = calls.inputs[0]!;
    expect(input).toContain(
      `ASK (the one ask this message makes, in the founder's words): ${GOAL}`,
    );
    expect(input).toContain("ASK KIND: goal");
    expect(input).not.toContain(PAID);
    expect(input).toContain("FOUNDER: Founder");
    expect(input).toContain("PRODUCT: a scheduling tool for clinics");
    expect(input).toContain("It books follow-up visits by text.");
    expect(input).toContain("Our no-show rate halved once reminders went out by text");
    // No founder fact beyond the name, the one-liner, the brief and the ask.
    expect(input).not.toContain("SOCIAL PROOF");
    expect(drafted[0]).toMatchObject({ askKey: "goal", channel: "email", flags: [], sent: false });
    expect(calls.enrich).toBe(0);
  });

  it("paid: the email is written from the paid ask", async () => {
    mode = "paid";
    const { drafted } = await runInfluencer({ dryRun: true, targets: [withEmail] });
    expect(calls.inputs[0]).toContain(`in the founder's words): ${PAID}`);
    expect(calls.inputs[0]).not.toContain(GOAL);
    expect(drafted[0]!.askKey).toBe("paid");
  });

  it("split: a row keeps its ask by its dedupe key, and the keys divide between the two", async () => {
    const keys = Array.from({ length: 40 }, (_, i) => `audience-influencers:handle_${i}`);
    const kinds = keys.map((k) => influencerAskKind("split", k));
    expect(kinds).toEqual(keys.map((k) => influencerAskKind("split", ` ${k.toUpperCase()} `)));
    expect(new Set(kinds)).toEqual(new Set(["goal", "paid"]));
    expect(influencerAskKind("goal", keys[0]!)).toBe("goal");
    expect(influencerAskKind("paid", keys[0]!)).toBe("paid");

    // The run reads the queue row's own key: two rows that differ only in it
    // get the ask their key hashes to, again on a redraft.
    mode = "split";
    const goalKey = keys[kinds.indexOf("goal")]!;
    const paidKey = keys[kinds.indexOf("paid")]!;
    queueRows = { 7: { dedupe_key: goalKey }, 8: { dedupe_key: paidKey } };
    for (let round = 0; round < 2; round++) {
      const { drafted } = await runInfluencer({
        dryRun: true,
        targets: [withEmail, { ...withEmail, email: "dana@other.example" }],
        queueIds: [7, 8],
      });
      expect(drafted.map((d) => d.askKey)).toEqual(["goal", "paid"]);
    }
  });
});

describe("a row without an email", () => {
  it("is an X DM of 280 characters or fewer from the same ask, never sent by the app", async () => {
    calls.replies.push(DM);
    const { drafted } = await runInfluencer({ dryRun: false, targets: [noEmail] });
    const dm = drafted[0]!;
    expect(influencerChannel({ ...noEmail })).toBe("x");
    expect(dm).toMatchObject({ subject: "X DM → @sam_roe", channel: "x", askKey: "goal" });
    expect(firstTouchSender(dm.channel!)).toBe("manual");
    expect(dm.sent).toBe(false);
    expect(dm.receiptIds).toEqual([]);
    expect(dm.body.length).toBeLessThanOrEqual(280);
    expect(dm.flags).toEqual([]);
    expect(calls.inputs[0]).toContain(`in the founder's words): ${GOAL}`);
    expect(calls.inputs[0]).toContain("CHANNEL: x");
    expect(calls.inputs[0]).toContain("MAX_CHARS: 280");
    expect(calls.events).toEqual([]);
  });

  it("a queue row is drafted for the channel it is on, whatever the target handed in carries", async () => {
    queueRows = {
      7: { dedupe_key: "email:sam@a.example", channel: "email" },
      8: { dedupe_key: "x:dana_lee", channel: "x" },
    };
    calls.replies.push(DM);
    const { drafted } = await runInfluencer({
      dryRun: true,
      targets: [noEmail, withEmail],
      queueIds: [7, 8],
    });
    // An email row never holds a DM: without an address there is nothing to draft.
    expect(drafted[0]).toMatchObject({
      body: "",
      flags: ["error: missing required field(s): email"],
      sent: false,
    });
    expect(drafted[1]).toMatchObject({ subject: "X DM → @dana_lee", channel: "x", body: DM });
    expect(calls.inputs).toHaveLength(1);
  });

  it("labels each DM with the ask its own prompt made when the mode changes during the run", async () => {
    const targets = Array.from({ length: 5 }, (_, i) => ({ ...noEmail, handle: `sam_roe_${i}` }));
    calls.replies.push(...targets.map(() => DM));
    duringModel = () => {
      mode = "paid";
    };
    const { drafted } = await runInfluencer({ dryRun: true, targets });
    drafted.forEach((d, i) => {
      const input = calls.inputs.find((p) => p.includes(`@sam_roe_${i}`))!;
      expect(input).toContain(`ASK KIND: ${d.askKey}`);
      expect(d.target.influencerAsk).toBe(d.askKey);
    });
    expect(drafted.map((d) => d.askKey)).toContain("paid");
  });

  it("holds a DM over the limit or naming an amount", async () => {
    calls.replies.push(`${"long ".repeat(60)}i can pay $200 for a slot`);
    const { drafted } = await runInfluencer({ dryRun: true, targets: [noEmail] });
    expect(drafted[0]!.flags).toEqual([
      "dm-too-long: 325/280 characters",
      "hard-ban:price",
      "influencer:currency-amount",
    ]);
  });

  it("holds a DM that reads as machine-written, as the email lint holds an email", async () => {
    calls.replies.push("I noticed your thread on no-shows. open to trying a robust fix?");
    const { drafted } = await runInfluencer({ dryRun: true, targets: [noEmail] });
    expect(drafted[0]!.flags).toEqual(["banned-opener:I-noticed", "ai-vocab"]);
  });

  it("holds a DM on every writing check an email gets, not only its stock phrases", async () => {
    calls.replies.push(
      "Your reminder thread rang true. I would carry one goal—post only if you like it. Open to that?",
    );
    const { drafted } = await runInfluencer({ dryRun: true, targets: [noEmail] });
    expect(drafted[0]!.flags).toEqual(["em-dash"]);
    expect(
      influencerDmFlags("Loved it 🙌 “great” thread on speed, cost, and trust! So good! Open?", {}),
    ).toEqual(["curly-quotes", "emoji", "rule-of-three", "excess-exclamations"]);
    // A clean DM is held by none of them.
    expect(influencerDmFlags(DM, {})).toEqual([]);
  });
});

describe("lints", () => {
  it("holds currency codes with spaced or fractional amounts in email and DM drafts", async () => {
    for (const amount of ["CHF  500", "USD .50", "EUR ,50", "CHF\t500"]) {
      for (const target of [withEmail, noEmail]) {
        const body = `Your reminder thread rang true. Would ${amount} work for a slot?`;
        calls.replies.push(
          target === withEmail
            ? JSON.stringify({ subject: "a slot", body: `Hi Dana,\n\n${body}\n\nFounder` })
            : body,
        );
        const sendsBefore = calls.sends;
        const { drafted } = await runInfluencer({ dryRun: false, targets: [target] });
        expect.soft(drafted[0]!.flags, amount).toContain("influencer:currency-amount");
        expect.soft(drafted[0]!.sent, amount).toBe(false);
        expect.soft(calls.sends, amount).toBe(sendsBefore);
      }
    }
    expect(influencerMoneyFlags("All 500 teams tried .50 of the sample.")).toEqual([]);
  });

  it("holds qualified won amounts ending in eleven through nineteen", async () => {
    for (const amount of ["eleven", "five hundred thousand and nineteen"]) {
      for (const target of [withEmail, noEmail]) {
        const body = `Your reminder thread rang true. Would ${amount} South Korean won work for a slot?`;
        calls.replies.push(
          target === withEmail
            ? JSON.stringify({ subject: "a slot", body: `Hi Dana,\n\n${body}\n\nFounder` })
            : body,
        );
        const { drafted } = await runInfluencer({ dryRun: false, targets: [target] });
        expect.soft(drafted[0]!.flags).toEqual(["influencer:currency-amount"]);
        expect.soft(drafted[0]!.sent).toBe(false);
      }
    }
    for (const number of [
      "eleven",
      "twelve",
      "thirteen",
      "fourteen",
      "fifteen",
      "sixteen",
      "seventeen",
      "eighteen",
      "nineteen",
    ]) {
      for (const qualifier of ["South Korean", "North Korean", "Korean"]) {
        for (const amount of [number, `five hundred thousand and ${number}`]) {
          const text = `Would ${amount} ${qualifier} won work for a slot?`;
          expect(influencerMoneyFlags(text), text).toEqual(["influencer:currency-amount"]);
        }
      }
    }
    expect(influencerMoneyFlags("No one won. All three Korean teams won.")).toEqual([]);
  });

  it("holds spelled-out qualified won in email and DM drafts", async () => {
    const amounts = [
      "five thousand won",
      "eleven South-Korean won",
      "five hundred thousand South Korean won",
      "twenty Korean won",
      "one hundred North Korean won",
      "zero South Korean won",
      "eleven South Korean won",
      "twelve South Korean won",
      "thirteen South Korean won",
      "fourteen South Korean won",
      "fifteen South Korean won",
      "sixteen South Korean won",
      "seventeen South Korean won",
      "eighteen South Korean won",
      "nineteen South Korean won",
      "five hundred thousand and nineteen South Korean won",
    ];
    for (const amount of amounts) {
      expect.soft(influencerMoneyFlags(amount), amount).toEqual(["influencer:currency-amount"]);
      for (const target of [withEmail, noEmail]) {
        const body = `Your reminder thread rang true. Would ${amount} work for a slot?`;
        calls.replies.push(
          target === withEmail
            ? JSON.stringify({ subject: "a slot", body: `Hi Dana,\n\n${body}\n\nFounder` })
            : body,
        );
        const sendsBefore = calls.sends;
        const { drafted } = await runInfluencer({ dryRun: false, targets: [target] });
        expect.soft(drafted[0], body).toMatchObject({
          channel: target === withEmail ? "email" : "x",
          flags: ["influencer:currency-amount"],
          sent: false,
        });
        expect.soft(calls.sends, body).toBe(sendsBefore);
      }
    }
    expect(influencerMoneyFlags("No one won. All three Korean teams won.")).toEqual([]);
    for (const target of [withEmail, noEmail]) {
      const body = "Your reminder thread rang true. No one won. All three Korean teams won.";
      calls.replies.push(
        target === withEmail
          ? JSON.stringify({ subject: "a slot", body: `Hi Dana,\n\n${body}\n\nFounder` })
          : body,
      );
      const { drafted } = await runInfluencer({ dryRun: false, targets: [target] });
      expect(drafted[0]!.flags).toEqual([]);
      expect(drafted[0]!.sent).toBe(target === withEmail);
    }
  });

  it("flags a currency amount or the word free, and nothing else", () => {
    expect(influencerMoneyFlags("Happy to pay €500 for a slot.")).toEqual([
      "influencer:currency-amount",
    ]);
    expect(influencerMoneyFlags("Budget is 300 dollars.")).toEqual(["influencer:currency-amount"]);
    expect(influencerMoneyFlags("We would do it free.")).toEqual(["influencer:free"]);
    expect(influencerMoneyFlags("It took 500 hours; a freelancer helped.")).toEqual([]);
  });

  it("flags an amount in any currency: its sign, its ISO code or its name, on either side of the number", () => {
    for (const text of [
      "Would CHF 500 work for a slot?",
      "A slot for about 500 yen?",
      "500€ per post",
      "¥50,000 a slot",
      "5k SEK for a thread",
      "sek 5000",
      "PLN 2000",
      "1,200 złoty",
      "2 lakh rupees",
      "Rs. 5000",
      "500 kr",
      "five hundred dollars",
      "a hundred bucks",
      "20 USDC",
    ]) {
      expect(influencerMoneyFlags(text), text).toEqual(["influencer:currency-amount"]);
    }
    // A number beside an everyday word that is also a code, or no amount at all.
    for (const text of [
      "Try 5 of these on your top 10 posts, all 3 threads.",
      "Tencent's team cut no-shows by 50% in 3 months.",
      "One won the prize; a grand plan.",
      "What are your rates, and do you have a slot open?",
    ]) {
      expect(influencerMoneyFlags(text), text).toEqual([]);
    }
  });

  it("holds leading decimals and spaced currency signs, but allows numeric counts", async () => {
    for (const amount of ["$.50", "€  500", "£\t .50"]) {
      calls.replies.push(
        JSON.stringify({ subject: "a slot", body: `Could we do ${amount} per view?` }),
      );
      const { drafted } = await runInfluencer({ dryRun: false, targets: [withEmail] });
      expect(drafted[0]).toMatchObject({ sent: false });
      expect(drafted[0]!.flags).toEqual(
        expect.arrayContaining(["hard-ban:price", "influencer:currency-amount"]),
      );
      expect(influencerDmFlags(`Could we do ${amount} per view?`, {})).toEqual(
        expect.arrayContaining(["hard-ban:price", "influencer:currency-amount"]),
      );
    }
    expect(influencerDmFlags("your .50 ratio across 500 views", {})).toEqual([]);
    expect(calls.sends).toBe(0);
  });

  it("flags an amount spelled out after a currency code, and no plain word that also names one", () => {
    for (const text of [
      "EUR five hundred",
      "usd twenty-five a post",
      "a budget of CHF two thousand",
      "TRY ninety",
    ]) {
      expect(influencerMoneyFlags(text), text).toEqual(["influencer:currency-amount"]);
    }
    for (const text of [
      "try one of these",
      "Try one thing first",
      "all five of your posts",
      "your top ten list",
    ]) {
      expect(influencerMoneyFlags(text), text).toEqual([]);
    }
  });

  it("flags an amount whose currency name is qualified by a country", () => {
    for (const text of [
      "Would 500 Swiss francs work for a slot?",
      "500 swiss francs a post",
      "about 300 U.S. dollars",
      "2,000 Hong Kong dollars",
      "5k Australian dollars",
      "five hundred British pounds",
      "1000 West African CFA francs",
      "50,000 South Korean won",
    ]) {
      expect(influencerMoneyFlags(text), text).toEqual(["influencer:currency-amount"]);
    }
    // A number counting something else, with the currency only named nearby.
    for (const text of [
      "Your 3 posts about the dollar rang true.",
      "Your 2 threads on bitcoin were sharp.",
      "No one has a really grand plan.",
      "All 3 Korean teams won.",
      "In 3 weeks, pounds of paperwork went away.",
    ]) {
      expect(influencerMoneyFlags(text), text).toEqual([]);
    }
  });

  it("flags an amount hyphenated to its currency", () => {
    for (const text of ["a 500-dollar slot", "a 5k-euro budget", "one 300-USD post"]) {
      expect(influencerMoneyFlags(text), text).toEqual(["influencer:currency-amount"]);
    }
    expect(influencerMoneyFlags("a 30-day trial on your top-10 posts, 24-7")).toEqual([]);
  });

  it("flags an amount in a currency named by no sign or code", () => {
    for (const text of [
      "500 forints a post",
      "20,000 Czech koruna",
      "300 Kuwaiti dinars",
      "2 million Vietnamese dong",
      "500 Brazilian reals",
      "50k naira",
    ]) {
      expect(influencerMoneyFlags(text), text).toEqual(["influencer:currency-amount"]);
    }
    for (const text of [
      "5 real problems and 3 sterling examples",
      "2 marks out of 10",
      "3 Sierra Leone creators",
    ]) {
      expect(influencerMoneyFlags(text), text).toEqual([]);
    }
  });

  it("holds a first-touch email asking a qualified amount, with a recent post to open on", async () => {
    calls.replies.push(
      JSON.stringify({
        subject: "a slot",
        body: "Hi Dana,\n\nYour reminder thread rang true. Would 500 Swiss francs work for a slot?\n\nFounder",
      }),
    );
    const { drafted } = await runInfluencer({ dryRun: false, targets: [withEmail] });
    expect(drafted[0]!.flags).toEqual(["influencer:currency-amount"]);
    expect(drafted[0]!.sent).toBe(false);
  });

  it("holds an email draft with an amount, a link or a claimed shared batch", async () => {
    calls.replies.push(
      JSON.stringify({
        subject: "a slot",
        body: "Hi Dana,\n\nI'm in YC W25 too. We would pay $400, details at https://thing.example.\n\nFounder",
      }),
    );
    const { drafted } = await runInfluencer({ dryRun: false, targets: [withEmail] });
    expect(drafted[0]!.flags).toEqual(
      expect.arrayContaining(["hard-ban:link", "hard-ban:price", "influencer:currency-amount"]),
    );
    expect(drafted[0]!.flags.some((f) => f.startsWith("shared-cohort:"))).toBe(true);
    expect(drafted[0]!.sent).toBe(false);
    expect(influencerDmFlags("free for you: https://thing.example", {})).toEqual([
      "hard-ban:link",
      "hard-ban:discount-offer",
      "influencer:free",
    ]);
  });
});

describe("opening on a recent post", () => {
  it("holds a first touch written with no post of theirs to open on, on either channel", async () => {
    const { recentPosts: _a, ...emailNoPost } = withEmail;
    const { recentPosts: _b, ...xNoPost } = noEmail;
    calls.replies.push(EMAIL);
    const email = await runInfluencer({ dryRun: false, targets: [emailNoPost] });
    calls.replies.push(DM);
    const dm = await runInfluencer({ dryRun: false, targets: [xNoPost] });
    expect(calls.inputs.join("\n")).not.toContain("RECENT POSTS");
    expect(email.drafted[0]).toMatchObject({ flags: ["influencer:no-recent-post"], sent: false });
    expect(dm.drafted[0]).toMatchObject({ flags: ["influencer:no-recent-post"], sent: false });
    expect(calls.events).toEqual([]);

    // The same row with a post is not held.
    calls.replies.push(EMAIL);
    const sent = await runInfluencer({ dryRun: false, targets: [withEmail] });
    expect(sent.drafted[0]).toMatchObject({ flags: [], sent: true });
  });

  it("uses only dated posts in the recency window for the prompt and hold", async () => {
    const target = {
      ...withEmail,
      recentPosts: ["Undated row post", "2020-01-01: Stale row post"],
    };
    feed = {
      posts: [
        { content: "Undated cached post" },
        { content: "Invalid cached date", postedAt: "unknown" },
        { content: "Stale cached post", postedAt: "2020-01-01" },
        { content: "Future cached post", postedAt: "2099-01-01" },
      ],
    };
    const held = await runInfluencer({ dryRun: false, targets: [target] });
    expect(held.drafted[0]).toMatchObject({ flags: ["influencer:no-recent-post"], sent: false });
    expect(calls.inputs.at(-1)).not.toContain("RECENT POSTS");
    feed = {
      posts: [
        ...(feed as { posts: unknown[] }).posts,
        { content: "Dated reminder post", postedAt: new Date().toISOString() },
      ],
    };
    const sent = await runInfluencer({ dryRun: false, targets: [target] });
    expect(sent.drafted[0]).toMatchObject({ flags: [], sent: true });
    expect(calls.inputs.at(-1)).toContain("Dated reminder post");
    expect(calls.inputs.at(-1)).not.toMatch(/Undated|Invalid cached|Stale|Future/);
  });

  it("stays held when their feed is cached while the draft is written, until a redraft is given it", async () => {
    const { recentPosts: _a, ...emailNoPost } = withEmail;
    const xNoPost = { name: "Sam Roe", handle: "sam_roe", twitterUrl: "https://x.com/sam_roe" };
    duringModel = () => {
      feed = {
        posts: [
          {
            content: "Text reminders beat email reminders.",
            postedAt: new Date().toISOString(),
            isRepost: false,
          },
        ],
      };
    };
    calls.replies.push(EMAIL);
    const email = await runInfluencer({ dryRun: false, targets: [emailNoPost] });
    feed = null;
    calls.replies.push(DM);
    const dm = await runInfluencer({ dryRun: false, targets: [xNoPost] });
    // Neither draft was given a post: the feed landed after its prompt was built.
    expect(calls.inputs.join("\n")).not.toContain("RECENT POSTS");
    expect(email.drafted[0]).toMatchObject({ flags: ["influencer:no-recent-post"], sent: false });
    expect(dm.drafted[0]).toMatchObject({ flags: ["influencer:no-recent-post"], sent: false });

    calls.replies.push(EMAIL);
    const redraft = await runInfluencer({ dryRun: false, targets: [emailNoPost] });
    expect(calls.inputs.at(-1)).toContain("Text reminders beat email reminders.");
    expect(redraft.drafted[0]).toMatchObject({ flags: [], sent: true });
  });

  it("is not overridden by a first-touch format the row carries from its trigger", async () => {
    for (const firstTouchFormat of ["brief", "split"]) {
      calls.inputs = [];
      const target = { ...withEmail, firstTouchFormat, firstTouchSplit: 1 } as InfluencerTarget;
      const { drafted } = await runInfluencer({ dryRun: true, targets: [target] });
      expect(calls.inputs[0]).not.toContain("FORMAT: brief");
      expect(calls.inputs[0]).toContain("RECENT POSTS");
      expect(calls.inputs[0]).toContain(`in the founder's words): ${GOAL}`);
      expect(drafted[0]).toMatchObject({ askKey: "goal", flags: [], sent: false });
      expect(drafted[0]).not.toHaveProperty("formatKey");
    }
  });
});

describe("readiness", () => {
  it("config without influencerAsks is not ready, and says which key to set", async () => {
    asks = undefined;
    expect(influencerReadiness(loadConfig())).toEqual({
      ready: false,
      reason:
        'set `influencerAsks.goal` in config.json — influencerAskMode is "goal" and the play makes its ask from config',
    });
    expect(() => influencerPreflight()).toThrow(
      /^influencer: not ready — set `influencerAsks.goal`/,
    );
    expect(() => PLAYS["influencer"]!.preflight!({ targets: [withEmail] })).toThrow(/not ready/);
    await expect(runInfluencer({ dryRun: true, targets: [withEmail, noEmail] })).rejects.toThrow(
      /not ready/,
    );
    expect(calls.inputs).toEqual([]);
    expect(calls.enrich).toBe(0);
  });

  it("needs the ask its mode makes: both under split", () => {
    expect(influencerReadiness({ influencerAsks: { goal: GOAL } })).toEqual({ ready: true });
    expect(
      influencerReadiness({ influencerAsks: { goal: GOAL }, influencerAskMode: "paid" }),
    ).toMatchObject({ ready: false, reason: expect.stringContaining("`influencerAsks.paid`") });
    expect(
      influencerReadiness({
        influencerAsks: { goal: " ", paid: PAID },
        influencerAskMode: "split",
      }),
    ).toMatchObject({ ready: false, reason: expect.stringContaining("`influencerAsks.goal`") });
    expect(
      influencerReadiness({
        influencerAsks: { goal: GOAL, paid: PAID },
        influencerAskMode: "split",
      }),
    ).toEqual({
      ready: true,
    });
  });
});

describe("the ask used is recorded", () => {
  it("on the sequence's first step when the email sends, and on the stored draft", async () => {
    mode = "paid";
    const { drafted } = await runInfluencer({ dryRun: false, targets: [withEmail] });
    expect(drafted[0]).toMatchObject({ sent: true, askKey: "paid" });
    expect(calls.events).toHaveLength(1);
    expect(calls.events[0]).toMatchObject({ stepIndex: 0, metadata: { influencerAsk: "paid" } });
  });

  it("not on an earlier attempt's email resent after the mode changed", async () => {
    // Written under the goal ask; the workspace asks for rates by the time it is resent.
    earlier = { subject: "one goal for your project", body: "The email the first attempt sent." };
    mode = "paid";
    const { drafted } = await runInfluencer({ dryRun: false, targets: [withEmail] });
    expect(drafted[0]).toMatchObject({
      ...earlier,
      sent: true,
      flags: ["cadence-review"],
      channel: "email",
    });
    expect(drafted[0]).not.toHaveProperty("askKey");
    expect(calls.events.map((e) => e.metadata)).toEqual([earlier]);
  });

  it("a reviewed send and Mark sent read it from the stored draft", () => {
    expect(playMetadata("influencer", { name: "Dana" })).toEqual({});
    expect(reviewedIntroMetadata("influencer", { name: "Dana" }, { askKey: "goal" })).toEqual({
      influencerAsk: "goal",
    });
    expect(reviewedIntroMetadata("show-hn", {}, { askKey: "goal" })).toEqual({});
  });

  it("changing an ask or the mode makes the play's stored drafts stale, and no other play's", () => {
    const surface = { channel: "email", stage: "first_touch" } as const;
    const key = (play: string) => draftConfigKey(loadConfig(), { surface, playName: play }, null);
    const [before, other] = [key("influencer"), key("show-hn")];
    mode = "split";
    expect(key("influencer")).not.toBe(before);
    expect(key("show-hn")).toBe(other);
  });
});
