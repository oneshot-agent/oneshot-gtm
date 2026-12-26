import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapClientId,
  configDir,
  DEFAULT_LEARNING_EXPIRE_AFTER_DAYS,
  DEFAULT_LLM_MODEL,
  learningExpireAfterDaysOf,
  llmApiKey,
  llmProxyOrigin,
  llmProxyOriginProblem,
  llmReasoningEffortOf,
  currentFollowUpOfferPlays,
  currentNoOfferPlays,
  followUpOfferPlaysOf,
  loadConfig,
  noOfferPlaysOf,
  messageOpeningOf,
  approvedTermsOf,
  namedOffersOf,
  offerAnchorOf,
  offerChecksOf,
  offerExclusionsOf,
  offerRulesOf,
  oneshotEnvReady,
  priorityPriorsOf,
  SECRET_KEYS,
  volumeGoalPerDayOf,
  withCurrentDefaultModel,
} from "../src/config.ts";
import type { OneShotConfig } from "../src/types.ts";

/**
 * `config.ts` auto-applies `~/.oneshot-gtm/.env` into process.env at import time,
 * so the user's real keys may already be in process.env when these tests start.
 * Snapshot & restore around each case so nothing leaks between tests.
 */
let snapshot: Record<string, string | undefined> = {};

const KEYS_TO_TOUCH = [...SECRET_KEYS] as const;

beforeEach(() => {
  snapshot = {};
  for (const k of KEYS_TO_TOUCH) {
    snapshot[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of KEYS_TO_TOUCH) {
    if (snapshot[k] === undefined) delete process.env[k];
    else process.env[k] = snapshot[k];
  }
});

describe("llmApiKey", () => {
  it("returns the openrouter key when provider=openrouter", () => {
    process.env.OPENROUTER_API_KEY = "sk-or-xyz";
    expect(llmApiKey("openrouter")).toBe("sk-or-xyz");
  });

  it("returns the openai key when provider=openai", () => {
    process.env.OPENAI_API_KEY = "sk-oai-xyz";
    expect(llmApiKey("openai")).toBe("sk-oai-xyz");
  });

  it("returns the anthropic key when provider=anthropic", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-xyz";
    expect(llmApiKey("anthropic")).toBe("sk-ant-xyz");
  });

  it("returns the proxy key when provider=proxy, never another provider's", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-xyz";
    expect(llmApiKey("proxy")).toBeNull();
    process.env.LLM_PROXY_API_KEY = "proxy-xyz";
    expect(llmApiKey("proxy")).toBe("proxy-xyz");
  });

  it("returns null when the matching env var is unset", () => {
    expect(llmApiKey("openrouter")).toBeNull();
    expect(llmApiKey("openai")).toBeNull();
    expect(llmApiKey("anthropic")).toBeNull();
    expect(llmApiKey("proxy")).toBeNull();
  });
});

describe("oneshotEnvReady", () => {
  it("returns true when AGENT_PRIVATE_KEY is set", () => {
    process.env.AGENT_PRIVATE_KEY = "0xdeadbeef";
    expect(oneshotEnvReady()).toBe(true);
  });

  it("returns true when all three CDP vars are set", () => {
    process.env.CDP_API_KEY_ID = "id";
    process.env.CDP_API_KEY_SECRET = "secret";
    process.env.CDP_WALLET_SECRET = "wallet";
    expect(oneshotEnvReady()).toBe(true);
  });

  it("returns false when CDP vars are partial (id + secret, missing wallet)", () => {
    process.env.CDP_API_KEY_ID = "id";
    process.env.CDP_API_KEY_SECRET = "secret";
    expect(oneshotEnvReady()).toBe(false);
  });

  it("returns false when none of the four wallet vars are set", () => {
    expect(oneshotEnvReady()).toBe(false);
  });
});

describe("bootstrapClientId", () => {
  const baseCfg: OneShotConfig = {
    walletMode: "cdp",
    llmProvider: "openrouter",
    llmModel: "x",
    telemetryEnabled: true,
    founderName: null,
    founderEmail: null,
    productOneLiner: null,
    productDomain: null,
    sendingDomain: null,
    emailProvider: "oneshot" as const,
    emailIdentities: null,
    icpOneLiner: null,
    cadenceOverrides: null,
    founderCredentials: null,
    productPortfolio: null,
    partners: null,
    founderAdmission: null,
    productBrief: null,
    mobileSignature: false,
    slackWebhookUrl: null,
    timezone: null,
    clientId: null,
    dailySpendCeilingUsd: null,
    calendarIdentityId: null,
    calendarId: "primary",
  };

  it("mints a UUID-shaped clientId when none is stored", () => {
    const { cfg, minted } = bootstrapClientId(baseCfg);
    expect(minted).toBe(true);
    expect(cfg.clientId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("preserves an existing clientId verbatim and signals not minted", () => {
    const stored: OneShotConfig = {
      ...baseCfg,
      clientId: "11111111-2222-3333-4444-555555555555",
    };
    const { cfg, minted } = bootstrapClientId(stored);
    expect(minted).toBe(false);
    expect(cfg.clientId).toBe("11111111-2222-3333-4444-555555555555");
    // Same reference: no defensive clone when nothing was minted.
    expect(cfg).toBe(stored);
  });

  it("treats an empty-string clientId as missing and mints fresh", () => {
    const { cfg, minted } = bootstrapClientId({ ...baseCfg, clientId: "" });
    expect(minted).toBe(true);
    expect(cfg.clientId).toBeTruthy();
    expect(cfg.clientId?.length).toBeGreaterThan(0);
  });

  it("doesn't mutate the input when minting (returns a new cfg object)", () => {
    const original = { ...baseCfg };
    const { cfg } = bootstrapClientId(baseCfg);
    expect(baseCfg).toEqual(original);
    expect(cfg).not.toBe(baseCfg);
  });

  it("preserves every other field when minting", () => {
    const stored: OneShotConfig = {
      ...baseCfg,
      founderName: "Sam",
      founderEmail: "sam@acme.dev",
      icpOneLiner: "B2B fintech founders",
      productOneLiner: "invoicing API",
      llmModel: "claude-sonnet-5.5",
    };
    const { cfg } = bootstrapClientId(stored);
    expect(cfg.founderName).toBe("Sam");
    expect(cfg.founderEmail).toBe("sam@acme.dev");
    expect(cfg.icpOneLiner).toBe("B2B fintech founders");
    expect(cfg.productOneLiner).toBe("invoicing API");
    expect(cfg.llmModel).toBe("claude-sonnet-5.5");
  });

  it("two consecutive bootstraps mint different UUIDs", () => {
    const a = bootstrapClientId(baseCfg);
    const b = bootstrapClientId(baseCfg);
    expect(a.cfg.clientId).not.toBe(b.cfg.clientId);
  });
});

describe("caller settings migration", () => {
  const configFile = () => join(configDir(), "config.json");
  afterEach(() => rmSync(configFile(), { force: true }));

  it("preserves user choices and drops the former provider's service reference", () => {
    mkdirSync(configDir(), { recursive: true });
    const window = { start: "09:30", end: "16:00", weekdays: false };
    writeFileSync(
      configFile(),
      JSON.stringify({
        calls: {
          enabled: true,
          window,
          bridge: { provider: "twilio", transcriptionServiceSid: "GA1", record: false },
        },
      }),
    );
    expect(loadConfig().calls).toEqual({
      enabled: true,
      window,
      bridge: { provider: "oneshot", record: false, maxMinutes: 10 },
    });
  });
});

describe("retired default model", () => {
  const configFile = () => join(configDir(), "config.json");
  afterEach(() => rmSync(configFile(), { force: true }));

  it("defaults to Claude Sonnet 5.5 on OpenRouter", () => {
    expect(DEFAULT_LLM_MODEL).toBe("anthropic/claude-sonnet-5.5");
  });

  it("moves a saved Sonnet 4.6 default to Sonnet 5.5 on both providers", () => {
    const base = { llmModel: "anthropic/claude-sonnet-4.6" } as OneShotConfig;
    expect(withCurrentDefaultModel(base).llmModel).toBe("anthropic/claude-sonnet-5.5");
    expect(withCurrentDefaultModel({ ...base, llmModel: "claude-sonnet-4-6" }).llmModel).toBe(
      "claude-sonnet-5-5",
    );
  });

  it("keeps any other saved model", () => {
    const cfg = { llmModel: "openai/gpt-5.1" } as OneShotConfig;
    expect(withCurrentDefaultModel(cfg)).toBe(cfg);
    // An inherited object key is not a mapping.
    const odd = { llmModel: "constructor" } as OneShotConfig;
    expect(withCurrentDefaultModel(odd)).toBe(odd);
  });

  it("loadConfig reads a config saved under the old default as the new default", () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(
      configFile(),
      JSON.stringify({ llmProvider: "openrouter", llmModel: "anthropic/claude-sonnet-4.6" }),
    );
    expect(loadConfig().llmModel).toBe(DEFAULT_LLM_MODEL);
  });
});

describe("SECRET_KEYS", () => {
  it("lists the documented secret env vars", () => {
    expect(SECRET_KEYS).toContain("OPENROUTER_API_KEY");
    expect(SECRET_KEYS).toContain("OPENAI_API_KEY");
    expect(SECRET_KEYS).toContain("ANTHROPIC_API_KEY");
    expect(SECRET_KEYS).toContain("CDP_API_KEY_ID");
    expect(SECRET_KEYS).toContain("CDP_API_KEY_SECRET");
    expect(SECRET_KEYS).toContain("CDP_WALLET_SECRET");
    expect(SECRET_KEYS).toContain("AGENT_PRIVATE_KEY");
  });
});

describe("offerExclusionsOf", () => {
  it("trims each entry and drops blanks, repeats and non-strings", () => {
    expect(
      offerExclusionsOf({
        offerExclusions: [" recruiting:  hiring ", "", "recruiting: hiring", 3],
      }),
    ).toEqual(["recruiting: hiring"]);
  });

  it("reads a lone string as one entry and anything else as none", () => {
    expect(offerExclusionsOf({ offerExclusions: " legal advice " })).toEqual(["legal advice"]);
    expect(offerExclusionsOf({})).toEqual([]);
    expect(offerExclusionsOf({ offerExclusions: { a: 1 } })).toEqual([]);
  });
});

describe("offerRulesOf and offerChecksOf", () => {
  it("read rules like exclusions, and only the known checks, in their own order", () => {
    expect(offerRulesOf({ offerRules: [" a  rule ", "", "a rule", 3] })).toEqual(["a rule"]);
    expect(offerRulesOf({})).toEqual([]);
    expect(
      offerChecksOf({ offerChecks: ["system-wrapper", "nope", "awareness", "awareness"] }),
    ).toEqual(["awareness", "system-wrapper"]);
    expect(offerChecksOf({ offerChecks: "awareness" })).toEqual([]);
    expect(offerChecksOf({})).toEqual([]);
  });
});

describe("namedOffersOf and approvedTermsOf", () => {
  const offer = {
    id: "stalled-deals",
    name: "Stalled deals",
    problem: "deals that went quiet for timing are never picked up again",
    question: "when a deal stalls on timing, who goes back to it later?",
    work: "review an agreed batch of stalled deals and reopen the ones whose timing changed",
    verify: "reopened deals, counted against a definition agreed before the start",
  };

  it("reads a named offer trimmed, with its audience only when given", () => {
    expect(namedOffersOf({})).toEqual([]);
    expect(namedOffersOf({ offers: "stalled-deals" })).toEqual([]);
    expect(
      namedOffersOf({
        offers: [{ ...offer, problem: `  ${offer.problem}\n`, audience: " sales leaders " }],
      }),
    ).toEqual([{ ...offer, audience: "sales leaders" }]);
    expect(namedOffersOf({ offers: [offer] })[0]).not.toHaveProperty("audience");
  });

  it("drops a malformed entry whole and keeps the rest", () => {
    const kept = namedOffersOf({
      offers: [
        null,
        "text",
        { ...offer, id: "Stalled Deals" },
        { ...offer, id: "no-question", question: " " },
        { ...offer, id: "too-long", work: "w".repeat(401) },
        { ...offer, id: "x".repeat(41) },
        offer,
        { ...offer, work: "a second entry under the same id" },
        { ...offer, id: "unnamed", name: undefined },
      ],
    });
    expect(kept.map((o) => o.id)).toEqual(["stalled-deals", "unnamed"]);
    expect(kept[0]?.work).toBe(offer.work);
    // A missing name reads as the id: the label is never what makes an offer usable.
    expect(kept[1]?.name).toBe("unnamed");
  });

  it("keeps a named offer that is about discounts or trials and names no amount", () => {
    const about = [
      { ...offer, id: "unclaimed", problem: "early-payment discounts go unclaimed" },
      { ...offer, id: "trial", audience: "teams on a free trial" },
    ];
    expect(namedOffersOf({ offers: about }).map((o) => o.id)).toEqual(["unclaimed", "trial"]);
  });

  it("drops a named offer that names a price: prices are approved terms", () => {
    const priced = [
      { ...offer, id: "flat", work: "review an agreed batch for 2,000 flat." },
      { ...offer, id: "monthly", verify: "about 500 a month saved" },
      { ...offer, id: "signed", problem: "deals stall over a $40k threshold" },
      { ...offer, id: "asked", question: "would 20% off change it?" },
      { ...offer, id: "cut", problem: "buyers hold out for a 20% discount" },
      { ...offer, id: "cut-said", problem: "buyers hold out for a 20 percent discount" },
      { ...offer, id: "after", work: "review a batch for 400€" },
      { ...offer, id: "code", work: "review a batch for 400 CHF" },
      { ...offer, id: "wide", work: "review a batch for \uFF04\uFF14\uFF10\uFF10" },
      { ...offer, id: "split", work: "review a batch for $\u200B400" },
      { ...offer, id: "short", verify: "under 400/mo" },
      { ...offer, id: "paid", verify: "about 400 monthly" },
      { ...offer, id: "weekly", verify: "about 400 per week" },
      { ...offer, id: "hourly", work: "review a batch at 50/hr" },
      { ...offer, id: "day", verify: "about 90 a day saved" },
      { ...offer, id: "daily", verify: "about 90 daily" },
    ];
    expect(namedOffersOf({ offers: [...priced, offer] }).map((o) => o.id)).toEqual([
      "stalled-deals",
    ]);
    // A count, a share or a period is no price, and a name is only a label.
    const counted = {
      ...offer,
      name: "The $2,000 pilot",
      problem: "about 18% of deals go quiet",
      work: "review the last 12 months of deals, up to 50 of them",
      verify: "at least 3 calls per week reach a buyer",
    };
    expect(namedOffersOf({ offers: [counted] })).toHaveLength(1);
  });

  it("reads approved terms like rules, and drops an over-long one instead of cutting it", () => {
    expect(approvedTermsOf({})).toEqual([]);
    expect(
      approvedTermsOf({
        approvedTerms: [
          " a four-week pilot  at $2,000 ",
          "",
          7,
          "t".repeat(301),
          "a four-week pilot at $2,000",
        ],
      }),
    ).toEqual(["a four-week pilot at $2,000"]);
    expect(approvedTermsOf({ approvedTerms: "one term" })).toEqual(["one term"]);
  });
});

describe("noOfferPlaysOf", () => {
  it("trims each play name and drops blanks, repeats and non-strings", () => {
    expect(noOfferPlaysOf({ noOfferPlays: [" repo-interest ", "", "repo-interest", 3] })).toEqual([
      "repo-interest",
    ]);
  });

  it("reads a lone string as one play and anything else as none", () => {
    expect(noOfferPlaysOf({ noOfferPlays: "luma-events" })).toEqual(["luma-events"]);
    expect(noOfferPlaysOf({})).toEqual([]);
    expect(noOfferPlaysOf({ noOfferPlays: { a: 1 } })).toEqual([]);
  });
});

describe("followUpOfferPlaysOf", () => {
  it("reads the list as noOfferPlaysOf does", () => {
    expect(
      followUpOfferPlaysOf({ followUpOfferPlays: [" repo-interest ", "", "repo-interest", 3] }),
    ).toEqual(["repo-interest"]);
    expect(followUpOfferPlaysOf({ followUpOfferPlays: "luma-events" })).toEqual(["luma-events"]);
    expect(followUpOfferPlaysOf({})).toEqual([]);
  });
});

describe("priorityPriorsOf", () => {
  it("keeps known numeric priors per play, clamped to 0-100", () => {
    expect(
      priorityPriorsOf({
        priorityPriors: {
          "luma-events": { execTitle: 35, host: 145, bogus: 1 },
          "repo-interest": { execTitle: -5, host: "45" },
          "free-pilot": { host: Number.NaN },
          "show-hn": 7,
        },
      }),
    ).toEqual({
      "luma-events": { execTitle: 35, host: 100 },
      "repo-interest": { execTitle: 0 },
    });
  });

  it("reads absent or malformed as no priors", () => {
    expect(priorityPriorsOf({})).toEqual({});
    expect(priorityPriorsOf({ priorityPriors: [{ execTitle: 35 }] })).toEqual({});
    expect(priorityPriorsOf({ priorityPriors: "luma-events" })).toEqual({});
  });
});

describe("currentNoOfferPlays", () => {
  const configFile = () => join(configDir(), "config.json");
  afterEach(() => rmSync(configFile(), { force: true }));

  it("reads none when there is no config file", () => {
    rmSync(configFile(), { force: true });
    expect(currentNoOfferPlays()).toEqual([]);
  });

  it("sees a hand edit to the file on the next call", () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(configFile(), JSON.stringify({ noOfferPlays: ["repo-interest"] }));
    expect(currentNoOfferPlays()).toEqual(["repo-interest"]);
    // A different size changes the stamp even inside one mtime tick.
    writeFileSync(configFile(), JSON.stringify({ noOfferPlays: ["repo-interest", "luma-events"] }));
    expect(currentNoOfferPlays()).toEqual(["repo-interest", "luma-events"]);
  });

  it("reads followUpOfferPlays from the same file and stamp", () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(configFile(), JSON.stringify({ noOfferPlays: ["repo-interest"] }));
    expect(currentFollowUpOfferPlays()).toEqual([]);
    writeFileSync(
      configFile(),
      JSON.stringify({ noOfferPlays: ["repo-interest"], followUpOfferPlays: ["repo-interest"] }),
    );
    expect(currentNoOfferPlays()).toEqual(["repo-interest"]);
    expect(currentFollowUpOfferPlays()).toEqual(["repo-interest"]);
  });
});

describe("offerAnchorOf", () => {
  it("turns the preference on for the exact value only", () => {
    expect(offerAnchorOf({ offerAnchor: "prefer-product" })).toBe("prefer-product");
  });

  it("reads absent, `either` and anything unrecognized as `either`", () => {
    expect(offerAnchorOf({})).toBe("either");
    expect(offerAnchorOf({ offerAnchor: "either" })).toBe("either");
    // A misspelling must not silently half-apply: it is the default.
    expect(offerAnchorOf({ offerAnchor: "prefer_product" })).toBe("either");
    expect(offerAnchorOf({ offerAnchor: "product" })).toBe("either");
    expect(offerAnchorOf({ offerAnchor: 3 })).toBe("either");
  });
});

describe("llmReasoningEffortOf", () => {
  it("reads the four efforts, and anything else as unset", () => {
    for (const effort of ["low", "medium", "high", "xhigh"]) {
      expect(llmReasoningEffortOf({ llmReasoningEffort: effort })).toBe(effort);
    }
    expect(llmReasoningEffortOf({})).toBeUndefined();
    expect(llmReasoningEffortOf({ llmReasoningEffort: "Medium" })).toBeUndefined();
    expect(llmReasoningEffortOf({ llmReasoningEffort: "minimal" })).toBeUndefined();
    expect(llmReasoningEffortOf({ llmReasoningEffort: 2 })).toBeUndefined();
  });
});

describe("messageOpeningOf", () => {
  it("turns the problem opening on for the exact value only", () => {
    expect(messageOpeningOf({ messageOpening: "problem" })).toBe("problem");
  });

  it("reads absent, `offer` and anything unrecognized as `offer`", () => {
    expect(messageOpeningOf({})).toBe("offer");
    expect(messageOpeningOf({ messageOpening: "offer" })).toBe("offer");
    expect(messageOpeningOf({ messageOpening: "Problem" })).toBe("offer");
    expect(messageOpeningOf({ messageOpening: true })).toBe("offer");
  });
});

describe("learningExpireAfterDaysOf", () => {
  it("reads a positive whole number of days, and the 7-day default otherwise", () => {
    expect(DEFAULT_LEARNING_EXPIRE_AFTER_DAYS).toBe(7);
    expect(learningExpireAfterDaysOf({ learning: { expireAfterDays: 3 } })).toBe(3);
    for (const learning of [undefined, {}, { expireAfterDays: 0 }, { expireAfterDays: -2 }])
      expect(learningExpireAfterDaysOf({ learning })).toBe(7);
    expect(learningExpireAfterDaysOf({ learning: { expireAfterDays: 2.5 } })).toBe(7);
    expect(learningExpireAfterDaysOf({ learning: { expireAfterDays: "3" } })).toBe(7);
  });
});

describe("volumeGoalPerDayOf", () => {
  it("reads a positive number, and no goal otherwise", () => {
    expect(volumeGoalPerDayOf({ volumeGoalPerDay: 40 })).toBe(40);
    for (const volumeGoalPerDay of [undefined, null, 0, -5, Number.NaN, Infinity, "40"])
      expect(volumeGoalPerDayOf({ volumeGoalPerDay })).toBeNull();
  });
});

describe("llmProxyOriginProblem", () => {
  it("allows https anywhere and http only on this machine", () => {
    for (const ok of [
      "https://proxy.example.com",
      "http://127.0.0.1:8317",
      "http://localhost:8317",
      "http://[::1]:8317",
      "http://127.8.0.1",
      "http://proxy.localhost",
    ]) {
      expect(llmProxyOriginProblem(ok), ok).toBeNull();
    }
    for (const bad of [
      "http://proxy.example.com:8317",
      "http://8.8.8.8",
      "http://192.168.1.20:8317",
      "http://100.101.102.103:8317",
      "http://box.tail1234.ts.net:8317",
      "http://localhost.example.com",
    ]) {
      expect(llmProxyOriginProblem(bad), bad).toMatch(/https/);
    }
    expect(llmProxyOriginProblem("ftp://x")).toMatch(/http/);
    expect(llmProxyOriginProblem("nope")).toMatch(/URL/);
  });

  it("strips trailing slashes and /v1", () => {
    expect(llmProxyOrigin(" http://127.0.0.1:8317/v1/ ")).toBe("http://127.0.0.1:8317");
    expect(llmProxyOrigin(`http://127.0.0.1:8317${"/".repeat(5000)}`)).toBe(
      "http://127.0.0.1:8317",
    );
  });
});
