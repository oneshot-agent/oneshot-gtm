import {
  audienceInfluencersMaxCost,
  runAudienceInfluencersFinder,
  type AudienceInfluencersOpts,
} from "./audience-influencers.ts";
import { runCommunityBuyerThreadsFinder } from "./community-buyer-threads.ts";
import { finderWalletFloorReason, isCommunityPlatform } from "@oneshot-gtm/core";
import {
  DEFAULT_SPEND_RESERVATION_USD,
  dailySpendStatus,
  getLedger,
  inPlatformScope,
  logEvent,
  newPlatformScope,
  type PlatformScope,
  runOutage,
  safeParseJsonRecord,
  spendCeilingReason,
  startRun,
  tryReserveDailySpend,
  withPaymentSpendReservation,
  type TriggerRow,
} from "@oneshot-gtm/core";
import { type CohortEntry, runAcceleratorBatchFinder } from "./accelerator-batch.ts";
import { parseChannels, withFinderChannels } from "./_channels-context.ts";
import { stampHeld, withHoldBudget } from "./_held.ts";
import { deriveCohortLabel } from "./_yc-oss-adapter.ts";
import { runBreakupReviveFinder } from "./breakup-revive.ts";
import { runCivicAgendaFinder } from "./civic-agenda.ts";
import { runGitHubStarsFinder, type RepoWatch } from "./github-stars.ts";
import { runGitHubTopicsFinder } from "./github-topics.ts";
import { runGovSolicitationFinder } from "./gov-solicitation.ts";
import { runHiringSignalFinder } from "./hiring-signal.ts";
import { runJobChangeFinder } from "./job-change.ts";
import { runLocalBusinessFinder } from "./local-business.ts";
import { runLumaFinder } from "./luma.ts";
import { parseCalendarRef } from "./_luma-discover.ts";
import { runLocalRegistryFinder } from "./local-registry.ts";
import type { SocrataPortalConfig } from "./_registry-sources.ts";
import { runPodcastGuestFinder } from "./podcast-guest.ts";
import { runPostFundingFinder } from "./post-funding.ts";
import { type ListPageInlineCompany, runListPageFinder, type ListPageSource } from "./list-page.ts";
import { sanitizeCompanyDomain } from "./_accelerator-search-adapter.ts";
import type { SignalVerifyConfig, VerifyVia } from "./_signal-verify.ts";
import { runShowHnFinder } from "./show-hn.ts";
import { runXRepostersFinder } from "./x-reposters.ts";
import type { XSeed } from "./_x-types.ts";
import type { HarvestKnobs } from "./_x-engine.ts";
import type { FinderResult } from "./_types.ts";
import { checkPlayRouteReadiness } from "./_play-route.ts";
import { collectQueueBusinessAddress } from "@oneshot-gtm/plays";
import { researchNewQueueRows } from "./_product-research.ts";
import { researchNewQueueRowPeople } from "./_person-research.ts";
import { offerNewQueueRows } from "./queue-offer.ts";

import type { FinderSpendReservation } from "./_newsfeed.ts";

export interface TriggerSpec {
  name: string;
  defaultIntervalMs: number;
  defaultConfig: Record<string, unknown>;
  /** Whether new installs auto-enable this trigger. Default true. */
  enabledByDefault?: boolean;
  /**
   * Plain-English brief the strategist embeds in its system prompt. Describes
   * what the finder does + what each config key controls. Founder-facing too:
   * the chat references these so the founder doesn't have to know JSON shapes.
   */
  configBrief?: string;
  /**
   * Optional readiness gate. Return `{ready:false, reason}` when the stored
   * config lacks required founder-supplied inputs (e.g. github-topics without
   * `topics`). Consulted by the server's enable/run endpoints and by the watch
   * loop to avoid pointless runs. When absent, the trigger is always ready.
   */
  readiness?: (
    config: Record<string, unknown>,
  ) => { ready: true } | { ready: false; reason: string };
  run: (
    config: Record<string, unknown>,
    reservation?: FinderSpendReservation,
  ) => Promise<FinderResult>;
}

/** Run a finder, then attach product context to only the pending rows it created. */
export async function runFinderWithProductResearch(
  spec: TriggerSpec,
  config: Record<string, unknown>,
  reservation?: FinderSpendReservation,
  paymentReservationId = reservation?.paymentReservationId,
): Promise<FinderResult> {
  const ledger = getLedger();
  const afterId = ledger.latestQueueId();
  // The trigger's channel order, seen by the shared contact step for this run.
  const channels =
    parseChannels(config["channels"]) ??
    (spec.name === "audience-influencers" && Array.isArray(config["channels"]) ? [] : null);
  // One hold budget per run: a held lookup skips its candidate, and the
  // third new hold (or any hold that cannot be skipped) ends the run.
  const result = await withPaymentSpendReservation(paymentReservationId, () =>
    withHoldBudget(async () =>
      stampHeld(await withFinderChannels(channels, () => spec.run(config, reservation))),
    ),
  );
  // A payment halt also stops product/person research, address lookup and offer work.
  // Influencers use their own audience/post pipeline.
  if (result.stopPaid || spec.name === "audience-influencers") return result;
  await researchNewQueueRows({
    afterId,
    result,
    enabled: config["productResearch"] !== false,
    priorSdkCostUsd: result.sdkCostUsd ?? result.costUsd,
    ...(typeof config["maxCostUsd"] === "number"
      ? { maxCostUsd: config["maxCostUsd"] as number }
      : {}),
  });
  let mailCost = 0;
  for (const row of ledger.listPendingQueueAfterId(afterId)) {
    const remaining =
      typeof config["maxCostUsd"] === "number"
        ? Math.max(0, config["maxCostUsd"] - (result.sdkCostUsd ?? result.costUsd) - mailCost)
        : 1;
    mailCost += await collectQueueBusinessAddress(row.id, remaining);
  }
  result.costUsd += mailCost;
  if (result.sdkCostUsd !== undefined) result.sdkCostUsd += mailCost;
  // Last, because it is the slow stage (minutes per person): the fast facts
  // above land first and the rows are reviewable while this completes.
  await researchNewQueueRowPeople({
    afterId,
    result,
    enabled: config["personResearch"] !== false,
    liveProfile: config["linkedinProfileRead"] !== false,
    // mailCost is already in both baselines (lines above); do not add it twice.
    priorSdkCostUsd: result.sdkCostUsd ?? result.costUsd,
    ...(typeof config["maxCostUsd"] === "number"
      ? { maxCostUsd: config["maxCostUsd"] as number }
      : {}),
  });
  // After every research stage, so the offer is written from all of it. A
  // row the product stage left without company pages is read once more.
  await offerNewQueueRows({
    afterId,
    result,
    research: {
      enabled: config["productResearch"] !== false,
      ...(typeof config["maxCostUsd"] === "number"
        ? { maxCostUsd: config["maxCostUsd"] as number }
        : {}),
    },
  });
  return result;
}

export type Readiness = { ready: true } | { ready: false; reason: string };

/**
 * Rotation cursor for `hiring-signal` / `job-change`'s company-batch split
 * (issue #708): `runFinderWithProductResearch`'s two callers stamp
 * `_triggerBatchSeq` onto the resolved config with the trigger's PRE-run
 * `company_batch_seq` (0 for a trigger's first-ever run) before invoking
 * `spec.run`, so a config that spans several company batches starts at a
 * different batch each run without any new persisted cursor state beyond
 * the counter itself. `company_batch_seq` is a monotonic per-trigger
 * counter that `updateTriggerLastPoll` increments by exactly 1 on every
 * completed run, so `cursor mod batchCount` visits every batch index in
 * turn before repeating: unlike the previous `last_polled_at` epoch-ms
 * cursor, whose value modulo the batch count could repeat across
 * successive runs (e.g. whenever the batch count divides the elapsed
 * milliseconds). Never itself persisted: `storedTriggerConfig`/
 * `defaultConfig` never carry this key, and nothing serializes the mutated
 * config back to `config_json`.
 */
export function companyBatchCursorFor(config: Record<string, unknown>): number {
  const cursor = config["_triggerBatchSeq"];
  return typeof cursor === "number" && Number.isFinite(cursor) ? cursor : 0;
}

/**
 * Worst-case spend estimate for reserving against the daily ceiling before a
 * trigger fires. Reads `maxCostUsd` (every finder's SDK/LLM cap) plus, for
 * x-reposters, `maxSpendPerRun` (its separate X-read meter). The two are
 * independent budgets on that one finder, so both must be held. Falls back
 * to `DEFAULT_SPEND_RESERVATION_USD` for a finder with neither configured
 * (e.g. `breakup-revive`, which is ledger-only and spends nothing) so a
 * free finder can't starve the day's reservation slot for a paid one.
 */
/**
 * A saved audience-influencers dry run buys nothing, so it neither needs
 * budget headroom nor holds a reservation. Other finders force dryRun off,
 * so a stored dryRun on them still runs, and reserves, for real.
 */
function isSpendFreeRun(spec: TriggerSpec, config: Record<string, unknown>): boolean {
  return spec.name === "audience-influencers" && config["dryRun"] === true;
}

/** The run's daily-spend reservation; a spend-free run holds none. */
function reserveTriggerSpend(
  spec: TriggerSpec,
  config: Record<string, unknown>,
  claim: string,
):
  | { granted: true; id?: number; release: () => void; finderSpend?: FinderSpendReservation }
  | { granted: false; reason: string } {
  if (isSpendFreeRun(spec, config)) return { granted: true, release: () => {} };
  const estimate =
    spec.name === "audience-influencers"
      ? audienceInfluencersMaxCost(config["maxCostUsd"])
      : estimatedTriggerSpendUsd(config);
  let reserved;
  try {
    reserved = tryReserveDailySpend(estimate);
  } catch (error) {
    return {
      granted: false,
      reason: `daily spend admission unavailable: ${(error as Error).message ?? "unknown error"}`,
    };
  }
  if (
    !reserved.granted ||
    !(
      spec.name === "audience-influencers" ||
      (spec.name === "local-business" && config["engine"] === "local")
    )
  )
    return reserved;

  // These finders stop on an outstanding purchase; its receipt can outlive the run.
  let lastPurchase: Promise<unknown> | undefined;
  return {
    granted: true,
    id: reserved.id,
    finderSpend: {
      paymentReservationId: reserved.id,
      isActive: () =>
        Date.now() < Math.min(reserved.expiresAtMs, Date.parse(claim) + MAX_RUN_AGE_MS) &&
        getLedger().getTrigger(spec.name)?.running_started_at === claim,
      hold: (live) => {
        lastPurchase = live;
      },
    },
    release: () => {
      if (lastPurchase) void lastPurchase.then(reserved.release, reserved.release);
      else reserved.release();
    },
  };
}

export function estimatedTriggerSpendUsd(config: Record<string, unknown>): number {
  const maxCostUsd = typeof config["maxCostUsd"] === "number" ? config["maxCostUsd"] : 0;
  const maxSpendPerRun =
    typeof config["maxSpendPerRun"] === "number" ? config["maxSpendPerRun"] : 0;
  const total = maxCostUsd + maxSpendPerRun;
  return total > 0 ? total : DEFAULT_SPEND_RESERVATION_USD;
}

/** local-business's opt-in `engine: local` counts; unset keeps one search over every location. */
export const LOCAL_ENGINE_COUNTS = ["locationsPerRun", "minSites"] as const;

/** A whole number from 1 to 1000: what `locationsPerRun` and `minSites` accept. */
export function isLocalEngineCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 1000;
}

/** `titleSearchesPerDomain` from 0 to 1000: unlike the counts above, `0` turns its searches off. */
export function isTitleSearchesPerDomain(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1000;
}

/** A config value as a list of non-blank strings: anything else reads as empty. */
function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];
}

/**
 * `teamPagePaths` when the trigger sets a list (`[]` included, which turns the
 * fallback off), and `teamPageFirstListed` when it is `true`.
 */
function teamPageOpts(cfg: Record<string, unknown>): {
  teamPagePaths?: string[];
  teamPageFirstListed?: true;
} {
  return {
    ...(Array.isArray(cfg["teamPagePaths"])
      ? { teamPagePaths: stringList(cfg["teamPagePaths"]) }
      : {}),
    ...(cfg["teamPageFirstListed"] === true ? { teamPageFirstListed: true as const } : {}),
  };
}

/**
 * github-topics `vendors` as readiness counts them and the run matches them:
 * trimmed, blanks dropped, one entry per name ignoring case (the first
 * spelling kept). Matching is case-insensitive, so case adds nothing.
 */
export function githubTopicsVendors(cfg: Record<string, unknown>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of stringList(cfg["vendors"])) {
    const name = v.trim();
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/**
 * github-topics `minVendors` for both readiness and the run: a number or a
 * numeric string, rounded down, at least 1; anything else is the default 2.
 */
export function githubTopicsMinVendors(cfg: Record<string, unknown>): number {
  const raw = cfg["minVendors"];
  const n =
    typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 2;
}

/** Evaluate a spec's readiness fn (defaulting to ready when absent). */
export function checkReadiness(spec: TriggerSpec, config: Record<string, unknown>): Readiness {
  if (!spec.readiness) return { ready: true };
  try {
    return spec.readiness(config);
  } catch {
    // A throwing readiness fn shouldn't bring down the watch loop; treat as
    // not-ready with a generic reason so the founder sees *something*.
    return { ready: false, reason: "readiness check threw" };
  }
}

const ONE_HOUR = 3600 * 1000;
/**
 * Both post-finder research stages default on. `productResearch` reads the
 * prospect's own pages; `personResearch` resolves the person's CURRENT role
 * and employer from their public work history (deepResearchPerson, ~$0.05,
 * minutes) plus one company lookup (~$0.005), re-judges the person gate on
 * it, and lands the facts in the dossier. Either key set to `false` on a
 * trigger config turns that stage off; a stored config that predates a key
 * behaves as `true`.
 */
const RESEARCH_DEFAULT = {
  productResearch: true,
  personResearch: true,
  linkedinProfileRead: true,
  personNewsfeed: true,
} as const;
const PERSON_RESEARCH_BRIEF =
  'personResearch (default true): after the run, each new row with a profile URL gets its current title and employer from the person\'s work history (~$0.055/row, minutes), the person gate is re-judged on it, and the facts land in the dossier; counts against maxCostUsd, and "Run now" takes longer while it completes.';

/**
 * Default for new installs: every known accelerator at its most recent
 * cohort, resolved from the date at run time, so it never goes stale. YC runs
 * four batches a year, so its two most recent are searched.
 */
export const DEFAULT_ACCELERATORS: Array<{ id: string; recent?: number }> = [
  { id: "yc", recent: 2 },
  { id: "spc" },
  { id: "neo" },
  { id: "antler" },
  { id: "techstars" },
  { id: "500-global" },
  { id: "ai-grant" },
  { id: "hf0" },
  { id: "a16z-speedrun" },
];

/**
 * A source's `verify`: names trimmed (none → no check), `via` limited to
 * the two known kinds, default `subprocessors`.
 */
export function listPageVerify(raw: unknown): SignalVerifyConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const names = (Array.isArray(r["names"]) ? r["names"] : [])
    .filter((n): n is string => typeof n === "string")
    .map((n) => n.trim())
    .filter(Boolean);
  if (names.length === 0) return null;
  const via = (Array.isArray(r["via"]) ? r["via"] : []).filter(
    (v): v is VerifyVia => v === "subprocessors" || v === "mentions",
  );
  return { names, via: via.length > 0 ? [...new Set(via)] : ["subprocessors"] };
}

/**
 * One `list-page` source read from config, with what is wrong with it. A
 * source is either `{url, signal, verify?}` (an http(s) page to read) or
 * `{companies, signal}` (companies written inline, each a name and a
 * domain). `source` is null when it cannot run; an inline company that is
 * missing a name or a domain is left out and reported.
 */
export function parseListPageSource(
  raw: unknown,
  at: string,
): { source: ListPageSource | null; errors: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      source: null,
      errors: [`${at}: must be an object: {url, signal} or {companies, signal}`],
    };
  }
  const r = raw as Record<string, unknown>;
  const errors: string[] = [];
  const signal = typeof r["signal"] === "string" ? r["signal"].trim() : "";
  if (!signal) errors.push(`${at}: \`signal\` is required (what being on this list means)`);
  const hasUrl = r["url"] !== undefined && r["url"] !== null && r["url"] !== "";
  const hasCompanies = r["companies"] !== undefined && r["companies"] !== null;
  if (hasUrl === hasCompanies) {
    errors.push(
      `${at}: set exactly one of \`url\` (a page to read) or \`companies\` (companies written inline)`,
    );
    return { source: null, errors };
  }

  if (hasUrl) {
    const url = typeof r["url"] === "string" ? r["url"].trim() : "";
    let parsed: string | null = null;
    if (/^https?:\/\//i.test(url)) {
      try {
        parsed = new URL(url).toString();
      } catch {
        parsed = null;
      }
    }
    if (!parsed) errors.push(`${at}: \`url\` must be an http(s) URL`);
    if (!parsed || !signal) return { source: null, errors };
    const verify = listPageVerify(r["verify"]);
    return { source: { url: parsed, signal, ...(verify ? { verify } : {}) }, errors };
  }

  if (r["verify"] !== undefined) {
    errors.push(
      `${at}: \`verify\` checks a page someone else compiled; drop it from a \`companies\` list`,
    );
  }
  if (!Array.isArray(r["companies"]) || r["companies"].length === 0) {
    errors.push(`${at}: \`companies\` must be a non-empty list of {name, domain}`);
    return { source: null, errors };
  }
  const companies: ListPageInlineCompany[] = [];
  for (const [i, item] of (r["companies"] as unknown[]).entries()) {
    const where = `${at}.companies[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`${where}: must be an object: {name, domain, signal?}`);
      continue;
    }
    const c = item as Record<string, unknown>;
    const name = typeof c["name"] === "string" ? c["name"].trim() : "";
    const rawDomain = typeof c["domain"] === "string" ? c["domain"].trim() : "";
    const domain = sanitizeCompanyDomain(rawDomain);
    const label = name ? `${where} (${name})` : where;
    let ok = true;
    if (!name) {
      errors.push(`${where}: \`name\` is required`);
      ok = false;
    }
    if (!rawDomain) {
      errors.push(`${label}: \`domain\` is required (the company's own site, e.g. alpha.example)`);
      ok = false;
    } else if (!domain) {
      errors.push(`${label}: \`${rawDomain}\` is not a domain (e.g. alpha.example)`);
      ok = false;
    }
    if (c["signal"] !== undefined && typeof c["signal"] !== "string") {
      errors.push(`${label}: \`signal\` must be text`);
      ok = false;
    }
    if (!ok || !domain) continue;
    const own = typeof c["signal"] === "string" ? c["signal"].trim() : "";
    companies.push({ name, domain, ...(own ? { signal: own } : {}) });
  }
  if (!signal || companies.length === 0) return { source: null, errors };
  return { source: { companies, signal }, errors };
}

/** `list-page` sources that can run; the broken ones are left out (see `listPageSourceErrors`). */
export function listPageSources(cfg: Record<string, unknown>): ListPageSource[] {
  const raw = Array.isArray(cfg["sources"]) ? (cfg["sources"] as unknown[]) : [];
  return raw
    .map((item, i) => parseListPageSource(item, `sources[${i}]`).source)
    .filter((s): s is ListPageSource => s !== null);
}

/** Everything wrong with a `list-page` config's `sources`, one readable line each. */
export function listPageSourceErrors(cfg: Record<string, unknown>): string[] {
  const raw = cfg["sources"];
  if (raw === undefined) return [];
  if (!Array.isArray(raw))
    return ["sources: must be a list of {url, signal} or {companies, signal}"];
  return raw.flatMap((item, i) => parseListPageSource(item, `sources[${i}]`).errors);
}

export const TRIGGERS: TriggerSpec[] = [
  {
    name: "community-buyer-threads",
    enabledByDefault: false,
    defaultIntervalMs: 6 * ONE_HOUR,
    defaultConfig: {
      keywords: [],
      competitors: [],
      platforms: ["hacker-news", "reddit"],
      sinceDays: 7,
      limit: 25,
      maxCostUsd: 5,
      productResearch: false,
      personResearch: false,
      linkedinProfileRead: false,
      personNewsfeed: false,
    },
    configBrief:
      "Find public Reddit and Hacker News requests for recommendations, comparisons and replacements. Configure keywords (category phrases), competitors (names), platforms (reddit/hacker-news), sinceDays (7), limit (25), maxCostUsd (5). Requires keywords or competitors. Queues thread evidence for review; approve and drain community-reply to draft a helpful public reply. Open thread, Copy reply, then Mark posted after posting yourself. No email needed, automatic comments or email cadence. Reddit uses OneShot search/read; HN search is public and needs no key. Product/person research and newsfeed default off. Drafting needs founder name, product description and verified product brief in Setup.",
    readiness: (cfg) => {
      const terms = [cfg["keywords"], cfg["competitors"]]
        .flatMap((v) => (Array.isArray(v) ? v : []))
        .filter((v) => typeof v === "string" && v.trim());
      if (!terms.length || terms.length > 20)
        return { ready: false, reason: "set 1–20 keywords or competitors" };
      const platforms = cfg["platforms"];
      if (
        platforms !== undefined &&
        (!Array.isArray(platforms) || !platforms.length || !platforms.every(isCommunityPlatform))
      )
        return { ready: false, reason: "platforms must contain reddit or hacker-news" };
      for (const [key, max] of [
        ["sinceDays", 365],
        ["limit", 200],
      ] as const) {
        const value = cfg[key];
        if (
          value !== undefined &&
          (typeof value !== "number" ||
            !Number.isFinite(value) ||
            value <= 0 ||
            value > max ||
            (key === "limit" && !Number.isInteger(value)))
        )
          return { ready: false, reason: `invalid ${key}` };
      }
      if (
        cfg["maxCostUsd"] !== undefined &&
        (typeof cfg["maxCostUsd"] !== "number" ||
          !Number.isFinite(cfg["maxCostUsd"]) ||
          cfg["maxCostUsd"] < 0)
      )
        return { ready: false, reason: "invalid maxCostUsd" };
      return { ready: true };
    },
    run: (cfg) =>
      runCommunityBuyerThreadsFinder({
        dryRun: false,
        keywords: Array.isArray(cfg["keywords"])
          ? cfg["keywords"].filter((v): v is string => typeof v === "string")
          : [],
        competitors: Array.isArray(cfg["competitors"])
          ? cfg["competitors"].filter((v): v is string => typeof v === "string")
          : [],
        platforms: Array.isArray(cfg["platforms"])
          ? cfg["platforms"].filter(isCommunityPlatform)
          : ["hacker-news", "reddit"],
        sinceDays: (cfg["sinceDays"] as number) ?? 7,
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
      }),
  },
  {
    name: "show-hn",
    enabledByDefault: false,
    defaultIntervalMs: 6 * ONE_HOUR,
    defaultConfig: { ...RESEARCH_DEFAULT, sinceDays: 1, limit: 25, maxCostUsd: 5 },
    configBrief:
      "Polls Hacker News Algolia for recent Show HN posts, ICP-filters them, enriches founder contact, and enqueues them for review. Config: `sinceDays` (lookback window, default 1), `limit` (max kept, default 25), `maxCostUsd` (per-run spend cap), `minPoints` (upvote floor, default 5 — posts below it drop as low-signal). Use this source only when your buyers launch on Hacker News; these defaults apply to that audience — bump sinceDays to 7+ if your ICP is niche enough that daily volume is thin. STRATEGIST NOTE: minPoints is a MOTION choice, not noise control — selling a paid product, keep ≥5 (traction = budget); driving adoption of a founder tool, drop to 1-2 (the quiet launch IS the pain signal).",
    run: (cfg) =>
      runShowHnFinder({
        dryRun: false,
        sinceDays: (cfg["sinceDays"] as number) ?? 1,
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
        ...(typeof cfg["minPoints"] === "number" ? { minPoints: cfg["minPoints"] as number } : {}),
      }),
  },
  {
    name: "accelerator-batch",
    defaultIntervalMs: 24 * ONE_HOUR,
    enabledByDefault: false,
    // Every known incubator × {latest, previous-latest}; editable in /queue.
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      accelerators: DEFAULT_ACCELERATORS,
      yourEdge: "",
      limit: 25,
      maxCostUsd: 15,
    },
    configBrief:
      'Sweeps accelerators at their most recent cohort in one run. Config: `accelerators` (array of `{id, recent?}` — ids yc, spc, neo, antler, techstars, 500-global, ai-grant, hf0, a16z-speedrun; `recent` = how many of its latest cohorts, default 1; the cohort is resolved from the date at run time, so the list never goes stale; defaults to all of them, YC at 2), optional `cohorts` (array of `{cohort, cohortLabel}` to pin specific cohorts; combined with `accelerators`), optional `cohort` + `cohortLabel` (legacy single-cohort shape; still accepted), optional `adapter` (`yc-oss` | `websearch`; auto-picked per cohort — yc-* tags use the free yc-oss/api directory, everything else falls back to web search), `yourEdge` (REQUIRED. Observations the founder actually made, never a pitch: several `//`-separated angles, each opening with who it fits (e.g. *For a founder selling to clinics —*), then either a lesson (a named failure and what was learned) or an opportunity (what this reader could do that their peers cannot yet, resting on one concrete capability or number, never an unbacked outcome). Optional `firstTouchFormat` (`standard` default, `brief`, or `split` with `firstTouchSplit` 0 to 1) tests a 3-sentence first email against the standard one; results show per arm in the trigger editor. Optional `angleAssignment` (`fit` default, or `arm`) gives each prospect one angle by an even, stable split instead of by fit, and keeps it through the follow-ups, so the angles can be compared like for like; arm results show in the same editor. The tool picks ONE per prospect in code; the email never sees the others; stamped onto every enqueued row so rows draft inline), `limit` (global enqueue cap across all cohorts), `maxCostUsd`. Per-cohort failures (spotty incubator, network blip) log and continue; the run only halts when EVERY cohort returns 0 candidates. AFFILIATION: the batch is a TIMING signal about the prospect (fresh money, demo-day clock, no distribution) and the honest answer to "how did you find me" — it is NOT a relationship the sender has. There is no sender-cohort setting here on purpose; if the founder genuinely did an accelerator, `founderCohort` in config (Setup → social proof) turns on the peer angle, and blank — the default — writes as the outsider the sender is. STRATEGIST DUTY: when the founder\'s ICP overlaps strongly with one incubator population, narrow `accelerators` rather than sweeping all of them — e.g. a developer tool for AI startups → keep `yc` + `ai-grant`, drop the rest; a tool for consumer-app founders → `yc` + `a16z-speedrun`. `cohorts` is combined with `accelerators`, so narrowing `cohorts` alone narrows nothing.',
    readiness: (cfg) => {
      const cohorts = Array.isArray(cfg["cohorts"]) ? cfg["cohorts"] : null;
      const accelerators = Array.isArray(cfg["accelerators"]) ? cfg["accelerators"] : null;
      const legacyCohort =
        typeof cfg["cohort"] === "string" ? (cfg["cohort"] as string).trim() : "";
      if (
        (!cohorts || cohorts.length === 0) &&
        (!accelerators || accelerators.length === 0) &&
        legacyCohort.length === 0
      ) {
        return {
          ready: false,
          reason: "set `accelerators[]` (or `cohorts[]`)",
        };
      }
      // Deliberately NOT gated on a sender cohort. That gate is what made
      // installs invent one to get the finder running, and the email then
      // claimed a batch the founder was never in. Affiliation is optional and
      // lives in config; what the email actually needs is something true to say.
      const edge = cfg["yourEdge"];
      if (typeof edge !== "string" || edge.trim().length === 0) {
        return {
          ready: false,
          reason: "set `yourEdge` — what you'd tell a founder fresh out of a batch",
        };
      }
      return { ready: true };
    },
    run: (cfg) => {
      // Multi-cohort path: new `cohorts` array wins. Filter to well-formed
      // entries so a single malformed row doesn't kill the run.
      const cohortsRaw = Array.isArray(cfg["cohorts"]) ? (cfg["cohorts"] as unknown[]) : [];
      const cohorts: CohortEntry[] = cohortsRaw
        .map((entry) => {
          if (!entry || typeof entry !== "object") return null;
          const e = entry as Record<string, unknown>;
          const cohort = typeof e["cohort"] === "string" ? e["cohort"].trim() : "";
          if (cohort.length === 0) return null;
          const labelRaw =
            typeof e["cohortLabel"] === "string" ? (e["cohortLabel"] as string).trim() : "";
          const cohortLabel = labelRaw.length > 0 ? labelRaw : deriveCohortLabel(cohort);
          return { cohort, cohortLabel };
        })
        .filter((e): e is CohortEntry => e !== null);

      // Legacy single-cohort path: only used when `cohorts` is empty/missing.
      const legacyCohort = typeof cfg["cohort"] === "string" ? (cfg["cohort"] as string) : "";
      const legacyLabel =
        typeof cfg["cohortLabel"] === "string" ? (cfg["cohortLabel"] as string) : "";

      const acceleratorsRaw = Array.isArray(cfg["accelerators"])
        ? (cfg["accelerators"] as unknown[])
        : [];
      const accelerators = acceleratorsRaw
        .map((e) => {
          if (typeof e === "string") return { id: e };
          if (!e || typeof e !== "object") return null;
          const o = e as Record<string, unknown>;
          if (typeof o["id"] !== "string" || !o["id"].trim()) return null;
          const sel: { id: string; recent?: number } = { id: o["id"].trim() };
          if (typeof o["recent"] === "number" && o["recent"] > 0) sel.recent = o["recent"];
          return sel;
        })
        .filter((e): e is { id: string; recent?: number } => e !== null);

      return runAcceleratorBatchFinder({
        dryRun: false,
        ...(accelerators.length > 0 ? { accelerators } : {}),
        ...(cohorts.length > 0 ? { cohorts } : {}),
        ...(cohorts.length === 0 && accelerators.length === 0 && legacyCohort.trim().length > 0
          ? { cohort: legacyCohort, cohortLabel: legacyLabel }
          : {}),
        ...(cfg["adapter"] === "yc-oss" || cfg["adapter"] === "websearch"
          ? { adapter: cfg["adapter"] as "yc-oss" | "websearch" }
          : {}),
        // Stamped onto every enqueued row so the play drafts inline without a
        // run-level value: same shape as github-topics. Readiness gates it.
        ...(typeof cfg["yourEdge"] === "string" ? { yourEdge: cfg["yourEdge"] as string } : {}),
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 15,
      });
    },
  },
  {
    name: "post-funding-auto",
    enabledByDefault: false,
    defaultIntervalMs: 12 * ONE_HOUR,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      autoRounds: ["Seed", "Series A"],
      autoSinceDays: 7,
      yourEdge: "",
      limit: 25,
      maxCostUsd: 5,
    },
    configBrief:
      "Auto-discovers funding announcements via webSearch, extracts company + founder, ICP-filters. Config: `autoRounds` (e.g. ['Seed','Series A','Series B'] — match what your ICP actually buys at), `autoIndustry` (optional industry hint to bias the search query — derive from the ICP), `autoSinceDays` (lookback, default 7), `limit`, `maxCostUsd`. Tune autoRounds to skip stages that won't buy yet. `play` (optional: set to `design-partner-loi` to route rows to that play's institutional register instead of post-funding's founder-to-founder one — for a founder/exec at a company that has actually become a large organization, e.g. a VP of Engineering at a 2,000-person software company) + `buyerType` (REQUIRED when `play` is set: `enterprise` | `government` | `hardware`) + `yourEdge` (also required when `play` is set — post-funding otherwise drafts from the round details alone).",
    readiness: (cfg) => checkPlayRouteReadiness(cfg, "yourEdge") ?? { ready: true },
    run: (cfg) =>
      runPostFundingFinder({
        dryRun: false,
        auto: true,
        autoRounds: (cfg["autoRounds"] as string[]) ?? ["Seed", "Series A"],
        ...(typeof cfg["autoIndustry"] === "string"
          ? { autoIndustry: cfg["autoIndustry"] as string }
          : {}),
        autoSinceDays: (cfg["autoSinceDays"] as number) ?? 7,
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
        ...(typeof cfg["yourEdge"] === "string" ? { yourEdge: cfg["yourEdge"] as string } : {}),
        ...(typeof cfg["play"] === "string" ? { play: cfg["play"] as string } : {}),
        ...(typeof cfg["buyerType"] === "string" ? { buyerType: cfg["buyerType"] as string } : {}),
      }),
  },
  // Opt-in: these finders need founder-supplied personas/roles/podcasts to be
  // useful, so they ship disabled. Enable from /queue → Triggers.
  {
    name: "job-change",
    defaultIntervalMs: 24 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      personas: [] as string[],
      yourEdge: "",
      sinceDays: 14,
      limit: 25,
      maxCostUsd: 5,
    },
    configBrief:
      "Searches for 'joined X as Y' job-change announcements, ICP-filters, enriches the new email. Config: `personas` (REQUIRED, empty by default: the roles whose JOB CHANGE represents a buying moment for THIS product — not generic 'VP Eng' unless that's actually who buys; e.g. 'Founding Engineer' for a developer tool, 'Service Manager' for a field-service dispatch app, 'CISO' for an enterprise security product), `companies` (optional whitelist of companies to bias toward — a long list is automatically split into several queries that stay under the search engine's length limit, with the starting batch rotating run to run so it isn't always scanned from the top), `yourEdge` (REQUIRED. Observations the founder actually made, never a pitch: several `//`-separated angles, each opening with who it fits (e.g. *For a founder selling to clinics —*), then either a lesson (a named failure and what was learned) or an opportunity (what this reader could do that their peers cannot yet, resting on one concrete capability or number, never an unbacked outcome). Optional `firstTouchFormat` (`standard` default, `brief`, or `split` with `firstTouchSplit` 0 to 1) tests a 3-sentence first email against the standard one; results show per arm in the trigger editor. Optional `angleAssignment` (`fit` default, or `arm`) gives each prospect one angle by an even, stable split instead of by fit, and keeps it through the follow-ups, so the angles can be compared like for like; arm results show in the same editor. The tool picks ONE per prospect in code; the email never sees the others; here each angle is what a specific move makes newly relevant), `sinceDays` (lookback, default 14), `limit`, `maxCostUsd`. Strong personas matter more than long lists. `play` (optional: set to `design-partner-loi` to route rows to that play's institutional register instead of job-change's founder-to-founder one — for a move into a large organization, e.g. a new CISO at a regional bank) + `buyerType` (REQUIRED when `play` is set: `enterprise` | `government` | `hardware`).",
    readiness: (cfg) => {
      if (stringList(cfg["personas"]).length === 0) {
        return {
          ready: false,
          reason: "set `personas` — roles whose job change is a buying moment for your product",
        };
      }
      const edge = cfg["yourEdge"];
      if (!(typeof edge === "string" && edge.trim().length > 0)) {
        return { ready: false, reason: "set `yourEdge` — what the move makes newly relevant" };
      }
      return checkPlayRouteReadiness(cfg, "yourEdge") ?? { ready: true };
    },
    run: (cfg) =>
      runJobChangeFinder({
        dryRun: false,
        ...(Array.isArray(cfg["personas"]) ? { personas: cfg["personas"] as string[] } : {}),
        ...(Array.isArray(cfg["companies"]) ? { companies: cfg["companies"] as string[] } : {}),
        ...(typeof cfg["yourEdge"] === "string" ? { yourEdge: cfg["yourEdge"] as string } : {}),
        sinceDays: (cfg["sinceDays"] as number) ?? 14,
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
        companyBatchCursor: companyBatchCursorFor(cfg),
        ...(typeof cfg["play"] === "string" ? { play: cfg["play"] as string } : {}),
        ...(typeof cfg["buyerType"] === "string" ? { buyerType: cfg["buyerType"] as string } : {}),
      }),
  },
  {
    name: "hiring-signal",
    defaultIntervalMs: 24 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      roles: [] as string[],
      sinceDays: 14,
      limit: 25,
      maxCostUsd: 5,
    },
    configBrief:
      "Scans job boards for open roles that signal the company would buy THIS product. Config: `sites` (job-board hosts to search; default Greenhouse / Lever / Workable / Ashby — the boards funded companies post on; add `workatastartup.com`, YC's own board, for companies with no GTM yet, i.e. the ones posting a first intern or generalist), `roles` (REQUIRED, empty by default: job titles whose existence implies a need for the product, e.g. 'Platform Engineer' for a developer tool, 'Front Desk Coordinator' for a dental-practice app, 'Security Architect' for an enterprise security product — pick the stage as much as the function: 'GTM Intern' or 'Founder's Associate' says no sales team exists yet, 'Head of Sales' says it already does), `companies` (optional whitelist — a long list is automatically split into several queries that stay under the search engine's length limit, with the starting batch rotating run to run so it isn't always scanned from the top), `yourClaim` (REQUIRED. Observations the founder actually made, never a pitch: several `//`-separated angles, each opening with who it fits (e.g. *For a founder selling to clinics —*), then either a lesson (a named failure and what was learned) or an opportunity (what this reader could do that their peers cannot yet, resting on one concrete capability or number, never an unbacked outcome). Optional `firstTouchFormat` (`standard` default, `brief`, or `split` with `firstTouchSplit` 0 to 1) tests a 3-sentence first email against the standard one; results show per arm in the trigger editor. Optional `angleAssignment` (`fit` default, or `arm`) gives each prospect one angle by an even, stable split instead of by fit, and keeps it through the follow-ups, so the angles can be compared like for like; arm results show in the same editor. The tool picks ONE per prospect in code; the email never sees the others; here each angle is the specific piece of the first 90 days in that role it collapses), `sinceDays`, `limit`, `maxCostUsd`. The roles + yourClaim angles need to be tightly coupled to the product. `play` (optional: set to `design-partner-loi` to route rows to that play's institutional register instead of hiring-signal's founder-to-founder one — for a hire at a large organization, e.g. a Director of Operations at a 300-location dental group) + `buyerType` (REQUIRED when `play` is set: `enterprise` | `government` | `hardware`).",
    readiness: (cfg) => {
      if (stringList(cfg["roles"]).length === 0) {
        return {
          ready: false,
          reason: "set `roles` — job titles whose opening means a company needs your product",
        };
      }
      const claim = typeof cfg["yourClaim"] === "string" ? (cfg["yourClaim"] as string).trim() : "";
      if (claim.length === 0) {
        return { ready: false, reason: "set `yourClaim` (your one-line pitch)" };
      }
      return checkPlayRouteReadiness(cfg, "yourClaim") ?? { ready: true };
    },
    run: (cfg) =>
      runHiringSignalFinder({
        dryRun: false,
        roles: stringList(cfg["roles"]),
        ...(Array.isArray(cfg["companies"]) ? { companies: cfg["companies"] as string[] } : {}),
        ...(Array.isArray(cfg["sites"]) ? { sites: cfg["sites"] as string[] } : {}),
        ...(typeof cfg["yourClaim"] === "string" ? { yourClaim: cfg["yourClaim"] as string } : {}),
        sinceDays: (cfg["sinceDays"] as number) ?? 14,
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
        companyBatchCursor: companyBatchCursorFor(cfg),
        ...(typeof cfg["play"] === "string" ? { play: cfg["play"] as string } : {}),
        ...(typeof cfg["buyerType"] === "string" ? { buyerType: cfg["buyerType"] as string } : {}),
      }),
  },
  {
    name: "podcast-guest",
    defaultIntervalMs: 24 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      podcasts: [] as string[],
      sinceDays: 21,
      skipRead: false,
      yourEdge: "",
      limit: 25,
      maxCostUsd: 5,
    },
    configBrief:
      "Discovers recent podcast guests, ICP-filters, enriches their email. Config: `podcasts` (REQUIRED, empty by default: shows whose guests are the founder's buyers, e.g. engineering-leadership shows for a developer tool, dental practice-management shows for a dental-practice app, CISO interview shows for an enterprise security product), `sinceDays` (default 21), `skipRead` (skip per-episode webRead for cheaper but less accurate runs), `limit`, `maxCostUsd`. Podcast list is the leverage — narrow + on-target beats broad. `play` (optional: set to `design-partner-loi` to route rows to that play's institutional register instead of podcast-guest's founder-to-founder one — for a guest who leads at a large organization, e.g. a Head of Security at a national retailer) + `buyerType` (REQUIRED when `play` is set: `enterprise` | `government` | `hardware`) + `yourEdge` (also required when `play` is set — podcast-guest otherwise drafts from the hook quote alone).",
    readiness: (cfg) => {
      if (stringList(cfg["podcasts"]).length === 0) {
        return { ready: false, reason: "set `podcasts` — shows your buyers listen to" };
      }
      return checkPlayRouteReadiness(cfg, "yourEdge") ?? { ready: true };
    },
    run: (cfg) =>
      runPodcastGuestFinder({
        dryRun: false,
        podcasts: stringList(cfg["podcasts"]),
        sinceDays: (cfg["sinceDays"] as number) ?? 21,
        skipRead: cfg["skipRead"] === true,
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
        ...(typeof cfg["yourEdge"] === "string" ? { yourEdge: cfg["yourEdge"] as string } : {}),
        ...(typeof cfg["play"] === "string" ? { play: cfg["play"] as string } : {}),
        ...(typeof cfg["buyerType"] === "string" ? { buyerType: cfg["buyerType"] as string } : {}),
      }),
  },
  {
    // Luma upcoming-event hosts + featured guests: per-city page discovery
    // (webSearch fallback), keyword + LLM topic/ICP gate before any paid read,
    // attendees from Luma's public event JSON.
    name: "luma-events",
    defaultIntervalMs: 24 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      topics: [] as string[],
      cities: [] as string[],
      sinceDays: 14,
      yourEdge: "",
      limit: 25,
      maxCostUsd: 5,
    },
    configBrief:
      "Discovers upcoming Luma events from Luma's per-city pages, gates each event on the founder's topics + ICP (a free keyword pre-filter, then one LLM relevance call on the event name) BEFORE any paid read, then pitches the event's hosts + featured guests — Luma's public event JSON carries their LinkedIn/website, so contact resolution lands. Coverage per event: the hosts (always public) + up to ~10 featured guests when the organizer shows 'Who's Coming'. Each row is tagged Host or Guest and the email is drafted role-aware. Config: `topics` (REQUIRED, empty by default: phrases whose words must appear in / relate to the event name — e.g. ['platform engineering', 'kubernetes'] for a developer tool, ['hvac', 'home services'] for a field-service dispatch app, ['security leaders', 'CISO'] for an enterprise security product; they gate events, not search queries), `cities` (empty by default; major hubs work best — San Francisco, New York, LA, London, etc. map to Luma city feeds, paged past the city page's ~20 events; other cities fall back to webSearch), optional `calendars` (Luma calendar slugs, `cal-` ids or calendar URLs, read in full and ahead of the cities: a themed week such as a city's Tech Week lives on its own calendar with hundreds of events the city feed never lists; `cities` or `calendars` must be set), optional `fromDate` (ISO date, for a one-off backfill: accepts calendar events that started on or after it, including ones that already happened, which draft with a past-tense hook; remove it after the run), `yourEdge` (REQUIRED. Observations the founder actually made, never a pitch: several `//`-separated angles, each opening with who it fits (e.g. *For a founder selling to clinics —*), then either a lesson (a named failure and what was learned) or an opportunity (what this reader could do that their peers cannot yet, resting on one concrete capability or number, never an unbacked outcome). Optional `firstTouchFormat` (`standard` default, `brief`, or `split` with `firstTouchSplit` 0 to 1) tests a 3-sentence first email against the standard one; results show per arm in the trigger editor. Optional `angleAssignment` (`fit` default, or `arm`) gives each prospect one angle by an even, stable split instead of by fit, and keeps it through the follow-ups, so the angles can be compared like for like; arm results show in the same editor. The tool picks ONE per prospect in code; the email never sees the others; route on the attendee company and role, and the email tells it in the event's setting), `sinceDays` (forward-looking window in days — events further out than this are dropped), `limit`, `maxCostUsd`, optional `personGate` (`role` default; `affinity` when the topics ARE what the founder sells, so attending counts as fit and practitioners pass whatever their title). STRATEGIST DUTY: propose `topics` and `cities` from the ICP: align topics to where those buyers actually gather (engineers at a meetup ≠ owners at a trade mixer) and include the vocabulary event names actually use (e.g. 'meetup', 'hackathon', 'roundtable', 'mixer').",
    readiness: (cfg) => {
      const topics = Array.isArray(cfg["topics"]) ? cfg["topics"] : null;
      if (!topics || topics.filter((t) => typeof t === "string" && t.trim()).length === 0) {
        return {
          ready: false,
          reason:
            "set `topics` — words your buyers' event names use (e.g. ['hvac','home services'])",
        };
      }
      const named = (key: string): string[] =>
        Array.isArray(cfg[key])
          ? (cfg[key] as unknown[]).filter(
              (v): v is string => typeof v === "string" && v.trim().length > 0,
            )
          : [];
      // A calendar the finder can't parse would only log `calendar_failed`
      // on every run; refuse it here, where the founder sees the reason.
      // Every entry, blanks included: a blank is a config typo worth naming too.
      const badCalendars = (Array.isArray(cfg["calendars"]) ? (cfg["calendars"] as unknown[]) : [])
        .filter((ref) => typeof ref !== "string" || parseCalendarRef(ref) == null)
        .map((ref) => String(ref));
      if (badCalendars.length > 0) {
        return {
          ready: false,
          reason: `fix \`calendars\`: ${badCalendars.map((ref) => `'${ref}'`).join(", ")} is not a Luma calendar slug, cal- id or luma.com URL`,
        };
      }
      if (named("cities").length === 0 && named("calendars").length === 0) {
        return {
          ready: false,
          reason:
            "set `cities` (e.g. ['San Francisco']) or `calendars` (e.g. a Luma calendar slug)",
        };
      }
      const edge = cfg["yourEdge"];
      if (typeof edge !== "string" || edge.trim().length === 0) {
        return { ready: false, reason: "set `yourEdge` — one-line pitch for event attendees" };
      }
      return { ready: true };
    },
    run: (cfg) =>
      runLumaFinder({
        dryRun: false,
        ...(Array.isArray(cfg["topics"])
          ? {
              topics: (cfg["topics"] as unknown[]).filter(
                (t): t is string => typeof t === "string",
              ),
            }
          : {}),
        ...(Array.isArray(cfg["cities"])
          ? {
              cities: (cfg["cities"] as unknown[]).filter(
                (c): c is string => typeof c === "string",
              ),
            }
          : {}),
        ...(Array.isArray(cfg["calendars"])
          ? {
              calendars: (cfg["calendars"] as unknown[]).filter(
                (c): c is string => typeof c === "string",
              ),
            }
          : {}),
        ...(typeof cfg["fromDate"] === "string" && cfg["fromDate"].trim()
          ? { fromDate: cfg["fromDate"].trim() }
          : {}),
        ...(typeof cfg["yourEdge"] === "string" ? { yourEdge: cfg["yourEdge"] as string } : {}),
        sinceDays: (cfg["sinceDays"] as number) ?? 14,
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
        ...(cfg["personGate"] === "affinity" ? { personGate: "affinity" as const } : {}),
      }),
  },
  {
    // Local-registry finder over free, keyless public-registry APIs
    // (Socrata business-license open data + NPPES NPI + FMCSA Company
    // Census). Recent-issue lane
    // routes to new-business, the rest to free-pilot. Ships empty (no
    // portals/taxonomies/entityTypes configured) so
    // nothing fires until the founder or an industry pack (#458/#464) sets
    // a source.
    name: "local-registry",
    defaultIntervalMs: 24 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      portals: [] as SocrataPortalConfig[],
      naics: [] as string[],
      licenseTypes: [] as string[],
      taxonomies: [] as string[],
      states: [] as string[],
      entityTypes: [] as string[],
      minPowerUnits: null as number | null,
      maxPowerUnits: null as number | null,
      sinceDays: 60,
      freshnessDays: 21,
      yourEdge: "",
      limit: 25,
      maxCostUsd: 5,
    },
    configBrief:
      "Discovers newly-licensed or newly-enumerated main-street businesses over free, keyless public registries. Three sources, any combination may be configured: `portals` (array of {host, dataset, label} - a Socrata open-data business-license portal) filtered by `naics`/`licenseTypes`; `taxonomies` + `states` (NPPES NPI registry - taxonomy description like 'Dentist', 'Veterinarian', 'Chiropractor' crossed with 2-letter state codes); `entityTypes` (carrier/broker/freight-forwarder) + `states` + `minPowerUnits`/`maxPowerUnits` (FMCSA Company Census - the whole trucking/freight/3PL vertical, ~2.2M active entities; carries a published email on the record so there is no findEmail/verifyEmail spend at all, and the 10-100 power-unit fleet-size band is the segment that actually buys software). `sinceDays` (discovery window against the issue/enumeration/registration date, default 60) and `freshnessDays` (records inside this window route to the new-business play - nothing to rip out, the main-street equivalent of post-funding; everything else routes to free-pilot - clamped to sinceDays, default 21). `yourEdge` (REQUIRED. Observations the founder actually made, never a pitch: several `//`-separated angles, each opening with who it fits (e.g. *For a founder selling to clinics —*), then either a lesson (a named failure and what was learned) or an opportunity (what this reader could do that their peers cannot yet, resting on one concrete capability or number, never an unbacked outcome). Optional `firstTouchFormat` (`standard` default, `brief`, or `split` with `firstTouchSplit` 0 to 1) tests a 3-sentence first email against the standard one; results show per arm in the trigger editor. Optional `angleAssignment` (`fit` default, or `arm`) gives each prospect one angle by an even, stable split instead of by fit, and keeps it through the follow-ups, so the angles can be compared like for like; arm results show in the same editor. The tool picks ONE per prospect in code; the email never sees the others; for an owner-operator: plain words, no founder jargon, may reference why a shop is relevant, e.g. new to the neighborhood — NEVER a violation, a score, or a lapsed license, which the copy lint holds regardless). A dead portal or an empty taxonomy state pair logs and continues; the run only halts when EVERY configured source returns 0 records. socrata-license/nppes carry a business name + address but no email - each such candidate resolves a domain, phone and operating status via the SDK's `localResolve` (name + address) before falling through to the normal contact-resolution spine, and a business the index says has closed is dropped; fmcsa skips that entirely. STRATEGIST DUTY: propose taxonomies+states for healthcare verticals, portals+naics/licenseTypes for general main-street, and entityTypes+states+minPowerUnits/maxPowerUnits for trucking/freight/logistics ICPs.",
    readiness: (cfg) => {
      const portals = Array.isArray(cfg["portals"]) ? cfg["portals"] : [];
      const validPortals = portals.filter(
        (p) =>
          p &&
          typeof p === "object" &&
          typeof (p as Record<string, unknown>)["host"] === "string" &&
          ((p as Record<string, unknown>)["host"] as string).trim().length > 0 &&
          typeof (p as Record<string, unknown>)["dataset"] === "string" &&
          ((p as Record<string, unknown>)["dataset"] as string).trim().length > 0,
      );
      const taxonomies = Array.isArray(cfg["taxonomies"])
        ? (cfg["taxonomies"] as unknown[]).filter((t) => typeof t === "string" && t.trim())
        : [];
      const states = Array.isArray(cfg["states"])
        ? (cfg["states"] as unknown[]).filter((s) => typeof s === "string" && s.trim())
        : [];
      const hasNppes = taxonomies.length > 0 && states.length > 0;
      // Same allowlist `run` applies below (validEntityTypes). An invalid
      // entityTypes value (e.g. "trucking" instead of "carrier") must not
      // pass readiness only to have `run` normalize it away and start with
      // no configured fmcsa source, which reports the unhelpful "every
      // configured source returned 0 records" instead of pointing at the
      // bad value.
      const validEntityTypes = new Set(["carrier", "broker", "freight-forwarder"]);
      const entityTypes = Array.isArray(cfg["entityTypes"])
        ? (cfg["entityTypes"] as unknown[]).filter(
            (t) => typeof t === "string" && validEntityTypes.has(t.trim()),
          )
        : [];
      const hasFmcsa =
        entityTypes.length > 0 ||
        typeof cfg["minPowerUnits"] === "number" ||
        typeof cfg["maxPowerUnits"] === "number";
      if (validPortals.length === 0 && !hasNppes && !hasFmcsa) {
        return {
          ready: false,
          reason:
            "set `portals[]` ({host, dataset, label}), `taxonomies[]` + `states[]`, or `entityTypes[]`/`minPowerUnits`/`maxPowerUnits` (fmcsa)",
        };
      }
      const edge = cfg["yourEdge"];
      if (typeof edge !== "string" || edge.trim().length === 0) {
        return {
          ready: false,
          reason: "set `yourEdge` - your one-line pitch for an owner-operator",
        };
      }
      return { ready: true };
    },
    run: (cfg) => {
      const portals: SocrataPortalConfig[] = (
        Array.isArray(cfg["portals"]) ? (cfg["portals"] as unknown[]) : []
      )
        .map((p): SocrataPortalConfig | null => {
          if (!p || typeof p !== "object") return null;
          const e = p as Record<string, unknown>;
          const host = typeof e["host"] === "string" ? e["host"].trim() : "";
          const dataset = typeof e["dataset"] === "string" ? e["dataset"].trim() : "";
          if (host.length === 0 || dataset.length === 0) return null;
          const label =
            typeof e["label"] === "string" && e["label"].trim() ? e["label"].trim() : host;
          return { host, dataset, label };
        })
        .filter((p): p is SocrataPortalConfig => p !== null);
      const naics = Array.isArray(cfg["naics"])
        ? (cfg["naics"] as unknown[]).filter((t): t is string => typeof t === "string")
        : [];
      const licenseTypes = Array.isArray(cfg["licenseTypes"])
        ? (cfg["licenseTypes"] as unknown[]).filter((t): t is string => typeof t === "string")
        : [];
      const taxonomies = Array.isArray(cfg["taxonomies"])
        ? (cfg["taxonomies"] as unknown[]).filter((t): t is string => typeof t === "string")
        : [];
      const states = Array.isArray(cfg["states"])
        ? (cfg["states"] as unknown[]).filter((s): s is string => typeof s === "string")
        : [];
      const validEntityTypes = new Set(["carrier", "broker", "freight-forwarder"]);
      // Trim before validating AND keep the trimmed value: readiness above
      // accepts " carrier " because it tests t.trim(), so without the same
      // normalization here a config reports ready and then starts with no
      // FMCSA source. Filtering on the trimmed form while passing the raw
      // one downstream would be the same bug wearing a hat.
      const entityTypes = Array.isArray(cfg["entityTypes"])
        ? (cfg["entityTypes"] as unknown[])
            .filter((t): t is string => typeof t === "string")
            .map((t) => t.trim())
            .filter((t): t is "carrier" | "broker" | "freight-forwarder" => validEntityTypes.has(t))
        : [];
      return runLocalRegistryFinder({
        dryRun: false,
        ...(portals.length > 0 ? { portals } : {}),
        ...(naics.length > 0 ? { naics } : {}),
        ...(licenseTypes.length > 0 ? { licenseTypes } : {}),
        ...(taxonomies.length > 0 ? { taxonomies } : {}),
        ...(states.length > 0 ? { states } : {}),
        ...(entityTypes.length > 0 ? { entityTypes } : {}),
        ...(typeof cfg["minPowerUnits"] === "number"
          ? { minPowerUnits: cfg["minPowerUnits"] as number }
          : {}),
        ...(typeof cfg["maxPowerUnits"] === "number"
          ? { maxPowerUnits: cfg["maxPowerUnits"] as number }
          : {}),
        sinceDays: (cfg["sinceDays"] as number) ?? 60,
        freshnessDays: (cfg["freshnessDays"] as number) ?? 21,
        yourEdge: typeof cfg["yourEdge"] === "string" ? cfg["yourEdge"] : "",
        ...teamPageOpts(cfg),
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
      });
    },
  },
  {
    // GitHub-Topic-driven repo finder (free Search API, `topic:<slug>`).
    // Routes to stack-consolidation, or competitor-switch on a
    // `directCompetitors` match. Ships empty so nothing fires until configured.
    name: "github-topics",
    defaultIntervalMs: 12 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      topics: [] as string[],
      vendors: [] as string[],
      directCompetitors: [] as string[],
      yourEdge: "",
      minStars: 5,
      maxAgeDays: 90,
      minVendors: 2,
      concurrency: 3,
      useDeepResearch: true,
      limit: 25,
      maxCostUsd: 5,
    },
    configBrief:
      "Discovers repos via GitHub Topic pages (`topic:<slug>` queries on the GitHub Search API), then scans each candidate's package.json / pyproject.toml / requirements.txt / .env.example via the GitHub Contents API to detect which API vendors the repo actually uses. Routes each candidate to one of two motion plays: stack-consolidation (default — the repo wires up several vendors the founder's product overlaps with; the angle comes from the product brief and `yourEdge`) or competitor-switch (when a detected vendor is on `directCompetitors` — a head-on 'switch from X' pitch). Required config: `topics` (GitHub topic slugs the founder's ICP overlaps with — lowercase, hyphenated, EXACT GitHub-canonical form; singular vs plural matters), `vendors` (vendors the founder's product overlaps with — the libraries, APIs or services a repo would otherwise use for what the product does; e.g. a developer tool for observability: `datadog`, `sentry`, `newrelic`; a scheduling product for clinics: `calendly`, `acuity`, `twilio`; an enterprise security product: `okta`, `auth0`, `vault`), `yourEdge` (REQUIRED. Observations the founder actually made, never a pitch: several `//`-separated angles, each opening with who it fits (e.g. *For a founder selling to clinics —*), then either a lesson (a named failure and what was learned) or an opportunity (what this reader could do that their peers cannot yet, resting on one concrete capability or number, never an unbacked outcome). Optional `firstTouchFormat` (`standard` default, `brief`, or `split` with `firstTouchSplit` 0 to 1) tests a 3-sentence first email against the standard one; results show per arm in the trigger editor. Optional `angleAssignment` (`fit` default, or `arm`) gives each prospect one angle by an even, stable split instead of by fit, and keeps it through the follow-ups, so the angles can be compared like for like; arm results show in the same editor. The tool picks ONE per prospect in code; the email never sees the others; here each angle fits a kind of stack). Optional `directCompetitors`: a subset of `vendors` the founder competes with head-on (same canonical spelling, matched case-insensitively); a candidate using one routes to competitor-switch instead of stack-consolidation. Empty by default, so every candidate is stack-consolidation until set. VOCAB SEMANTICS: each `vendors` string is substring-matched (case-insensitive) against manifest deps + env-var keys — so `twilio` matches `twilio`, `twilio-node`, `@twilio/voice-sdk`, AND `TWILIO_ACCOUNT_SID`. There is NO hardcoded vendor list; oneshot-gtm is a generic founder tool and competitive vocabularies vary entirely by founder. STRATEGIST DUTY: when you (the strategist) have enough context about the founder's product/ICP, proactively propose BOTH `topics` AND `vendors` via apply-config — topics are GitHub category slugs aligned to ICP; vendors are the tools the founder's product overlaps with. The founder shouldn't have to enumerate either by hand. Other config: `minStars` (filter, default 5), `maxAgeDays` (default 90), `minVendors` (gate: how many distinct vocab vendors must match in a candidate's manifests; default 2 — one vendor is a library choice, two means the product overlaps the stack in more than one place; drop to 1 only when the vocabulary is narrow enough that a single match is already the signal), `concurrency` (in-flight workers; default 3), `useDeepResearch` (default true), `limit`, `maxCostUsd`.",
    readiness: (cfg) => {
      const topics = cfg["topics"];
      if (!Array.isArray(topics) || topics.length === 0) {
        return {
          ready: false,
          reason: "set `topics` (one or more GitHub topic slugs, e.g. 'observability')",
        };
      }
      if (githubTopicsVendors(cfg).length === 0) {
        return {
          ready: false,
          reason:
            "set `vendors` — vendors your product overlaps with (ask the strategist to propose them)",
        };
      }
      // A repo must match `minVendors` distinct vendors, so a shorter list can
      // never match anything. Say so here rather than run empty forever.
      const minVendors = githubTopicsMinVendors(cfg);
      const distinctVendors = githubTopicsVendors(cfg).length;
      if (distinctVendors < minVendors) {
        return {
          ready: false,
          reason: `set at least ${minVendors} \`vendors\` (minVendors is ${minVendors}; ${distinctVendors} set), or lower \`minVendors\``,
        };
      }
      const edge = cfg["yourEdge"];
      if (typeof edge !== "string" || edge.trim().length === 0) {
        return {
          ready: false,
          reason: "set `yourEdge` — what you'd tell a team running that stack",
        };
      }
      return { ready: true };
    },
    run: (cfg) => {
      const topics = Array.isArray(cfg["topics"])
        ? (cfg["topics"] as unknown[]).filter((t): t is string => typeof t === "string")
        : [];
      const vendors = githubTopicsVendors(cfg);
      const directCompetitors = Array.isArray(cfg["directCompetitors"])
        ? (cfg["directCompetitors"] as unknown[]).filter((v): v is string => typeof v === "string")
        : [];
      const yourEdge = typeof cfg["yourEdge"] === "string" ? cfg["yourEdge"] : "";
      return runGitHubTopicsFinder({
        dryRun: false,
        topics,
        vendors,
        directCompetitors,
        yourEdge,
        minStars: (cfg["minStars"] as number) ?? 5,
        maxAgeDays: (cfg["maxAgeDays"] as number) ?? 90,
        minVendors: githubTopicsMinVendors(cfg),
        concurrency: (cfg["concurrency"] as number) ?? 3,
        useDeepResearch: cfg["useDeepResearch"] !== false,
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
      });
    },
  },
  {
    name: "github-stars",
    defaultIntervalMs: 12 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      repos: [] as Array<{ repo: string; rel: string; label?: string; repoEdge?: string }>,
      yourEdge: "",
      sinceDays: 30,
      concurrency: 3,
      limit: 25,
      maxCostUsd: 5,
    },
    configBrief:
      'Finds recent stargazers of repos you watch and turns them into prospects. Config: `repos` (array of `{repo:"owner/name", rel:"competitor"|"adjacent", label?, repoEdge?}` — tag a repo `competitor` to pitch a switch (→ competitor-switch) or `adjacent` for a complementary intro (→ repo-interest); `label` is the human name, else derived from the repo; `repoEdge` is an OPTIONAL per-repo line on why THAT repo is notable + the respectful bridge to your offer, used by repo-interest as a shared-taste nod that also shapes the pitch — e.g. a privacy-first repo leads with control/auditability, not "we do it for you"), `yourEdge` (REQUIRED. Observations the founder actually made, never a pitch: several `//`-separated angles, each opening with who it fits (e.g. *For a founder selling to clinics —*), then either a lesson (a named failure and what was learned) or an opportunity (what this reader could do that their peers cannot yet, resting on one concrete capability or number, never an unbacked outcome). Optional `firstTouchFormat` (`standard` default, `brief`, or `split` with `firstTouchSplit` 0 to 1) tests a 3-sentence first email against the standard one; results show per arm in the trigger editor. Optional `angleAssignment` (`fit` default, or `arm`) gives each prospect one angle by an even, stable split instead of by fit, and keeps it through the follow-ups, so the angles can be compared like for like; arm results show in the same editor. The tool picks ONE per prospect in code; the email never sees the others; fed to whichever play the repo routes to), `sinceDays` (recency window, default 30), `limit`, `maxCostUsd`. Needs `GITHUB_TOKEN` for any volume. STRATEGIST DUTY: pick repos your buyers\' current tools live in; tag the ones you replace as `competitor`, the rest `adjacent`; give each adjacent repo a `repoEdge` so the intro nods to why they chose THAT tool.',
    readiness: (cfg) => {
      const repos = Array.isArray(cfg["repos"]) ? cfg["repos"] : [];
      const valid = repos.filter((r) => {
        if (!r || typeof r !== "object") return false;
        const e = r as Record<string, unknown>;
        return (
          typeof e["repo"] === "string" &&
          e["repo"].trim().length > 0 &&
          (e["rel"] === "competitor" || e["rel"] === "adjacent")
        );
      });
      if (valid.length === 0) {
        return {
          ready: false,
          reason: "set `repos` (each `{repo, rel:'competitor'|'adjacent'}`)",
        };
      }
      const edge = cfg["yourEdge"];
      if (typeof edge !== "string" || edge.trim().length === 0) {
        return { ready: false, reason: "set `yourEdge` — your one-line pitch" };
      }
      return { ready: true };
    },
    run: (cfg) => {
      const repos: RepoWatch[] = (Array.isArray(cfg["repos"]) ? cfg["repos"] : [])
        .map((r): RepoWatch | null => {
          if (!r || typeof r !== "object") return null;
          const e = r as Record<string, unknown>;
          const repo = typeof e["repo"] === "string" ? e["repo"].trim() : "";
          const rel = e["rel"];
          if (repo.length === 0 || (rel !== "competitor" && rel !== "adjacent")) return null;
          const label = typeof e["label"] === "string" ? e["label"].trim() : "";
          const repoEdge = typeof e["repoEdge"] === "string" ? e["repoEdge"].trim() : "";
          const watch: RepoWatch = { repo, rel };
          if (label) watch.label = label;
          if (repoEdge) watch.repoEdge = repoEdge;
          return watch;
        })
        .filter((r): r is RepoWatch => r !== null);
      return runGitHubStarsFinder({
        dryRun: false,
        repos,
        yourEdge: typeof cfg["yourEdge"] === "string" ? cfg["yourEdge"] : "",
        sinceDays: (cfg["sinceDays"] as number) ?? 30,
        concurrency: (cfg["concurrency"] as number) ?? 3,
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
      });
    },
  },
  {
    name: "local-business",
    defaultIntervalMs: 24 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      jobTitles: [] as string[],
      industries: [] as string[],
      locations: [] as string[],
      employeeRange: "",
      keywords: [] as string[],
      engine: "b2b",
      yourEdge: "",
      limit: 25,
      maxCostUsd: 5,
    },
    configBrief:
      "Reaches businesses with no GitHub repo, no Show HN post, no funding round and no accelerator batch — the local-business/main-street population the other ten finders can't touch. `peopleSearch` (priced per row asked, found or not) returns people matching `jobTitles` × `industries` × `locations` × `employeeRange`, many already carrying a `best_work_email` — those skip findEmail/verifyEmail entirely and go straight to the person-level ICP gate, so a run where every result has an email costs about one search call, not one per candidate. A run reads page after page until `limit` people it has not seen are worked: people already in the queue are skipped free and do not count toward `limit`. With several `jobTitles` it also searches each title alone (a single title returns people the combined search's first pages never reach). Each search a run reads starts with a page of 10 rows, so an empty search costs 10 rows, not 40; full pages of 40 follow, at most `maxSearchesPerRun` a run (default 12), plus at most `maxProbesPerRun` of the 10-row pages (default 12). A long `industries` list is searched in groups of `industriesPerSearch` (default 3), one search per title and group, because a long list comes back empty for some titles; the next run carries on with the searches this one did not reach. A search that fails is skipped and read again next run; three failures in a row end the run. Rows the database returns with a first name only are skipped. A search read to its end with no one new is left alone for a week, and one longer than six full pages carries on the next run from where it stopped. Config: `jobTitles` (roles that make the buying decision — e.g. 'Owner', 'Office Manager', 'Practice Manager'), `industries` (on the default `b2b` engine, LinkedIn's industry names, which the people database matches exactly: e.g. 'Dentists', 'Truck Transportation', 'Hospitals and Health Care'; the finder corrects their case and reports names LinkedIn does not have, which match no one. On `engine: local`, place categories such as 'HVAC Contractors' or 'Independent Restaurants'), `locations` (metro/city/state filters), `employeeRange` (company-size band, e.g. '1-10', '11-50'), `keywords` (free-text refinement), `yourEdge` (REQUIRED. Observations the founder actually made, never a pitch: several `//`-separated angles, each opening with who it fits (e.g. *For a founder selling to clinics —*), then either a lesson (a named failure and what was learned) or an opportunity (what this reader could do that their peers cannot yet, resting on one concrete capability or number, never an unbacked outcome). Optional `firstTouchFormat` (`standard` default, `brief`, or `split` with `firstTouchSplit` 0 to 1) tests a 3-sentence first email against the standard one; results show per arm in the trigger editor. Optional `angleAssignment` (`fit` default, or `arm`) gives each prospect one angle by an even, stable split instead of by fit, and keeps it through the follow-ups, so the angles can be compared like for like; arm results show in the same editor. The tool picks ONE per prospect in code; the email never sees the others; for a free pilot: what you set up for them and what it saves, stated as something learned, fed to the `free-pilot` play), `limit`, `maxCostUsd`. When `industries` is set and `jobTitles` is empty, the search is business-shaped: a `companySearch` pass resolves matching company domains first, then `peopleSearch` is scoped to those domains instead of searching on industry directly. `engine` (`b2b`, the default, or `local`): `local` swaps the B2B people database for the SDK's `localSearch` — the places index, `industries` as the category × `locations` as the city — and searches each business domain for a wanted or operating role before contact enrichment. Pick `local` for main-street verticals the B2B database indexes poorly (independent restaurants, single-location practices, one-truck trades); it is one flat-priced search per run plus the normal per-candidate contact spend. Two opt-in `local` options, both off by default: `locationsPerRun` (whole number) searches that many `locations` a run, one flat-priced search each, and the next run carries on from the next location, back to the first after the last (a long metro list stops returning the same businesses every run; a run stopped by `maxCostUsd` resumes at the next location); `minSites` (whole number) keeps only domains seen at that many distinct addresses, across the run's searches and the sites remembered from earlier runs, and queues one candidate per domain with `siteCount` and `N locations (…)` as its evidence: for multi-location groups (dental groups, franchise operators, vet groups). With `minSites` the chain filter is off, because the places index calls a name at 3+ addresses a chain. With `play: design-partner-loi` and `jobTitles` set, the local engine searches the domain first, then searches those titles (two per search) only after a full ten-row domain read finds no wanted title. `titleSearchesPerDomain` (whole number, unset searches every title) caps those searches per domain, first titles first; `0` turns them off. Named people without a wanted or operating title are skipped before email lookup. When the people index names no one at a company's domain, its own site is read: the homepage and at most two team pages (links whose path or text is about, about-us, our-team, team, meet-the-team, meet-the-doctors, our-doctors, leadership or staff; `teamPagePaths` replaces that list and `[]` turns it off; one webRead each), and the best-ranked person a page names with a title is looked up by name. The row records `nameSource: website-team-page`. `teamPageFirstListed: true` (off by default): when a team page names people but none with a wanted or owner title, the first practitioner it lists (a dentist, a doctor, an attorney) is taken instead, recorded as `website-team-page-first-listed` with a note that the role is inferred, and judged by the person gate in affinity mode. STRATEGIST DUTY: propose `jobTitles` AND `industries` proactively from the founder's ICP — a pre-PMF founder selling to dental practices or HVAC companies shouldn't have to enumerate either by hand. `play` (optional: set to `design-partner-loi` to route rows to that play's institutional register instead of `free-pilot` — for a person at a genuinely larger organization this finder's `peopleSearch`/`companySearch` surfaced, e.g. a VP of Operations at a 2,000-person company; leave unset for the owner-operator/main-street population this finder normally targets) + `buyerType` (REQUIRED when `play` is set: `enterprise` | `government` | `hardware` — NEVER for a true owner-operator target, which the play's own runtime guard refuses anyway).",
    readiness: (cfg) => {
      const jobTitles = Array.isArray(cfg["jobTitles"])
        ? (cfg["jobTitles"] as unknown[]).filter((t) => typeof t === "string" && t.trim())
        : [];
      const industries = Array.isArray(cfg["industries"])
        ? (cfg["industries"] as unknown[]).filter((t) => typeof t === "string" && t.trim())
        : [];
      if (jobTitles.length === 0 && industries.length === 0) {
        return { ready: false, reason: "set `jobTitles` or `industries` (at least one)" };
      }
      const edge = cfg["yourEdge"];
      if (typeof edge !== "string" || edge.trim().length === 0) {
        return { ready: false, reason: "set `yourEdge` — your one-line free-pilot pitch" };
      }
      for (const key of LOCAL_ENGINE_COUNTS) {
        const value = cfg[key];
        if (value === undefined || value === null) continue;
        if (!isLocalEngineCount(value)) {
          return { ready: false, reason: `\`${key}\` must be a whole number from 1 to 1000` };
        }
      }
      const titleSearches = cfg["titleSearchesPerDomain"];
      // The b2b engine never reads it, and the save route only warns there.
      if (
        cfg["engine"] === "local" &&
        titleSearches !== undefined &&
        titleSearches !== null &&
        !isTitleSearchesPerDomain(titleSearches)
      ) {
        return {
          ready: false,
          reason: "`titleSearchesPerDomain` must be a whole number from 0 to 1000",
        };
      }
      return checkPlayRouteReadiness(cfg, "yourEdge") ?? { ready: true };
    },
    run: (cfg, reservation) => {
      const strArray = (key: string): string[] =>
        Array.isArray(cfg[key])
          ? (cfg[key] as unknown[]).filter((t): t is string => typeof t === "string")
          : [];
      return runLocalBusinessFinder({
        dryRun: false,
        spendReservation: reservation,
        jobTitles: strArray("jobTitles"),
        industries: strArray("industries"),
        locations: strArray("locations"),
        keywords: strArray("keywords"),
        ...(typeof cfg["employeeRange"] === "string" && cfg["employeeRange"].trim().length > 0
          ? { employeeRange: (cfg["employeeRange"] as string).trim() }
          : {}),
        yourEdge: typeof cfg["yourEdge"] === "string" ? cfg["yourEdge"] : "",
        ...(cfg["engine"] === "local" ? { engine: "local" as const } : {}),
        ...(cfg["maxSearchesPerRun"] !== undefined
          ? { maxSearchesPerRun: cfg["maxSearchesPerRun"] as number }
          : {}),
        ...(cfg["maxProbesPerRun"] !== undefined
          ? { maxProbesPerRun: cfg["maxProbesPerRun"] as number }
          : {}),
        ...(cfg["industriesPerSearch"] !== undefined
          ? { industriesPerSearch: cfg["industriesPerSearch"] as number }
          : {}),
        ...(isLocalEngineCount(cfg["locationsPerRun"])
          ? { locationsPerRun: cfg["locationsPerRun"] }
          : {}),
        ...(isLocalEngineCount(cfg["minSites"]) ? { minSites: cfg["minSites"] } : {}),
        ...(cfg["engine"] === "local" && isTitleSearchesPerDomain(cfg["titleSearchesPerDomain"])
          ? { titleSearchesPerDomain: cfg["titleSearchesPerDomain"] }
          : {}),
        ...teamPageOpts(cfg),
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
        ...(typeof cfg["play"] === "string" ? { play: cfg["play"] as string } : {}),
        ...(typeof cfg["buyerType"] === "string" ? { buyerType: cfg["buyerType"] as string } : {}),
      });
    },
  },
  {
    name: "list-page",
    defaultIntervalMs: 7 * 24 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      sources: [] as ListPageSource[],
      jobTitles: [] as string[],
      play: "design-partner-loi",
      buyerType: "",
      yourEdge: "",
      limit: 25,
      maxCostUsd: 5,
    },
    configBrief:
      "Turns any public page that lists companies into a source: an open-source project's ADOPTERS file, a conference sponsor page, a vendor's customers page. `sources` is a list of `{url, signal}`: `signal` says in a few words what being on the list means (e.g. `runs Backstage`), and every row carries it plus the page's own line about that company, so an angle can open with who it fits on that fact. A source can instead be `{companies: [{name, domain, signal?}], signal}` with no `url`: companies the founder lists by hand (named target accounts), used as written with no fetch, no extraction and no `verify`; a company's own `signal` replaces the source's on its row, and everything after (people search, dedupe, `limit`) is the same. A GitHub file URL (`/blob/`), a raw GitHub URL or a data file (`.json`, `.yml`, `.md`, `.txt`) is fetched directly for free; any other page costs one webRead. Companies are extracted once per page version and cached, then worked `limit` per run, one from each list in turn (a company two lists name is worked once, under the first): the company's decision owner is found from its domain (people search → ICP gate → email); people the page names are kept as context, never emailed. `jobTitles` (recommended for large companies: the roles you sell to, most wanted first, e.g. `VP Platform Engineering` for a developer tool, `Director of Patient Access` for a health-system scheduling product, `CISO` for an enterprise security product) makes that one title-scoped people search per company and tries up to three matches in that order. The search is priced per row asked, found or not; `peopleSearchLimit` (1 to 25, default 10) sets how many, and the best match is nearly always in the first five. A one-row search goes first, and a company it finds no one at costs that one row. A company whose match has no findable or deliverable email, or is someone already being worked, is left alone for 30 days like a title miss. Only a person whose title carries every word of a wanted title, as whole words, is tried (`VP of AI` matches `Vice President, Artificial Intelligence`, `CTO` does not match `Director`); a company with no one matching is left alone for 30 days and then looked at again, or at once when `jobTitles` changes. It is not rejected. Without it the pick is any senior title at the domain, which at a big company can land on PR or recruiting. When the workspace has `audiences`, each company first goes to the one whose `firm` rule it meets (a one-row people search), and that audience's own `jobTitles` and `angles` replace this trigger's. When the people index names no one at a company's domain, its own site is read: the homepage and at most two team pages (links whose path or text is about, about-us, our-team, team, meet-the-team, meet-the-doctors, our-doctors, leadership or staff; `teamPagePaths` replaces that list and `[]` turns it off; one webRead each), and the first person a page names with a wanted title (with `jobTitles`; else the best-ranked one) is looked up by name. The row records `nameSource: website-team-page`. `teamPageFirstListed: true` (off by default): when a team page names people but none with a wanted or owner title, the first practitioner it lists (a dentist, a doctor, an attorney) is taken instead, recorded as `website-team-page-first-listed` with a note that the role is inferred, and judged by the person gate in affinity mode. Enterprise only for now: `play` must be `design-partner-loi` with `buyerType` (`enterprise` | `government` | `hardware`) and `yourEdge` (REQUIRED: `//`-separated angles, each opening with who it fits; an angle can key on the signal, e.g. *For a company that runs Backstage —*). `limit` (companies per run, default 25), `maxCostUsd`. A list someone else compiled (a blog roundup, an aggregator, a vendor's marketing page) should carry `verify: {names, via}` on its source: before the paid contact step each company's own evidence is checked. `names` is the vendor or tool and its aliases. `via: [\"subprocessors\"]` (the default) is for hosted vendors that touch customer data (an LLM API, a browser cloud): the company's subprocessor list is fetched from its usual paths, else searched for and read; naming the vendor confirms it, a real list without it drops the company (recorded once). `via: [\"mentions\"]` is for self-hosted tools (Backstage never appears on a subprocessor list, so never use `subprocessors` for one): the company's own site and job posts are searched; it can only confirm. No evidence either way keeps the row, labelled unconfirmed, and the draft is told not to state the signal as fact. A list companies add themselves to (an ADOPTERS file) needs no `verify`.",
    readiness: (cfg) => {
      const sources = listPageSources(cfg);
      if (sources.length === 0) {
        return {
          ready: false,
          reason:
            "add `sources`: at least one `{url, signal}` (an http(s) page and what being on it means) or `{companies: [{name, domain}], signal}`",
        };
      }
      if (cfg["play"] !== "design-partner-loi") {
        return {
          ready: false,
          reason: "set `play` to `design-partner-loi` (the only route list-page supports)",
        };
      }
      return checkPlayRouteReadiness(cfg, "yourEdge") ?? { ready: true };
    },
    run: (cfg) =>
      runListPageFinder({
        dryRun: false,
        sources: listPageSources(cfg),
        jobTitles: Array.isArray(cfg["jobTitles"])
          ? (cfg["jobTitles"] as unknown[]).filter((t): t is string => typeof t === "string")
          : [],
        yourEdge: typeof cfg["yourEdge"] === "string" ? cfg["yourEdge"] : "",
        ...(cfg["peopleSearchLimit"] !== undefined
          ? { peopleSearchLimit: cfg["peopleSearchLimit"] as number }
          : {}),
        ...teamPageOpts(cfg),
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
        ...(typeof cfg["play"] === "string" ? { play: cfg["play"] as string } : {}),
        ...(typeof cfg["buyerType"] === "string" ? { buyerType: cfg["buyerType"] as string } : {}),
      }),
  },
  {
    name: "audience-influencers",
    defaultIntervalMs: 24 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      buyers: { icp: "pass", engagedOnly: false, max: 150 },
      minBuyers: 3,
      minFollowers: 5000,
      maxFollowers: 150000,
      limit: 25,
      maxCostUsd: 10,
    },
    configBrief:
      "Ranks X accounts by how many distinct workspace buyers follow them. Buyers are ICP-pass prospects; buyers.engagedOnly requires a reply or accepted LinkedIn invite, buyers.max defaults to 150. minBuyers: 3; minFollowers: 5000; maxFollowers: 150000; limit: 25; maxCostUsd: 10. Drops buyers, duplicates, bots, organisations and accounts without original post text in the last 60 days. Routes to influencer: bio email first, then name/domain lookup, otherwise a manual X DM. The trigger or workspace channel list is applied before any paid call: without email no lookup or email row, with x listed before email every row is an X DM, without x a candidate with no email is dropped. With neither list set, X fallback is enabled. dryRun: true spends and queues nothing. Off by default.",
    run: (cfg, reservation) =>
      runAudienceInfluencersFinder({
        ...(cfg as Omit<AudienceInfluencersOpts, "dryRun" | "spendReservation">),
        dryRun: cfg["dryRun"] === true,
        spendReservation: reservation,
      }),
  },
  {
    name: "x-reposters",
    defaultIntervalMs: 24 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      seeds: [] as Array<{ handle: string; edge?: string }>,
      engine: "xapi",
      laneSplit: 0.5,
      founderKeywords: [] as string[],
      amplifierKeywords: [] as string[],
      requiresDevSignal: false,
      limit: 12,
      launchDate: null,
      ownHandles: [] as string[],
      maxCostUsd: 5,
    },
    configBrief:
      'Watches seed X accounts and harvests everyone who reposted/quoted their recent tweets, in two lanes: FOUNDER (a real product link in the bio, 300+ followers → x-repost-intro email behind the person-ICP gate, normal cadence) and AMPLIFIER (1k+ followers → x-amplify email asking for a launch-day look+repost, or x-amplify-dm — a hand-sent DM/reply draft — when no email is found). Config: `seeds` (array of `{handle, edge?}` — `edge` is an OPTIONAL founder-authored line on why THAT seed\'s audience matters, shaping the founder-lane framing like github-stars\' repoEdge; pick seeds whose reposters are the people the ICP describes — influencer seeds produce influencer reposters and starve the founder lane), `founderKeywords` / `amplifierKeywords` (optional bio vocabulary per lane, matched as word stems so `clinic` also catches `clinics`; when set, a bio needs two hits, or one when the list has one word, to enter that lane, and hits raise the score; empty by default, so the founder lane leaves fit to the person-ICP gate and the amplifier lane to the seeds; e.g. a dev tool: founder `founder, cto, saas, open source`, amplifier `developer, engineer, typescript`; a field-service dispatch app: founder `hvac, plumbing, contractor`, amplifier `technician, dispatcher, home services`; an enterprise security product: founder `ciso, head of security`, amplifier `appsec, devsecops, soc`), `requiresDevSignal` (default false; true makes a GitHub link in the profile clear the amplifier keyword gate on its own and add to the score in both lanes — only for a developer audience), `engine` ("xapi" default = first-party X API at ~$0.01/user read, needs X_API_KEY/X_API_SECRET/X_ACCESS_TOKEN/X_ACCESS_SECRET OAuth1 user-context creds in .env; "xdataapi" = third-party read API (xdataapi.io), billed per record, needs XDATAAPI_KEY — a deliberate cost-vs-first-party trade; "twitterapiio" = twitterapi.io, which stopped its API on 2026-12-19, so it no longer runs live; `replay` of its cached harvest still works), `maxSpendPerRun` (X READ spend ceiling — defaults $5 on xapi / $1 on xdataapi; the run stops at the ceiling and keeps what it harvested), `maxCostUsd` (SDK/LLM spend cap, separate), `laneSplit` (founder share of `limit`, default 0.5 — lanes rank within themselves, never against each other), `limit` (per-run enqueue cap, default 12), `launchDate` (ISO date — the ONLY timing fact amplifier drafts may state, always absolute; sends spread over weeks so relative phrasing goes stale), `ownHandles` (your own X accounts, never contacted), `replay: true` (one run re-scoring the last paid harvest at ZERO X spend — use for filter tuning; every provider bills per resource returned). HARD RULES the plays enforce: never pitch the product to amplifiers; never ask founders for a repost. Note: unlike GitHub finders, the HARVEST is the paid step — a dry run still spends X reads unless `replay` is set.',
    readiness: (cfg) => {
      const seeds = Array.isArray(cfg["seeds"]) ? cfg["seeds"] : [];
      const valid = seeds.filter(
        (s) =>
          s &&
          typeof s === "object" &&
          typeof (s as Record<string, unknown>)["handle"] === "string" &&
          ((s as Record<string, unknown>)["handle"] as string).trim().length > 0,
      );
      if (valid.length === 0) {
        return {
          ready: false,
          reason: "set `seeds` (each `{handle}` — accounts whose reposters you want)",
        };
      }
      if (cfg["engine"] === "twitterapiio") {
        // Replay re-scores the cached harvest and never calls the provider.
        if (cfg["replay"] === true) return { ready: true };
        return {
          ready: false,
          reason:
            'twitterapi.io stopped its API on 2026-12-19 — set `engine` to "xdataapi" (XDATAAPI_KEY) or "xapi"',
        };
      }
      if (cfg["engine"] === "xdataapi") {
        // Replay re-scores the cached harvest and never calls the provider.
        if (cfg["replay"] === true) return { ready: true };
        if (!process.env["XDATAAPI_KEY"]) {
          return {
            ready: false,
            reason: "set XDATAAPI_KEY in .env for the xdataapi.io engine",
          };
        }
        return { ready: true };
      }
      const missing = ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"].filter(
        (k) => !process.env[k],
      );
      if (missing.length > 0) {
        return {
          ready: false,
          reason: `set ${missing.join(", ")} in .env (OAuth1 user-context — app-only bearer tokens 401 on v2 reads)`,
        };
      }
      return { ready: true };
    },
    run: (cfg) => {
      const seeds: XSeed[] = (Array.isArray(cfg["seeds"]) ? cfg["seeds"] : [])
        .map((s): XSeed | null => {
          if (!s || typeof s !== "object") return null;
          const e = s as Record<string, unknown>;
          const handle =
            typeof e["handle"] === "string" ? e["handle"].trim().replace(/^@/, "") : "";
          if (handle.length === 0) return null;
          const edge = typeof e["edge"] === "string" ? e["edge"].trim() : "";
          return edge ? { handle, edge } : { handle };
        })
        .filter((s): s is XSeed => s !== null);
      return runXRepostersFinder({
        dryRun: false,
        seeds,
        engine:
          cfg["engine"] === "twitterapiio"
            ? "twitterapiio"
            : cfg["engine"] === "xdataapi"
              ? "xdataapi"
              : "xapi",
        ...(typeof cfg["maxSpendPerRun"] === "number"
          ? { maxSpendPerRun: cfg["maxSpendPerRun"] as number }
          : {}),
        // typeof guards, not casts: a stringly config value ("half") would
        // flow through as NaN, zero both lanes, and blame the seeds.
        laneSplit: typeof cfg["laneSplit"] === "number" ? cfg["laneSplit"] : 0.5,
        laneKeywords: {
          founderKeywords: stringList(cfg["founderKeywords"]),
          amplifierKeywords: stringList(cfg["amplifierKeywords"]),
          requiresDevSignal: cfg["requiresDevSignal"] === true,
        },
        limit: typeof cfg["limit"] === "number" ? cfg["limit"] : 12,
        ...(typeof cfg["launchDate"] === "string" && cfg["launchDate"].trim()
          ? { launchDate: (cfg["launchDate"] as string).trim() }
          : {}),
        ownHandles: Array.isArray(cfg["ownHandles"])
          ? (cfg["ownHandles"] as unknown[]).filter((h): h is string => typeof h === "string")
          : [],
        ...(cfg["knobs"] && typeof cfg["knobs"] === "object"
          ? { knobs: cfg["knobs"] as Partial<HarvestKnobs> }
          : {}),
        ...(cfg["replay"] === true ? { replay: true } : {}),
        ...(typeof cfg["replayDay"] === "string" ? { replayDay: cfg["replayDay"] as string } : {}),
        maxCostUsd: typeof cfg["maxCostUsd"] === "number" ? cfg["maxCostUsd"] : 5,
      });
    },
  },
  {
    // Ledger-only finder; no OneShot/LLM spend. Opt-in so it doesn't surprise
    // founders on fresh installs where the ledger is mostly empty.
    name: "breakup-revive",
    defaultIntervalMs: 7 * 24 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: { minDays: 60, maxDays: 90, limit: 25 },
    configBrief:
      "Scans the founder's local prospect ledger for cold leads (no reply, marketable) within the day window and re-enqueues them for a pattern-interrupt revive. No agent/LLM spend (ledger-only). Config: `minDays` / `maxDays` (the cold-window — defaults 60-90), `limit`. Only enable when the founder has been sending for ≥2 months — empty ledger = no revives.",
    run: async (cfg) =>
      runBreakupReviveFinder({
        dryRun: false,
        minDays: (cfg["minDays"] as number) ?? 60,
        maxDays: (cfg["maxDays"] as number) ?? 90,
        limit: (cfg["limit"] as number) ?? 25,
      }),
  },
  {
    // One SDK govSolicitations search per run: every notice comes back with
    // its contracting officer's contact (name, title, email, phone) and the
    // description inline, so this finder needs no findEmail/verifyEmail and
    // no second fetch. The search is the whole spend.
    name: "gov-solicitation",
    defaultIntervalMs: 24 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      naics: [] as string[],
      noticeTypes: ["r", "p"] as string[],
      agencies: [] as string[],
      sinceDays: 30,
      yourEdge: "",
      limit: 25,
      maxCostUsd: 5,
    },
    configBrief:
      "Pulls federal notices matching your NAICS codes through the SDK's `govSolicitations` and pitches the notice's own published contracting officer — no findEmail/verifyEmail spend, since the notice already carries a name, title, email and phone. Config: `naics` (one or more 6-digit NAICS codes describing what you sell — REQUIRED), `noticeTypes` (SAM.gov `ptype` codes, default `['r','p']`), `agencies` (optional case-insensitive substring allowlist to narrow to agencies you actually want to sell to), `sinceDays` (lookback window for `postedFrom`, default 30, capped at 365 — SAM.gov's own one-year max range), `yourEdge` (REQUIRED. Observations the founder actually made, never a pitch: several `//`-separated angles, each opening with who it fits (e.g. *For a founder selling to clinics —*), then either a lesson (a named failure and what was learned) or an opportunity (what this reader could do that their peers cannot yet, resting on one concrete capability or number, never an unbacked outcome). Optional `firstTouchFormat` (`standard` default, `brief`, or `split` with `firstTouchSplit` 0 to 1) tests a 3-sentence first email against the standard one; results show per arm in the trigger editor. Optional `angleAssignment` (`fit` default, or `arm`) gives each prospect one angle by an even, stable split instead of by fit, and keeps it through the follow-ups, so the angles can be compared like for like; arm results show in the same editor. The tool picks ONE per prospect in code; the email never sees the others; here each angle fits a kind of agency requirement), `limit`, `maxCostUsd`. No key: this is one flat-priced SDK search per run (all NAICS codes in one call, contact and description inline), counted against `maxCostUsd`. STRATEGIST NOTE: `noticeTypes` is a MOTION choice, not a filter — `r` (Sources Sought) and `p` (Presolicitation) reach the agency WHILE the requirement is still being written, the one window where a startup with no past-performance record can shape it; `o` (Solicitation) reaches it AFTER the requirement is fixed, when a competitor with an incumbent relationship has usually already shaped it. Default to r/p unless the founder explicitly wants to bid on finished RFPs. `r`/`p` notices route to `sources-sought`; everything else routes to `design-partner-loi`.",
    readiness: (cfg) => {
      const naics = Array.isArray(cfg["naics"]) ? cfg["naics"] : null;
      if (!naics || naics.filter((n) => typeof n === "string" && n.trim()).length === 0) {
        return { ready: false, reason: "set `naics` (one or more 6-digit NAICS codes)" };
      }
      const edge = cfg["yourEdge"];
      if (typeof edge !== "string" || edge.trim().length === 0) {
        return { ready: false, reason: "set `yourEdge` — one-line pitch for the agency POC" };
      }
      return { ready: true };
    },
    run: (cfg) => {
      const configuredNoticeTypes = (
        Array.isArray(cfg["noticeTypes"]) ? cfg["noticeTypes"] : []
      ).filter((t): t is string => typeof t === "string" && t.trim().length > 0);
      return runGovSolicitationFinder({
        dryRun: false,
        ...(Array.isArray(cfg["naics"])
          ? { naics: (cfg["naics"] as unknown[]).filter((n): n is string => typeof n === "string") }
          : {}),
        // Omit noticeTypes entirely (rather than passing an empty array
        // through) when the stored config has no usable entries, so the
        // finder's own default (["r","p"]) applies instead of halting on
        // "set `noticeTypes`". The config endpoint persists an empty array
        // without normalizing it to the default.
        ...(configuredNoticeTypes.length > 0 ? { noticeTypes: configuredNoticeTypes } : {}),
        ...(Array.isArray(cfg["agencies"])
          ? {
              agencies: (cfg["agencies"] as unknown[]).filter(
                (a): a is string => typeof a === "string",
              ),
            }
          : {}),
        ...(typeof cfg["yourEdge"] === "string" ? { yourEdge: cfg["yourEdge"] as string } : {}),
        sinceDays: (cfg["sinceDays"] as number) ?? 30,
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
      });
    },
  },
  {
    // Legistar/Granicus council agendas: keyword-gate agenda item titles free,
    // then one LLM relevance call on the survivors: same pre-spend discipline
    // as luma.ts. The body's own OfficeRecords contact is used; no SDK spend.
    name: "civic-agenda",
    defaultIntervalMs: 24 * ONE_HOUR,
    enabledByDefault: false,
    defaultConfig: {
      ...RESEARCH_DEFAULT,
      cities: [] as string[],
      keywords: [] as string[],
      sinceDays: 30,
      yourEdge: "",
      limit: 25,
      maxCostUsd: 5,
    },
    configBrief:
      "Scans city/county council agendas via the Legistar/Granicus Web API for items matching your keywords, and pitches the meeting body's own published contact. Config: `cities` (city names mapped to a Legistar client — see `_civic-legistar.ts` for the curated list; unmapped cities are skipped and logged), `keywords` (free word-boundary gate applied to agenda item TITLES before any paid call — e.g. ['AI', 'automation', 'software'] — REQUIRED), `sinceDays` (forward-looking window, default 30), `yourEdge` (REQUIRED. Observations the founder actually made, never a pitch: several `//`-separated angles, each opening with who it fits (e.g. *For a founder selling to clinics —*), then either a lesson (a named failure and what was learned) or an opportunity (what this reader could do that their peers cannot yet, resting on one concrete capability or number, never an unbacked outcome). Optional `firstTouchFormat` (`standard` default, `brief`, or `split` with `firstTouchSplit` 0 to 1) tests a 3-sentence first email against the standard one; results show per arm in the trigger editor. Optional `angleAssignment` (`fit` default, or `arm`) gives each prospect one angle by an even, stable split instead of by fit, and keeps it through the follow-ups, so the angles can be compared like for like; arm results show in the same editor. The tool picks ONE per prospect in code; the email never sees the others; here each angle fits a kind of agenda item), `limit`, `maxCostUsd`. No API key needed (Legistar is a public, keyless JSON API). STRATEGIST DUTY: keywords must match the VOCABULARY agenda clerks actually use, not marketing language — 'body-worn camera' beats 'law enforcement AI', 'permitting software' beats 'GovTech'. Routes to `civic-pilot`.",
    readiness: (cfg) => {
      const cities = Array.isArray(cfg["cities"]) ? cfg["cities"] : null;
      if (!cities || cities.filter((c) => typeof c === "string" && c.trim()).length === 0) {
        return { ready: false, reason: "set `cities` (e.g. ['New York', 'Chicago'])" };
      }
      const keywords = Array.isArray(cfg["keywords"]) ? cfg["keywords"] : null;
      if (!keywords || keywords.filter((k) => typeof k === "string" && k.trim()).length === 0) {
        return {
          ready: false,
          reason: "set `keywords` (agenda-title gate, e.g. ['AI','automation'])",
        };
      }
      const edge = cfg["yourEdge"];
      if (typeof edge !== "string" || edge.trim().length === 0) {
        return { ready: false, reason: "set `yourEdge` — one-line pilot pitch" };
      }
      return { ready: true };
    },
    run: (cfg) =>
      runCivicAgendaFinder({
        dryRun: false,
        ...(Array.isArray(cfg["cities"])
          ? {
              cities: (cfg["cities"] as unknown[]).filter(
                (c): c is string => typeof c === "string",
              ),
            }
          : {}),
        ...(Array.isArray(cfg["keywords"])
          ? {
              keywords: (cfg["keywords"] as unknown[]).filter(
                (k): k is string => typeof k === "string",
              ),
            }
          : {}),
        ...(typeof cfg["yourEdge"] === "string" ? { yourEdge: cfg["yourEdge"] as string } : {}),
        sinceDays: (cfg["sinceDays"] as number) ?? 30,
        limit: (cfg["limit"] as number) ?? 25,
        maxCostUsd: (cfg["maxCostUsd"] as number) ?? 5,
      }),
  },
];

// Every trigger runs person research unless its config says `false`; say so
// in every brief rather than hand-editing fifteen strings.
const LINKEDIN_READ_BRIEF =
  "linkedinProfileRead (default true): when a LinkedIn session cookie is connected on /setup, person research also reads the live profile's Experience section in a OneShot browser profile (~$0.02/row, serialized, capped per day) and lets it win over the provider's history; reads show as profile views from your account.";
const NEWSFEED_BRIEF =
  "personNewsfeed (default true): when one of this trigger's rows is approved, and while its prospect is in a running cadence, the person's recent posts are captured from their LinkedIn or X profile (~$0.07/person, one at a time, kept 14 days) for later use; pending and rejected rows never pay for it, and nothing drafts from the posts yet.";
for (const spec of TRIGGERS.filter((spec) => spec.defaultConfig["personResearch"] !== false))
  spec.configBrief = `${spec.configBrief}\n${PERSON_RESEARCH_BRIEF}\n${LINKEDIN_READ_BRIEF}\n${NEWSFEED_BRIEF}`;

/**
 * Resolve the active interval for a trigger: stored config_json may override
 * the registry's defaultIntervalMs via `intervalMs`.
 */
export function effectiveIntervalMs(
  spec: TriggerSpec,
  config: Record<string, unknown> | null,
): number {
  const override = config?.["intervalMs"];
  if (typeof override === "number" && Number.isFinite(override) && override >= 60_000) {
    return Math.floor(override);
  }
  return spec.defaultIntervalMs;
}

export interface TriggerRunOutcome {
  name: string;
  fired: boolean;
  result?: FinderResult;
  error?: string;
  /** Wall-clock of the run, present only when `fired`. */
  duration_ms?: number;
  /** ms until this trigger is next due */
  nextDueInMs: number;
  /** Named scheduler skip reason (disabled/not-due remain unnamed). */
  skippedReason?: string;
}

export const DEFAULT_APPROVAL_RATE_THRESHOLD = 0.1;
export const DEFAULT_APPROVAL_RATE_WINDOW_DAYS = 30;
export const DEFAULT_APPROVAL_RATE_MIN_SAMPLES = 100;

export interface FinderApprovalHealth {
  approved: number;
  reviewed: number;
  rate: number | null;
  threshold: number;
  windowDays: number;
  minSamples: number;
  sufficientData: boolean;
  deprioritized: boolean;
  reason: string | null;
}

/** Pure boundary logic shared by scheduler, API, doctor, and tests. */
export function evaluateFinderApprovalHealth(input: {
  approved: number;
  reviewed: number;
  threshold?: number;
  windowDays?: number;
  minSamples?: number;
}): FinderApprovalHealth {
  const threshold = input.threshold ?? DEFAULT_APPROVAL_RATE_THRESHOLD;
  const windowDays = input.windowDays ?? DEFAULT_APPROVAL_RATE_WINDOW_DAYS;
  const minSamples = input.minSamples ?? DEFAULT_APPROVAL_RATE_MIN_SAMPLES;
  const rate = input.reviewed > 0 ? input.approved / input.reviewed : null;
  const sufficientData = input.reviewed >= minSamples;
  const deprioritized = sufficientData && rate !== null && rate < threshold;
  return {
    ...input,
    rate,
    threshold,
    windowDays,
    minSamples,
    sufficientData,
    deprioritized,
    reason: deprioritized ? "low-approval-rate" : null,
  };
}

export function finderApprovalHealth(
  name: string,
  config: Record<string, unknown>,
): FinderApprovalHealth {
  const numberOr = (key: string, fallback: number): number => {
    const value = config[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  const threshold = Math.min(1, numberOr("approvalRateThreshold", DEFAULT_APPROVAL_RATE_THRESHOLD));
  const windowDays = Math.max(
    1,
    numberOr("approvalRateWindowDays", DEFAULT_APPROVAL_RATE_WINDOW_DAYS),
  );
  const minSamples = Math.max(
    1,
    Math.floor(numberOr("approvalRateMinSamples", DEFAULT_APPROVAL_RATE_MIN_SAMPLES)),
  );
  const stats = getLedger().finderApprovalStats({
    finder: name,
    sinceIso: new Date(Date.now() - windowDays * 86_400_000).toISOString(),
  });
  return evaluateFinderApprovalHealth({ ...stats, threshold, windowDays, minSamples });
}

/**
 * Maximum age before an in-flight `running_started_at` is considered a
 * killed-by-restart zombie and swept. 4h leaves generous headroom over real
 * finder runtimes; a run that exceeds it gets marked killed and re-claimable:
 * bounded duplicate spend beats a permanently-stuck 409.
 */
export const MAX_RUN_AGE_MS = 4 * 60 * 60 * 1000;

/**
 * Truth of "is this trigger running" lives in the ledger and survives server
 * restart. The freshness gate hides stale rows the boot sweep hasn't cleaned
 * up yet. Never report "still running" for a row older than any real run.
 */
/**
 * Pure helper (unit-testable without the ledger): parsed start-epoch when the
 * timestamp is valid AND within MAX_RUN_AGE_MS of `nowMs`; null otherwise.
 */
export function freshRunningStartedAtMs(
  iso: string | null | undefined,
  nowMs: number,
): number | null {
  if (!iso) return null;
  const startedMs = new Date(iso).getTime();
  if (!Number.isFinite(startedMs)) return null;
  if (nowMs - startedMs > MAX_RUN_AGE_MS) return null;
  return startedMs;
}

export function isTriggerRunning(name: string): boolean {
  return getTriggerRunningSince(name) !== null;
}

export function getTriggerRunningSince(
  name: string,
  row?: Pick<TriggerRow, "running_started_at"> | null,
): number | null {
  const startedAt =
    row !== undefined ? row?.running_started_at : getLedger().getTrigger(name)?.running_started_at;
  return freshRunningStartedAtMs(startedAt, Date.now());
}

/**
 * Stored config with corruption fallback: one corrupt config_json row must
 * not stall every trigger, so it runs on defaults with a warning instead.
 */
export function storedTriggerConfig(
  stored: TriggerRow | null,
  spec: TriggerSpec,
): Record<string, unknown> {
  if (!stored?.config_json) return spec.defaultConfig;
  const parsed = safeParseJsonRecord(stored.config_json);
  if (parsed == null) {
    logEvent("trigger.config.corrupt", { name: spec.name }, "warn");
    return spec.defaultConfig;
  }
  return spec.name === "audience-influencers"
    ? { ...parsed, maxCostUsd: audienceInfluencersMaxCost(parsed["maxCostUsd"]) }
    : parsed;
}

/**
 * Fire-and-forget wrapper around `runTriggerNow`. Throws synchronously if the
 * trigger is unknown, already running, or unready; finder errors are already
 * persisted by runTriggerNow. A process killed mid-run leaves
 * `running_started_at` set. The cold-boot sweep writes `killed_by_restart`.
 */
export function fireTriggerNow(name: string): void {
  const spec = TRIGGERS.find((t) => t.name === name);
  if (!spec) {
    throw new Error(`unknown trigger '${name}'`);
  }
  const ledger = getLedger();
  // Readiness gate: block the run synchronously so the server route can map
  // this to a 409 without the finder ever being invoked on a dead config.
  const stored = ledger.getTrigger(name);
  const config = storedTriggerConfig(stored, spec);
  const readiness = checkReadiness(spec, config);
  if (!readiness.ready) {
    throw new Error(`not ready: ${readiness.reason}`);
  }
  // Daily spend ceiling gate (issue #481): a manual "run now" click is still
  // an AUTOMATED paid call (as opposed to a human-reviewed /queue send), so it
  // is bound by the same install-wide ceiling as scheduled runs. This is an
  // early read-only check for a fast 409: runTriggerNow re-checks
  // atomically via tryReserveDailySpend right before firing, which is what
  // actually closes the race between two concurrent automated calls.
  const status = dailySpendStatus();
  if (status.ceilingReached && !isSpendFreeRun(spec, config)) {
    throw new Error(`not ready: ${spendCeilingReason(status)}`);
  }
  // Bootstrap the row if it doesn't exist yet: markTriggerRunning is an
  // UPDATE that no-ops on a missing row, so we'd silently lose state.
  if (!stored) {
    ledger.upsertTrigger({
      name,
      configJson: JSON.stringify(spec.defaultConfig),
      enabled: spec.enabledByDefault !== false,
    });
  }
  // Claim atomically so exactly one concurrent fire wins.
  // `staleCutoffIso` lets a fresh click reclaim a row whose stale
  // `running_started_at` never got cleared, instead of 409ing every retry.
  const nowIso = new Date().toISOString();
  const staleCutoffIso = new Date(Date.now() - MAX_RUN_AGE_MS).toISOString();
  const claimed = ledger.markTriggerRunning(name, nowIso, staleCutoffIso);
  if (!claimed) {
    throw new Error(`trigger '${name}' is already running`);
  }
  // Explicit catch (not `void`): a rejection before runTriggerNow's own
  // try/catch must surface AND clear the stranded `running_started_at`.
  runTriggerNow(name, { claimHeld: true, claimStartedAt: nowIso }).catch((err) => {
    const message = (err as Error).message ?? "runTriggerNow rejected";
    logEvent("trigger.run.fire_failed", { name, message_120: message.slice(0, 120) }, "error");
    try {
      ledger.updateTriggerLastPoll({
        name,
        expectedClaim: nowIso,
        summary: { error: `fire_failed: ${message}`, at: new Date().toISOString() },
      });
    } catch {
      // The boot sweep is the safety net.
    }
  });
}

/**
 * Run a single trigger immediately, ignoring dueAt and the enabled flag
 * (the founder explicitly asked). Persists last_polled_at + last_run_summary
 * so the watch loop respects the run.
 */
export async function runTriggerNow(
  name: string,
  options: { claimHeld?: boolean; claimStartedAt?: string } = {},
): Promise<TriggerRunOutcome> {
  startRun();
  const spec = TRIGGERS.find((t) => t.name === name);
  if (!spec) throw new Error(`unknown trigger '${name}'`);
  const ledger = getLedger();
  const stored = ledger.getTrigger(name);
  if (!stored) {
    ledger.upsertTrigger({
      name,
      configJson: JSON.stringify(spec.defaultConfig),
      enabled: spec.enabledByDefault !== false,
    });
  }
  const heldClaim = options.claimHeld
    ? (options.claimStartedAt ?? stored?.running_started_at)
    : null;
  const claimNowIso = heldClaim ?? new Date().toISOString();
  const config = storedTriggerConfig(stored, spec);
  const intervalMs = effectiveIntervalMs(spec, config);
  // Readiness re-check: fireTriggerNow already gates ad-hoc runs, but a direct
  // CLI/test caller hitting runTriggerNow should get the same protection.
  const readiness = checkReadiness(spec, config);
  if (!readiness.ready) {
    const message = `not ready: ${readiness.reason}`;
    // The finder never ran: release the claim and record why, but neither
    // stamp a poll nor step the company-batch cursor (company_batch_seq only
    // advances on a completed run): same as the scheduler's readiness skip.
    ledger.clearTriggerClaim({
      name,
      expectedClaim: heldClaim ?? null,
      summary: { error: message, at: new Date().toISOString() },
    });
    logEvent("trigger.run.skipped", { name, source: "ad_hoc", reason: readiness.reason });
    return { name, fired: false, error: message, nextDueInMs: intervalMs };
  }
  // Company-batch rotation cursor (issue #708). The PRE-run
  // company_batch_seq, read before this run touches it. `stored` is the row
  // fetched above, before any upsert/claim; a null row (first-ever run)
  // reads as cursor 0, same as `companyBatchCursorFor`'s own fallback.
  // `storedTriggerConfig` may return `spec.defaultConfig` itself (same
  // object reference) when there is no stored row yet, so a plain-property
  // assignment would leak this key into the shared module-level default for
  // every future call: spread into a fresh object instead.
  const runConfig: Record<string, unknown> = {
    ...config,
    _triggerBatchSeq: stored?.company_batch_seq ?? 0,
  };
  // fireTriggerNow claims before detaching its promise. Direct callers must
  // claim here so this exported boundary cannot overlap same-trigger runs.
  if (!heldClaim) {
    const staleCutoffIso = new Date(Date.now() - MAX_RUN_AGE_MS).toISOString();
    if (!ledger.markTriggerRunning(name, claimNowIso, staleCutoffIso)) {
      const message = `trigger '${name}' is already running`;
      return { name, fired: false, error: message, nextDueInMs: intervalMs };
    }
  }
  // Install-wide daily spend ceiling (issue #481): reserve this run's
  // worst-case cost against the day's budget BEFORE firing the finder. A
  // refusal here still clears the claim taken above (updateTriggerLastPoll
  // resets running_started_at), so a later run-now click isn't stuck behind
  // a phantom in-flight marker.
  // A wallet under `finderWalletFloorUsd` refuses the same way.
  const underFloor = await finderWalletFloorReason();
  const reservation = underFloor
    ? { granted: false as const, reason: underFloor }
    : reserveTriggerSpend(spec, config, claimNowIso);
  if (!reservation.granted) {
    // clearTriggerClaim, not updateTriggerLastPoll: the finder never ran, so
    // stamping last_polled_at would push this trigger's next-due a full
    // interval out even though it was refused with $0 spent. The ceiling
    // resetting (or headroom opening from a released reservation) wouldn't
    // un-stick it until the next scheduled poll, which could be hours away
    // (issue #481 review finding).
    ledger.clearTriggerClaim({
      name,
      expectedClaim: claimNowIso,
      summary: { error: reservation.reason, at: new Date().toISOString() },
    });
    logEvent("trigger.run.skipped", { name, source: "ad_hoc", reason: reservation.reason });
    return { name, fired: false, error: reservation.reason, nextDueInMs: intervalMs };
  }
  const startedAt = Date.now();
  logEvent("trigger.run.start", { name, source: "ad_hoc" });
  const scope = newPlatformScope();
  try {
    const result = await inPlatformScope(scope, () =>
      runFinderWithProductResearch(spec, runConfig, reservation.finderSpend, reservation.id),
    );
    const nextDueInMs = recordTriggerRun(name, result, scope, intervalMs, claimNowIso);
    recordRunDone(name, result, startedAt, Date.now() - startedAt);
    return { name, fired: true, result, nextDueInMs };
  } catch (err) {
    const message = (err as Error).message ?? "unknown error";
    const nextDueInMs = recordTriggerRun(
      name,
      { error: message, at: new Date().toISOString() },
      scope,
      intervalMs,
      claimNowIso,
    );
    logEvent(
      "trigger.run.error",
      {
        name,
        duration_ms: Date.now() - startedAt,
        message_120: message.slice(0, 120),
      },
      "error",
    );
    return { name, fired: true, error: message, nextDueInMs };
  } finally {
    reservation.release();
  }
}

/**
 * Run every registered trigger that's due. Persists last_polled_at + last_run_summary.
 * Returns one outcome per trigger so the caller can log + decide sleep duration.
 */
export async function runDueTriggers(
  options: { ignoreApprovalRate?: boolean } = {},
): Promise<TriggerRunOutcome[]> {
  startRun();
  const ledger = getLedger();
  const now = Date.now();
  const outcomes: TriggerRunOutcome[] = [];
  logEvent("watch.tick.start", { trigger_count: TRIGGERS.length });

  for (const spec of TRIGGERS) {
    const stored = ledger.getTrigger(spec.name);
    const defaultEnabled = spec.enabledByDefault !== false;
    if (!stored) {
      ledger.upsertTrigger({
        name: spec.name,
        configJson: JSON.stringify(spec.defaultConfig),
        enabled: defaultEnabled,
      });
    }

    const config = storedTriggerConfig(stored, spec);
    const intervalMs = effectiveIntervalMs(spec, config);

    const enabled = stored ? Boolean(stored.enabled) : defaultEnabled;
    if (!enabled) {
      outcomes.push({ name: spec.name, fired: false, nextDueInMs: intervalMs });
      continue;
    }

    // Company-batch rotation cursor (issue #708). The PRE-run
    // company_batch_seq, read before this run touches it. Same fallback as
    // runTriggerNow: a never-polled trigger (`stored` null) reads as cursor
    // 0. `storedTriggerConfig` may return `spec.defaultConfig` itself (same
    // object reference) when there is no stored row yet, so a plain-property
    // assignment would leak this key into the shared module-level default
    // for every future call: spread into a fresh object instead.
    const runConfig: Record<string, unknown> = {
      ...config,
      _triggerBatchSeq: stored?.company_batch_seq ?? 0,
    };

    // Readiness gate: skip without touching last_polled_at so a config fix is
    // picked up on the next tick, not the next interval boundary.
    const readiness = checkReadiness(spec, config);
    if (!readiness.ready) {
      outcomes.push({
        name: spec.name,
        fired: false,
        nextDueInMs: intervalMs,
        skippedReason: readiness.reason,
      });
      logEvent("trigger.run.skipped", {
        name: spec.name,
        source: "watch",
        reason: readiness.reason,
      });
      continue;
    }

    const approval = finderApprovalHealth(spec.name, config);
    if (approval.deprioritized && !options.ignoreApprovalRate) {
      outcomes.push({
        name: spec.name,
        fired: false,
        nextDueInMs: intervalMs,
        skippedReason: approval.reason ?? "low-approval-rate",
      });
      logEvent("trigger.run.skipped", {
        name: spec.name,
        source: "watch",
        reason: approval.reason,
        approval_rate: approval.rate,
        reviewed: approval.reviewed,
        threshold: approval.threshold,
      });
      continue;
    }

    const lastPolledMs = stored?.last_polled_at ? new Date(stored.last_polled_at).getTime() : 0;
    // A run a OneShot outage hit is due again at its retry time, if sooner.
    const retryMs = stored?.retry_after ? new Date(stored.retry_after).getTime() : Number.NaN;
    const dueAt = Number.isFinite(retryMs)
      ? Math.min(lastPolledMs + intervalMs, retryMs)
      : lastPolledMs + intervalMs;
    if (now < dueAt) {
      outcomes.push({ name: spec.name, fired: false, nextDueInMs: dueAt - now });
      continue;
    }

    // Atomic claim: same pattern as fireTriggerNow, so the scheduled path
    // can't race a manual click and double-spend; `staleCutoffIso` reclaims a
    // stale marker. Cleared by updateTriggerLastPoll on success/error.
    const claimNowIso = new Date().toISOString();
    const staleCutoffIso = new Date(Date.now() - MAX_RUN_AGE_MS).toISOString();
    const claimed = ledger.markTriggerRunning(spec.name, claimNowIso, staleCutoffIso);
    if (!claimed) {
      outcomes.push({ name: spec.name, fired: false, nextDueInMs: intervalMs });
      logEvent("trigger.run.skipped", {
        name: spec.name,
        source: "watch",
        reason: "already-running",
      });
      continue;
    }

    // Install-wide daily spend ceiling (issue #481): reserve this run's
    // worst-case cost before firing. Refused calls clear the claim taken
    // above (via updateTriggerLastPoll) so the trigger isn't stuck
    // "running" for the rest of the day.
    const underFloor = await finderWalletFloorReason();
    const reservation = underFloor
      ? { granted: false as const, reason: underFloor }
      : reserveTriggerSpend(spec, config, claimNowIso);
    if (!reservation.granted) {
      // clearTriggerClaim, not updateTriggerLastPoll (issue #481 review
      // finding): see fireTriggerNow's matching comment: stamping
      // last_polled_at on a refusal would delay the NEXT scheduled attempt
      // by a full interval even though this one never actually ran.
      ledger.clearTriggerClaim({
        name: spec.name,
        expectedClaim: claimNowIso,
        summary: { error: reservation.reason, at: new Date().toISOString() },
      });
      outcomes.push({
        name: spec.name,
        fired: false,
        nextDueInMs: intervalMs,
        skippedReason: reservation.reason,
      });
      logEvent("trigger.run.skipped", {
        name: spec.name,
        source: "watch",
        reason: reservation.reason,
      });
      continue;
    }

    const startedAt = Date.now();
    logEvent("trigger.run.start", { name: spec.name, source: "watch" });
    const scope = newPlatformScope();
    try {
      const result = await inPlatformScope(scope, () =>
        runFinderWithProductResearch(spec, runConfig, reservation.finderSpend, reservation.id),
      );
      const durationMs = Date.now() - startedAt;
      const nextDueInMs = recordTriggerRun(spec.name, result, scope, intervalMs, claimNowIso);
      recordRunDone(spec.name, result, startedAt, durationMs);
      outcomes.push({
        name: spec.name,
        fired: true,
        result,
        duration_ms: durationMs,
        nextDueInMs,
      });
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const message = (err as Error).message ?? "unknown error";
      const nextDueInMs = recordTriggerRun(
        spec.name,
        { error: message, at: new Date().toISOString() },
        scope,
        intervalMs,
        claimNowIso,
      );
      logEvent(
        "trigger.run.error",
        {
          name: spec.name,
          duration_ms: durationMs,
          message_120: message.slice(0, 120),
        },
        "error",
      );
      outcomes.push({
        name: spec.name,
        fired: true,
        error: message,
        duration_ms: durationMs,
        nextDueInMs,
      });
    } finally {
      reservation.release();
    }
  }
  logEvent("watch.tick.done", { fired: outcomes.filter((o) => o.fired).length });
  return outcomes;
}

/** Waits before the early retries of a run a OneShot outage hit; then the normal interval. */
export const OUTAGE_RETRY_WAITS_MS = [30 * 60_000, 60 * 60_000, 120 * 60_000];

/**
 * A finished run, for both the ad-hoc and the scheduled path: the
 * `trigger.run.done` event, and its `finder_runs` row for the daily funnel
 * (`GET /api/measure/funnel`). A failed write is logged and never fails the run.
 */
function recordRunDone(
  name: string,
  result: FinderResult,
  startedAt: number,
  durationMs: number,
): void {
  logEvent("trigger.run.done", {
    name,
    duration_ms: durationMs,
    candidates: result.candidates,
    enqueued: result.enqueued,
    dropped_icp: result.droppedIcp,
    dropped_role: result.droppedRole ?? 0,
    dropped_dup: result.droppedDuplicate,
    dropped_enrich: result.droppedEnrichment,
    cost_usd: result.costUsd,
    halted: result.halted ?? null,
  });
  try {
    getLedger().insertFinderRun({
      name,
      source: result.source,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date(startedAt + durationMs).toISOString(),
      candidates: result.candidates,
      enqueued: result.enqueued,
      droppedDuplicate: result.droppedDuplicate,
      droppedEnrichment: result.droppedEnrichment,
      droppedRole: result.droppedRole ?? 0,
      droppedIcp: result.droppedIcp,
      costUsd: result.costUsd,
      halted: result.halted ?? null,
    });
  } catch (err) {
    logEvent(
      "error.swallowed",
      { kind: "finder_runs.insert", message_120: ((err as Error)?.message ?? "").slice(0, 120) },
      "warn",
    );
  }
}

/**
 * Record a finished run. A run a OneShot outage hit (platform-health.ts) says
 * so in its summary and is tried again after the next wait in
 * OUTAGE_RETRY_WAITS_MS instead of a whole interval later; nothing it failed
 * was cached, so the retry redoes only that work. Returns when it is due next.
 */
function recordTriggerRun(
  name: string,
  summary: object,
  scope: PlatformScope,
  intervalMs: number,
  expectedClaim: string,
): number {
  const ledger = getLedger();
  const paused = runOutage(scope);
  if (!paused) {
    ledger.updateTriggerLastPoll({ name, expectedClaim, summary });
    return intervalMs;
  }
  const done = ledger.getTrigger(name)?.outage_retries ?? 0;
  const wait = OUTAGE_RETRY_WAITS_MS[done];
  if (wait === undefined || wait >= intervalMs) {
    // Out of early retries: the normal interval, and the next outage starts over.
    ledger.updateTriggerLastPoll({ name, expectedClaim, summary: { ...summary, paused } });
    logEvent("trigger.run.paused", { name, reason: paused, retry_at: null }, "warn");
    return intervalMs;
  }
  const retryAt = new Date(Date.now() + wait).toISOString();
  ledger.updateTriggerLastPoll({
    name,
    expectedClaim,
    summary: { ...summary, paused, retryAt },
    retryAfter: retryAt,
    outageRetries: done + 1,
  });
  logEvent(
    "trigger.run.paused",
    { name, reason: paused, retry_at: retryAt, retry: done + 1, platform_errors: scope.errors },
    "warn",
  );
  return wait;
}

export function nextSleepMs(outcomes: TriggerRunOutcome[]): number {
  if (outcomes.length === 0) return 60 * 60 * 1000;
  const min = Math.min(...outcomes.map((o) => o.nextDueInMs));
  // Floor at 60s, ceiling at 1h to keep the loop responsive without busy-waiting.
  return Math.max(60_000, Math.min(60 * 60 * 1000, min));
}
