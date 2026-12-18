import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  capGroupKey,
  configDir,
  dailySpendStatus,
  daysAgoSqliteUtc,
  getBalance,
  getGmailProfile,
  getLedger,
  GMAIL_AUTH_HINT,
  isGroupOrWorldAccessible,
  sharedDbPath,
  sharedDir,
  gmailAccountFor,
  hasCalendarScope,
  hasMailboxConnectionOverride,
  identityCapacities,
  listSendingDomains,
  listSmartleadAccounts,
  linkedInProfileReadBlocker,
  LLM_KEY_ENV,
  llmApiKey,
  loadConfig,
  mailboxHealth,
  smartleadApiKey,
  type SmartleadAccount,
  missingGmailSecrets,
  oneshotEnvReady,
  paidCacheStats,
  resolveIdentities,
  secretSource,
  secretsPath,
  sqliteToIso,
  currentWorkspaceName,
  listWorkspaces,
  loadGmailTokens,
  spendCeilingReason,
  type OneShotConfig,
  llmProxyOrigin,
} from "@oneshot-gtm/core";
import {
  finderApprovalHealth,
  storedTriggerConfig,
  testSourceRepo,
  TRIGGERS,
} from "@oneshot-gtm/find";
import { listLlmModels } from "./llm-models.ts";

type CheckSeverity = "ok" | "warn" | "fail";

/** Every local SQLite file: each workspace's ledger (active one first) and the shared stores. */
function stateDatabasePaths(): string[] {
  const ledgers = [
    join(configDir(), "ledger.sqlite"),
    ...listWorkspaces().map(([, entry]) => join(entry.home, "ledger.sqlite")),
  ];
  const shared = [
    sharedDbPath(),
    join(sharedDir(), "reply-review.sqlite"),
    join(sharedDir(), "linkedin-inbox.sqlite"),
  ];
  return [...new Set([...ledgers, ...shared])];
}

/** Trimmable receipt payload size above which doctor suggests compact-receipts. */
const RECEIPT_PAYLOAD_WARN_BYTES = 20 * 1048576;
const RECEIPT_TRIM_CACHE_TTL_MS = 10 * 60_000;
const DOCTOR_EXTERNAL_TIMEOUT_MS = 5_000;
let receiptTrimCache: { key: string; at: number; reclaimable: number } | null = null;

function withDoctorTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Section a check renders under in the dashboard's grouped Doctor panel. */
type CheckGroup = "install" | "senders" | "deliverability" | "finders" | "spend";

interface CheckResult {
  name: string;
  group: CheckGroup;
  severity: CheckSeverity;
  message: string;
  hint?: string;
  approvalRate?: number | null;
  approved?: number;
  reviewed?: number;
  threshold?: number;
  windowDays?: number;
  minSamples?: number;
  deprioritized?: boolean;
  /** `wallet balance` only: the USDC amount and when it was read (see `cachedBalance`). */
  balanceUsd?: number;
  balanceCheckedAt?: string;
}

/** How long a wallet balance read is reused before the doctor asks the chain again. */
export const BALANCE_CACHE_MS = 24 * 60 * 60_000;
/** Below this the wallet pill warns: a day of finders at ~$2-3 would drain it. */
export const LOW_BALANCE_USD = 5;
const BALANCE_CACHE_KEY = "wallet-balance";

/**
 * Cache wallet balance in the ledger for a day because the masthead polls every
 * minute and each live read costs an RPC round-trip. Refresh bypasses the cache.
 * Cache failures fall back to a live read for older ledgers and test doubles.
 */
export async function cachedBalance(
  refresh = false,
): Promise<{ balance: string; checkedAt: string; cached: boolean }> {
  if (!refresh) {
    try {
      const raw = getLedger().getProductResearchCache(BALANCE_CACHE_KEY, BALANCE_CACHE_MS);
      if (raw) {
        const parsed = JSON.parse(raw) as { balance?: unknown; checkedAt?: unknown };
        if (typeof parsed.balance === "string" && typeof parsed.checkedAt === "string") {
          return { balance: parsed.balance, checkedAt: parsed.checkedAt, cached: true };
        }
      }
    } catch {
      // no cache on this ledger: read live
    }
  }
  const bal = await getBalance();
  const checkedAt = new Date().toISOString();
  try {
    getLedger().setProductResearchCache(
      BALANCE_CACHE_KEY,
      JSON.stringify({ balance: bal.balance, checkedAt }),
    );
  } catch {
    // best-effort
  }
  return { balance: bal.balance, checkedAt, cached: false };
}

/** "3h ago" / "2d ago" for the balance line; "just now" under a minute. */
function ageLabel(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function finderApprovalChecks(): CheckResult[] {
  const ledger = getLedger();
  return TRIGGERS.map((spec) => {
    const health = finderApprovalHealth(
      spec.name,
      storedTriggerConfig(ledger.getTrigger(spec.name), spec),
    );
    const pct = health.rate == null ? "no reviewed rows" : `${(health.rate * 100).toFixed(1)}%`;
    const result: CheckResult = {
      name: `finder ${spec.name}`,
      group: "finders",
      severity: health.deprioritized ? "warn" : "ok",
      message: health.sufficientData
        ? `${pct} approved (${health.approved}/${health.reviewed}, ${health.windowDays}d)${health.deprioritized ? " — deprioritized: low-approval-rate" : ""}`
        : `${pct} (${health.reviewed}/${health.minSamples} reviewed minimum) — insufficient data, no penalty`,
      approvalRate: health.rate,
      approved: health.approved,
      reviewed: health.reviewed,
      threshold: health.threshold,
      windowDays: health.windowDays,
      minSamples: health.minSamples,
      deprioritized: health.deprioritized,
    };
    if (health.deprioritized) {
      result.hint =
        "tune approvalRateThreshold in the trigger config or use --ignore-approval-rate";
    }
    return result;
  });
}

/** Trailing window for the bounce rate: long enough to accumulate signal at founder-scale volume. */
const BOUNCE_WINDOW_DAYS = 30;
/**
 * Minimum send sample for reporting a bounce rate; at low volume a single bad
 * address can make a healthy mailbox look unhealthy.
 */
const MIN_SENDS_TO_JUDGE = 20;
/** Industry rule of thumb: sustained hard bounces above ~2% start costing reputation, ~5% is where providers act. */
const HARD_WARN_RATE = 0.02;
const HARD_FAIL_RATE = 0.05;
/**
 * Extra send-history days in the bounce-rate denominator. DSNs arrive after
 * the send, so equal windows can count a bounce while excluding its send and
 * inflate the rate. Two extra days cover delayed DSNs, biasing the rate slightly
 * low instead.
 */
const SEND_WINDOW_GRACE_DAYS = 2;

/**
 * Per-identity delivery health from harvested DSNs. Two numbers, deliberately
 * not averaged together:
 *  - hard-bounce RATE: list quality. Noisy at low volume, hence the sample gate.
 *  - policy-block COUNT: reputation. Reported from the first occurrence, because
 *    a single "blocked as spam" is a real signal about the sending domain and
 *    would vanish if divided into a percentage.
 */
function deliverabilityChecks(): CheckResult[] {
  const results: CheckResult[] = [];
  try {
    const ledger = getLedger();
    const identities = resolveIdentities(loadConfig());
    const since = new Date(Date.now() - BOUNCE_WINDOW_DAYS * 24 * 3600 * 1000);
    const stats = ledger.bounceStatsByIdentity({ sinceIso: since.toISOString() });

    // Bounce detection reads DSNs out of a mailbox we can authenticate to, so
    // it only covers Gmail identities. A OneShot send's return path belongs to
    // the platform, and Smartlead hosts its mailboxes: neither surfaces DSNs
    // to us, so those identities are structurally invisible here. Saying so
    // matters: silence about an unmonitored sender reads as "no bounces" when
    // it means "we can't tell".
    const blind = identities.filter((i) => i.provider !== "gmail");
    if (blind.length > 0) {
      const providers = [...new Set(blind.map((i) => i.provider))].join(", ");
      results.push({
        name: "deliverability",
        group: "deliverability",
        severity: "warn",
        message: `${blind.length} identit${blind.length === 1 ? "y" : "ies"} not covered (${providers}) — bounce detection reads DSNs from Gmail mailboxes only`,
      });
    }

    // Nothing has ever bounced anywhere: say so once instead of emitting a
    // reassuring "0.0%" per identity that only means the sweep hasn't run.
    if (stats.size === 0) {
      const gmailCount = identities.length - blind.length;
      results.push({
        name: "deliverability",
        group: "deliverability",
        severity: "ok",
        message:
          gmailCount === 0
            ? `no Gmail identity to monitor — no bounce data available`
            : `no delivery failures recorded in the last ${BOUNCE_WINDOW_DAYS}d`,
      });
      return results;
    }
    for (const identity of identities) {
      if (identity.provider !== "gmail") continue; // reported once above, as uncovered
      const s = stats.get(identity.id);
      const sent = ledger.countEmailSendsSince(
        identity.id,
        daysAgoSqliteUtc(BOUNCE_WINDOW_DAYS + SEND_WINDOW_GRACE_DAYS),
      );
      const label = identity.address ?? identity.sendingDomain ?? identity.id;
      // A monitored identity with no bounces gets its own line rather than
      // being skipped. Silently omitting it is indistinguishable from "not
      // evaluated", and once ANOTHER identity is reporting numbers, the
      // absence of a line reads as an oversight rather than as good news.
      if (!s) {
        results.push({
          name: "deliverability",
          group: "deliverability",
          severity: "ok",
          message:
            sent === 0
              ? `${label} no sends in the last ${BOUNCE_WINDOW_DAYS}d`
              : `${label} 0 bounced of ${sent} sent (${BOUNCE_WINDOW_DAYS}d)`,
        });
        continue;
      }
      const blockNote =
        s.block > 0
          ? ` — ${s.block} spam-block${s.block === 1 ? "" : "s"}, check content/volume`
          : "";

      if (sent < MIN_SENDS_TO_JUDGE) {
        results.push({
          name: "deliverability",
          group: "deliverability",
          severity: s.block > 0 ? "warn" : "ok",
          message: `${label} ${s.hard} hard / ${s.block} blocked of ${sent} sent (${BOUNCE_WINDOW_DAYS}d) — too few sends to rate${blockNote}`,
        });
        continue;
      }

      const rate = s.hard / sent;
      const pct = `${(rate * 100).toFixed(1)}%`;
      const severity: CheckSeverity =
        rate > HARD_FAIL_RATE ? "fail" : rate > HARD_WARN_RATE || s.block > 0 ? "warn" : "ok";
      results.push({
        name: "deliverability",
        group: "deliverability",
        severity,
        message: `${label} ${pct} bounced (${s.hard}/${sent}, ${BOUNCE_WINDOW_DAYS}d)${blockNote}`,
        ...(severity === "ok"
          ? {}
          : {
              hint:
                rate > HARD_WARN_RATE
                  ? "verify emails before sending — hard bounces are dead addresses"
                  : "spam-blocks are a reputation signal, not a bad address",
            }),
      });
    }
  } catch (err) {
    results.push({
      name: "deliverability",
      group: "deliverability",
      severity: "warn",
      message: `could not evaluate: ${(err as Error).message}`,
    });
  }
  return results;
}

/** A placement result older than this is reported as stale: reputation moves. */
const CANARY_STALE_DAYS = 14;

/**
 * Report the last placement canary without sending mail. Running a canary on
 * every doctor invocation would spend reputation and train the seed filter
 * through repeated sends.
 */
function placementCheck(): CheckResult {
  try {
    const last = getLedger().latestCanaryResult();
    if (!last) {
      return {
        name: "inbox placement",
        group: "deliverability",
        severity: "ok",
        message: "never tested",
        hint: "run: bun run cli -- gmail placement (needs a second authorized Gmail account)",
      };
    }
    const ageDays = Math.floor(
      (Date.now() - new Date(sqliteToIso(last.created_at)).getTime()) / 86_400_000,
    );
    const age = Number.isFinite(ageDays) ? `${ageDays}d ago` : "unknown age";
    const auth = `spf=${last.spf} dkim=${last.dkim} dmarc=${last.dmarc}`;
    const caveat = last.same_domain ? " · same-domain, not a real-world verdict" : "";
    // A tab-binned message is delivered but unread in practice, so it is not an
    // "ok" outcome for cold outreach even though nothing rejected it.
    const severity: CheckSeverity =
      last.placement === "spam"
        ? "fail"
        : last.placement === "promotions" ||
            last.placement === "tab" ||
            last.placement === "not_delivered" ||
            last.same_domain === 1 ||
            ageDays > CANARY_STALE_DAYS
          ? "warn"
          : "ok";
    return {
      name: "inbox placement",
      group: "deliverability",
      severity,
      message: `${last.placement} (${age}) · ${auth}${caveat}`,
      ...(ageDays > CANARY_STALE_DAYS
        ? { hint: `last tested ${age} — re-run: bun run cli -- gmail placement` }
        : {}),
    };
  } catch (err) {
    return {
      name: "inbox placement",
      group: "deliverability",
      severity: "warn",
      message: `could not evaluate: ${(err as Error).message}`,
    };
  }
}

/** How far back the doctor looks for delivery mismatches. */
const DELIVERY_WINDOW_DAYS = 7;

/**
 * A Smartlead mailbox still on the Smartlead send API (`sendVia` absent or
 * "provider") has no idempotency key: the API queues and can retry, so one
 * send can reach the recipient more than once. Null when it already sends
 * via keyed direct SMTP. `connected` = the inbox sync reaches this mailbox
 * directly, so it can flip right away.
 */
export function smartleadApiPathNote(
  identity: { id: string; sendVia?: "provider" | "smtp" },
  connected: ReadonlySet<string>,
): { message: string; hint: string } | null {
  if (identity.sendVia === "smtp") return null;
  const flip = `bun run cli -- identities send-via ${identity.id} smtp`;
  return {
    message: " · sends via Smartlead's API, with no duplicate protection",
    hint: connected.has(identity.id)
      ? `Switch to keyed direct SMTP: ${flip}`
      : `Connect this mailbox's IMAP/SMTP (the inbox's mailbox settings), then: ${flip}`,
  };
}

/**
 * Sent-folder delivery checks (send-delivery.ts): a Smartlead or Gmail send
 * whose mailbox holds more than one copy (the provider retried underneath
 * us), or none at all, in the last week. The CLI lists every row.
 */
export function deliveryCheck(): CheckResult {
  try {
    const since = new Date(Date.now() - DELIVERY_WINDOW_DAYS * 86_400_000).toISOString();
    const mismatches = getLedger().sendDelivery.recentMismatches(since);
    const dupes = mismatches.filter((m) => m.status === "duplicate");
    const missing = mismatches.filter((m) => m.status === "not_found");
    if (mismatches.length === 0) {
      return {
        name: "send delivery",
        group: "deliverability",
        severity: "ok",
        message: `every checked send delivered once (last ${DELIVERY_WINDOW_DAYS}d)`,
      };
    }
    const parts: string[] = [];
    if (dupes.length > 0) {
      const rows = dupes
        .map((d) => (d.queueId != null ? `#${d.queueId}` : `receipt ${d.receiptId}`))
        .slice(0, 5)
        .join(", ");
      parts.push(
        `${dupes.length} send${dupes.length === 1 ? "" : "s"} delivered more than once (${rows})`,
      );
    }
    if (missing.length > 0) {
      parts.push(`${missing.length} not found in Sent`);
    }
    return {
      name: "send delivery",
      group: "deliverability",
      severity: "warn",
      message: `${parts.join(" · ")} in the last ${DELIVERY_WINDOW_DAYS}d`,
      hint: "details: bun run cli -- sends check --since 7d",
    };
  } catch (err) {
    return {
      name: "send delivery",
      group: "deliverability",
      severity: "warn",
      message: `could not evaluate: ${(err as Error).message}`,
    };
  }
}

/**
 * Workspace identity + cross-workspace guardrails. Other workspaces' homes are
 * read by PATH (config.json / gmail-tokens.json): core's config is bound to
 * THIS home at import time and can't be re-pointed. Sharing a sending domain
 * across workspaces silently doubles its daily budget (caps are per-ledger);
 * sharing a Gmail account cross-wires reply detection (both pollers see both
 * products' replies).
 */
function workspaceChecks(cfg: ReturnType<typeof loadConfig>): CheckResult[] {
  const out: CheckResult[] = [];
  const name = currentWorkspaceName();
  let all: ReturnType<typeof listWorkspaces> = [];
  try {
    all = listWorkspaces();
  } catch (err) {
    out.push({
      name: "workspace",
      group: "install",
      severity: "warn",
      message: `${name} · ${configDir()}`,
      hint: `workspace registry unreadable: ${(err as Error).message}`,
    });
    return out;
  }
  const mine = all.find(([n]) => n === name)?.[1];
  out.push({
    name: "workspace",
    group: "install",
    severity: "ok",
    message: `${name} · ${configDir()}${mine ? ` · port ${mine.port}` : ""}`,
  });

  const myIdentities = resolveIdentities(cfg);
  const myDomains = new Set(
    myIdentities
      .map((i) => (i.provider === "oneshot" ? (i.sendingDomain ?? cfg.sendingDomain) : null))
      .filter((d): d is string => !!d)
      .map((d) => d.toLowerCase()),
  );
  // Identity `address` is informational and absent in legacy Gmail mode; the
  // token store is what actually polls, so it's the authoritative list.
  const myGmail = new Set(
    [
      ...myIdentities.map((i) => (i.provider === "gmail" ? i.address : null)),
      ...Object.values(loadGmailTokens()).map((t) => t.address),
    ]
      .filter((a): a is string => !!a)
      .map((a) => a.toLowerCase()),
  );
  const mySmartlead = new Set(
    myIdentities
      .map((i) => (i.provider === "smartlead" ? i.address : null))
      .filter((a): a is string => !!a)
      .map((a) => a.toLowerCase()),
  );
  const portsSeen = new Map<number, string>();
  for (const [other, entry] of all) {
    if (entry.port && portsSeen.has(entry.port)) {
      out.push({
        name: `workspace port ${entry.port}`,
        group: "install",
        severity: "warn",
        message: `'${other}' and '${portsSeen.get(entry.port)}' both default to :${entry.port}`,
        hint: "run one with --port, or recreate the workspace",
      });
    }
    if (entry.port) portsSeen.set(entry.port, other);
    if (other === name) continue;
    const theirCfg = readJson<{
      sendingDomain?: string | null;
      emailProvider?: string | null;
      emailIdentities?: Array<{
        provider: string;
        sendingDomain?: string | null;
        address?: string | null;
      }> | null;
    }>(join(entry.home, "config.json"));
    const theirTokens = readJson<Record<string, { address?: string }>>(
      join(entry.home, "gmail-tokens.json"),
    );
    if (!theirCfg) continue;
    const theirDomains = new Set(
      (theirCfg.emailIdentities ?? [])
        .map((i) => (i.provider === "oneshot" ? (i.sendingDomain ?? theirCfg.sendingDomain) : null))
        .concat(
          // Mirror resolveIdentities: no pool OR an empty pool sends via sendingDomain.
          // …except a legacy Gmail install, whose sendingDomain is inert.
          (theirCfg.emailIdentities == null || theirCfg.emailIdentities.length === 0) &&
            theirCfg.emailProvider !== "gmail"
            ? [theirCfg.sendingDomain ?? null]
            : [],
        )
        .filter((d): d is string => !!d)
        .map((d) => d.toLowerCase()),
    );
    const theirGmail = new Set(
      [
        ...(theirCfg.emailIdentities ?? []).map((i) => (i.provider === "gmail" ? i.address : null)),
        ...Object.values(theirTokens ?? {}).map((t) => t.address ?? null),
      ]
        .filter((a): a is string => !!a)
        .map((a) => a.toLowerCase()),
    );
    for (const d of myDomains) {
      if (theirDomains.has(d)) {
        out.push({
          name: `sending domain ${d}`,
          group: "senders",
          severity: "warn",
          message: `also used by workspace '${other}' — caps are per-workspace, so the domain's real daily budget is doubled`,
          hint: "give each workspace its own sending domain (oneshot-gtm identities add)",
        });
      }
    }
    for (const a of myGmail) {
      if (theirGmail.has(a)) {
        out.push({
          name: `gmail ${a}`,
          group: "senders",
          severity: "warn",
          message: `also authorized in workspace '${other}' — both inbox pollers will see both products' replies`,
          hint: "use a separate Gmail account per workspace",
        });
      }
    }
    const theirSmartlead = new Set(
      (theirCfg.emailIdentities ?? [])
        .map((i) => (i.provider === "smartlead" ? i.address : null))
        .filter((a): a is string => !!a)
        .map((a) => a.toLowerCase()),
    );
    for (const a of mySmartlead) {
      if (theirSmartlead.has(a)) {
        out.push({
          name: `smartlead ${a}`,
          group: "senders",
          severity: "warn",
          message: `also registered in workspace '${other}' — caps are per-workspace, so the mailbox's real daily budget is doubled`,
          hint: "register each Smartlead mailbox in only one workspace",
        });
      }
    }
  }
  return out;
}

/**
 * Both GitHub finders share the unauthenticated quota of 60 requests/hour/IP.
 * A github-stars pass can exhaust it, causing a 403 rather than slower reads.
 * Report credentials only when a GitHub finder is enabled.
 */
function githubTokenCheck(): CheckResult | null {
  let enabled: string[];
  try {
    enabled = getLedger()
      .listTriggers()
      .filter((t) => t.enabled === 1 && t.name.startsWith("github-"))
      .map((t) => t.name);
  } catch {
    return null; // ledger unreadable: its own check already reports that
  }
  if (enabled.length === 0) return null;

  const src = secretSource("GITHUB_TOKEN");
  if (process.env["GITHUB_TOKEN"]) {
    return {
      name: "github token",
      group: "install",
      severity: "ok",
      message: `set (${src ?? "?"}) — 5,000 req/hr`,
    };
  }
  return {
    name: "github token",
    group: "install",
    severity: "warn",
    message: `GITHUB_TOKEN not set — ${enabled.join(", ")} limited to 60 req/hr and will halt on 403`,
    hint: `create a classic token with NO scopes at https://github.com/settings/tokens/new, then add GITHUB_TOKEN=... to ${secretsPath()}`,
  };
}

/**
 * The connected source repo, when there is one: can its ref be resolved and
 * its files listed? A failure is a warn, not a fail: replies still draft,
 * how-it-works questions just stay unanswered from the code. The result is
 * kept for a few minutes per repo setting: doctor runs on page loads, and a
 * GitHub check costs three API calls.
 */
const SOURCE_REPO_CHECK_TTL_MS = 10 * 60_000;
let sourceRepoCheckCache: {
  key: string;
  at: number;
  test: Awaited<ReturnType<typeof testSourceRepo>>;
} | null = null;

async function sourceRepoCheck(cfg: OneShotConfig): Promise<CheckResult | null> {
  if (!cfg.sourceRepo?.path?.trim() && !cfg.sourceRepo?.url?.trim()) return null;
  const key = JSON.stringify(cfg.sourceRepo);
  const cached =
    sourceRepoCheckCache?.key === key &&
    Date.now() - sourceRepoCheckCache.at < SOURCE_REPO_CHECK_TTL_MS
      ? sourceRepoCheckCache.test
      : null;
  const test = cached ?? (await testSourceRepo(cfg.sourceRepo));
  if (!cached) sourceRepoCheckCache = { key, at: Date.now(), test };
  if (test.ok)
    return {
      name: "source repo",
      group: "install",
      severity: "ok",
      message: `${test.backend} · ${test.ref} @ ${test.commit?.slice(0, 7)} · ${test.readableFiles} readable files`,
    };
  return {
    name: "source repo",
    group: "install",
    severity: "warn",
    message: test.error ?? "the source repo could not be read",
    hint: "Check the source repo on /setup (Product brief).",
  };
}

/**
 * What live profile reads go through. A connected account that may view
 * profiles is "ok". Selection errors pause sends and reads. Without an explicit
 * selection, one that needs a reconnect or the grant, with no working
 * browser session behind it, is a warn: the reads are paused. Otherwise the
 * browser session reports: unset is fine (person research falls back to the
 * provider's history) and says so at "ok"; a cookie that never seeded a
 * session, or one a read found expired, is a warn. The tier silently
 * degrades otherwise.
 */
function linkedinSessionCheck(cfg: OneShotConfig): CheckResult {
  const cookieSrc = secretSource("LINKEDIN_SESSION_COOKIE");
  const cookieSet = Boolean(process.env["LINKEDIN_SESSION_COOKIE"]);
  const name = "linkedin session";
  // The connected account is the read path; the browser session below is
  // only the fallback when no account may view profiles.
  let blocker: ReturnType<typeof linkedInProfileReadBlocker> = "none";
  try {
    blocker = linkedInProfileReadBlocker();
  } catch {
    // an unreadable inbox store leaves the browser session to report
  }
  if (
    blocker === "ambiguous" ||
    blocker === "missing" ||
    (blocker === "disconnected" && cfg.linkedin?.accountKey)
  ) {
    return {
      name,
      group: "install",
      severity: "warn",
      message: `${
        blocker === "ambiguous"
          ? "several LinkedIn accounts are connected; this workspace has not selected one"
          : blocker === "missing"
            ? "this workspace's selected LinkedIn account was removed or is missing"
            : "this workspace's selected LinkedIn account is disconnected"
      } — LinkedIn sends and live profile reads are paused`,
      hint: "choose a connected account on /setup → LinkedIn (linkedin.accountKey), or reconnect the selected account",
    };
  }
  if (blocker === null) {
    return {
      name,
      group: "install",
      severity: "ok",
      message: "live profile reads go through the connected LinkedIn account (silent views)",
    };
  }
  const browserOk = Boolean(
    cfg.linkedinBrowserProfileId && cfg.linkedinSessionCheckedAt && !cfg.linkedinSessionInvalidAt,
  );
  if (blocker !== "none" && (!browserOk || cfg.linkedin?.accountKey)) {
    return {
      name,
      group: "install",
      severity: "warn",
      message:
        blocker === "no-grant"
          ? "the connected LinkedIn account may not view profiles — live profile reads are paused"
          : "the LinkedIn account needs a reconnect — live profile reads are paused",
      hint: "reconnect the LinkedIn account on /setup and allow profile views",
    };
  }
  if (!cfg.linkedinBrowserProfileId && !cookieSet) {
    return {
      name,
      group: "install",
      severity: "ok",
      message: "LinkedIn not connected — person research uses provider history only",
    };
  }
  const via = cookieSet ? `cookie (${cookieSrc ?? "?"})` : "browser login";
  if (cfg.linkedinSessionInvalidAt) {
    return {
      name,
      group: "install",
      severity: "warn",
      message: `LinkedIn session (${via}) expired ${cfg.linkedinSessionInvalidAt} — live profile reads are paused`,
      hint: "reconnect on /setup (Connect LinkedIn, or paste a fresh li_at) or run `oneshot-gtm config linkedin-session`",
    };
  }
  if (!cfg.linkedinSessionCheckedAt || !cfg.linkedinBrowserProfileId) {
    return {
      name,
      group: "install",
      severity: "warn",
      message: `LinkedIn connection (${via}) started but the session was never checked — live profile reads wait for it`,
      hint: "finish the login on /setup or run `oneshot-gtm config linkedin-session`",
    };
  }
  return {
    name,
    group: "install",
    severity: "ok",
    message: `connected via ${via} · logged in as ${cfg.linkedinSessionName ?? "(name unknown)"} (checked ${cfg.linkedinSessionCheckedAt})`,
  };
}

/**
 * Same only-when-enabled shape as the GitHub check, but engine-aware: the
 * x-reposters trigger reads whichever credentials its configured engine needs.
 * First-party (default) needs all four OAuth1 user-context vars. An app-only
 * bearer token 401s on every v2 read the finder makes, so "some creds set" is
 * not enough. The twitterapi.io engine needs only its API key.
 */
function xCredsCheck(): CheckResult | null {
  let rows: Array<{ name: string; config_json?: string | null }>;
  try {
    rows = getLedger()
      .listTriggers()
      .filter((t) => t.enabled === 1 && t.name.startsWith("x-"));
  } catch {
    return null; // ledger unreadable: its own check already reports that
  }
  if (rows.length === 0) return null;

  let engine = "xapi";
  try {
    const cfg = JSON.parse(rows[0]?.config_json ?? "{}") as Record<string, unknown>;
    if (cfg["engine"] === "twitterapiio") engine = "twitterapiio";
  } catch {
    // unparseable config: assume the default engine
  }

  if (engine === "twitterapiio") {
    if (process.env["TWITTERAPI_IO_KEY"]) {
      return {
        name: "x creds (twitterapi.io)",
        group: "install",
        severity: "ok",
        message: `TWITTERAPI_IO_KEY set (${secretSource("TWITTERAPI_IO_KEY") ?? "?"})`,
      };
    }
    return {
      name: "x creds (twitterapi.io)",
      group: "install",
      severity: "warn",
      message: "TWITTERAPI_IO_KEY not set — x-reposters cannot harvest",
      hint: 'add TWITTERAPI_IO_KEY=... to .env (third-party scraper engine — ~55x cheaper than the X API; switch the trigger\'s `engine` to "xapi" for first-party)',
    };
  }

  const missing = ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"].filter(
    (k) => !process.env[k],
  );
  if (missing.length === 0) {
    return {
      name: "x creds (first-party)",
      group: "install",
      severity: "ok",
      message: "OAuth1 user-context creds set",
    };
  }
  return {
    name: "x creds (first-party)",
    group: "install",
    severity: "warn",
    message: `${missing.join(", ")} not set — x-reposters cannot harvest`,
    hint: 'add the four OAuth1 user-context values from your X developer app to .env (app-only bearer tokens 401 on v2 reads); or set the trigger\'s `engine` to "twitterapiio" with TWITTERAPI_IO_KEY',
  };
}

function readJson<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Report today's install-wide spend against the configured automation ceiling.
 * This check neither reserves nor mutates spend. Hide it when no ceiling is set.
 */
function dailySpendCeilingCheck(): CheckResult | null {
  let status: ReturnType<typeof dailySpendStatus>;
  try {
    status = dailySpendStatus();
  } catch (err) {
    return {
      name: "daily spend ceiling",
      group: "spend",
      severity: "warn",
      message: `could not evaluate: ${(err as Error).message}`,
    };
  }
  if (status.ceilingUsd == null) return null;
  return {
    name: "daily spend ceiling",
    group: "spend",
    severity: status.ceilingReached ? "warn" : "ok",
    message: status.ceilingReached
      ? spendCeilingReason(status)
      : // effectiveUsd = spentUsd (posted receipts) + reservedUsd (calls
        // currently in flight), matching the ceiling check. "Spent" alone
        // would understate the total while another call holds a reservation.
        `$${status.effectiveUsd.toFixed(2)}/$${status.ceilingUsd.toFixed(2)} spent or reserved today (resets at local midnight)`,
    ...(status.ceilingReached
      ? { hint: "automated finder runs + drains are halted; manual /queue sends still work" }
      : {}),
  };
}

/**
 * How much of the last 7 days' paid lookups the shared cache answered, in
 * every workspace. Informational; hidden until a lookup has run.
 */
function paidCacheCheck(): CheckResult | null {
  let stats: ReturnType<typeof paidCacheStats>;
  try {
    stats = paidCacheStats(7);
  } catch {
    return null; // a report, not a gate: an unreadable shared file is the shared-db check's to flag
  }
  const hits = stats.reduce((n, s) => n + s.hits, 0);
  const purchases = stats.reduce((n, s) => n + s.purchases, 0);
  if (hits + purchases === 0) return null;
  const saved = stats.reduce((n, s) => n + s.savedUsd, 0);
  const share = Math.round((100 * hits) / (hits + purchases));
  return {
    name: "paid lookup cache",
    group: "spend",
    severity: "ok",
    message: `${hits} of ${hits + purchases} lookups answered from cache (${share}%), $${saved.toFixed(2)} saved, last 7 days, all workspaces`,
    hint: "per call type: oneshot-gtm find cache-stats",
  };
}

/**
 * Check calendar access for the designated Gmail identity; return null when
 * calendarIdentityId is null. Check stored scope first and request reconnection
 * without a live call if it lacks calendar access. Otherwise probe getGmailProfile:
 * a scope can be revoked without invalidating the refresh token, so a live
 * ACCESS_TOKEN_SCOPE_INSUFFICIENT response can contradict stored scope.
 */
async function calendarIdentityCheck(
  cfg: ReturnType<typeof loadConfig>,
): Promise<CheckResult | null> {
  if (!cfg.calendarIdentityId) return null;
  const identity = resolveIdentities(cfg).find((i) => i.id === cfg.calendarIdentityId);
  if (!identity || identity.provider !== "gmail") {
    return {
      name: "calendar access",
      group: "senders",
      severity: "fail",
      message: `calendarIdentityId '${cfg.calendarIdentityId}' does not point at a connected Gmail identity`,
      hint: "Pick a calendar identity on /setup.",
    };
  }
  const tokenEntry = loadGmailTokens()[identity.id] ?? null;
  if (!hasCalendarScope(tokenEntry)) {
    return {
      name: "calendar access",
      group: "senders",
      severity: "fail",
      message: `${identity.id} has no recorded calendar.readonly scope`,
      hint: "Reconnect for calendar access on /setup (Sender → Reconnect for calendar).",
    };
  }
  const account = gmailAccountFor(identity);
  if (!account) {
    return {
      name: "calendar access",
      group: "senders",
      severity: "fail",
      message: `${identity.id}: no refresh token stored`,
      hint: GMAIL_AUTH_HINT,
    };
  }
  try {
    await getGmailProfile(account);
    return {
      name: "calendar access",
      group: "senders",
      severity: "ok",
      message: `${identity.id} · calendar '${cfg.calendarId || "primary"}'`,
    };
  } catch (err) {
    return {
      name: "calendar access",
      group: "senders",
      severity: "fail",
      message: `${identity.id}: ${(err as Error).message}`,
      hint: "Reconnect for calendar access on /setup (Sender → Reconnect for calendar).",
    };
  }
}

const LLM_PROBE_TIMEOUT_MS = 5_000;
/** Doctor runs on page loads; one probe a minute per proxy and key is enough. */
const LLM_PROBE_TTL_MS = 60_000;
let llmProbeCache: {
  key: string;
  at: number;
  out: Awaited<ReturnType<typeof listLlmModels>>;
} | null = null;

export function resetLlmProbeCacheForTests(): void {
  llmProbeCache = null;
}

/**
 * The proxy and the fallback. A proxy needs its address and key, then must
 * answer `/v1/models`. A proxy that does not answer is a warn when a fallback
 * with a key would take the calls, else a fail.
 */
async function llmRouteChecks(cfg: OneShotConfig): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const fb = cfg.llmFallback?.model?.trim() ? cfg.llmFallback : null;
  const fbUsable = !!fb && fb.provider !== cfg.llmProvider && !!llmApiKey(fb.provider);
  if (fb) {
    out.push({
      name: "llm fallback",
      group: "install",
      severity: fbUsable ? "ok" : "warn",
      message: fbUsable
        ? `${fb.provider} / ${fb.model}`
        : fb.provider === cfg.llmProvider
          ? `same provider as the main one (${fb.provider}); it is never used`
          : `${LLM_KEY_ENV[fb.provider]} not set; the fallback is never used`,
      ...(fbUsable ? {} : { hint: "oneshot-gtm config llm" }),
    });
  }
  const proxyUsed = cfg.llmProvider === "proxy" || (fbUsable && fb?.provider === "proxy");
  if (!proxyUsed) return out;
  const base = llmProxyOrigin(cfg.llmBaseUrl ?? "");
  const key = llmApiKey("proxy") ?? "";
  const primary = cfg.llmProvider === "proxy";
  const down: CheckSeverity = primary && !fbUsable ? "fail" : "warn";
  if (!base || !key) {
    out.push({
      name: "llm proxy",
      group: "install",
      severity: primary ? "fail" : "warn",
      message: !base ? "no proxy address (llmBaseUrl) set" : "LLM_PROXY_API_KEY not set",
      hint: "oneshot-gtm config llm",
    });
    return out;
  }
  const cacheKey = JSON.stringify([base, key]);
  const cached =
    llmProbeCache?.key === cacheKey && Date.now() - llmProbeCache.at < LLM_PROBE_TTL_MS
      ? llmProbeCache.out
      : null;
  const probe = cached ?? (await listLlmModels(base, key, LLM_PROBE_TIMEOUT_MS));
  if (!cached) llmProbeCache = { key: cacheKey, at: Date.now(), out: probe };
  if (probe.ok) {
    out.push({
      name: "llm proxy",
      group: "install",
      severity: "ok",
      message: `${base} · ${probe.models.length} model${probe.models.length === 1 ? "" : "s"}`,
    });
    return out;
  }
  out.push({
    name: "llm proxy",
    group: "install",
    severity: down,
    message:
      down === "warn" && primary
        ? `${probe.message}; calls go to the fallback (${fb!.provider})`
        : probe.message,
    hint:
      probe.failure === "auth"
        ? "check LLM_PROXY_API_KEY matches a key the proxy accepts (oneshot-gtm config llm)"
        : "start the proxy, or fix its address with oneshot-gtm config llm",
  });
  return out;
}

export async function runDoctor(opts: { refreshBalance?: boolean } = {}): Promise<CheckResult[]> {
  const cfg = loadConfig();
  const results: CheckResult[] = [];

  results.push(...workspaceChecks(cfg));

  results.push({
    name: "config dir",
    group: "install",
    severity: existsSync(configDir()) ? "ok" : "warn",
    message: existsSync(configDir()) ? configDir() : `missing: ${configDir()}`,
    ...(existsSync(configDir()) ? {} : { hint: "run: oneshot-gtm init" }),
  });

  results.push({
    name: "founder profile",
    group: "install",
    severity: cfg.founderName && cfg.productOneLiner ? "ok" : "warn",
    message:
      cfg.founderName && cfg.productOneLiner
        ? `${cfg.founderName} — ${cfg.productOneLiner}`
        : "founder name + product one-liner not set",
    ...(cfg.founderName && cfg.productOneLiner ? {} : { hint: "run: oneshot-gtm config founder" }),
  });

  const llmEnv = LLM_KEY_ENV[cfg.llmProvider];
  const llmSrc = secretSource(llmEnv);
  results.push({
    name: `llm key (${cfg.llmProvider})`,
    group: "install",
    severity: llmApiKey(cfg.llmProvider) ? "ok" : "fail",
    message: llmApiKey(cfg.llmProvider) ? `set (${llmSrc ?? "?"})` : `${llmEnv} not set`,
    ...(llmApiKey(cfg.llmProvider) ? {} : { hint: `oneshot-gtm config keys` }),
  });
  results.push(...(await llmRouteChecks(cfg)));

  const gh = githubTokenCheck();
  if (gh) results.push(gh);

  const repo = await sourceRepoCheck(cfg);
  if (repo) results.push(repo);

  const xc = xCredsCheck();
  if (xc) results.push(xc);

  results.push(linkedinSessionCheck(cfg));

  const cdpSrc = secretSource("CDP_API_KEY_ID");
  const pkSrc = secretSource("AGENT_PRIVATE_KEY");
  const walletSrc = process.env.AGENT_PRIVATE_KEY ? pkSrc : cdpSrc;
  results.push({
    name: "wallet env",
    group: "install",
    severity: oneshotEnvReady() ? "ok" : "fail",
    message: oneshotEnvReady()
      ? `${process.env.AGENT_PRIVATE_KEY ? "AGENT_PRIVATE_KEY" : "CDP wallet"} set (${walletSrc ?? "?"})`
      : "no wallet credentials",
    ...(oneshotEnvReady() ? {} : { hint: "oneshot-gtm config keys" }),
  });

  try {
    const ledger = getLedger();
    const sample = ledger.listReceipts({ limit: 1 });
    results.push({
      name: "ledger",
      group: "install",
      severity: "ok",
      message: `ok, ${sample.length === 0 ? "empty" : "has receipts"} (${join(configDir(), "ledger.sqlite")})`,
    });
    // Receipts written before payloads were slimmed at write time can hold
    // whole scraped pages. Only worth a line once it's real disk. Cached by
    // ledger path + receipt count for 10m so polling /api/doctor doesn't
    // synchronously JSON.parse every large receipt every 60s.
    const trimKey = `${ledger.filePath}:${ledger.countReceipts()}`;
    const trimNow = Date.now();
    let reclaimable: number;
    if (
      receiptTrimCache &&
      receiptTrimCache.key === trimKey &&
      trimNow - receiptTrimCache.at < RECEIPT_TRIM_CACHE_TTL_MS
    ) {
      reclaimable = receiptTrimCache.reclaimable;
    } else {
      const trim = ledger.compactReceiptPayloads({ apply: false });
      reclaimable = trim.bytesBefore - trim.bytesAfter;
      receiptTrimCache = { key: trimKey, at: trimNow, reclaimable };
    }
    if (reclaimable > RECEIPT_PAYLOAD_WARN_BYTES) {
      results.push({
        name: "receipt payloads",
        group: "install",
        severity: "warn",
        message: `${(reclaimable / 1048576).toFixed(0)} MB of old receipt payloads can be trimmed`,
        hint: "oneshot-gtm compact-receipts",
      });
    }
  } catch (err) {
    results.push({
      name: "ledger",
      group: "install",
      severity: "fail",
      message: `error opening ledger: ${(err as Error).message}`,
    });
  }

  // Opening a state DB chmods it and its -wal/-shm to 0600 (sqlite-open.ts).
  // Any database file still readable by others, in any workspace or the
  // shared directory, is one that heal couldn't change (or a workspace that
  // hasn't been opened since). Windows reports synthetic mode bits, so the
  // check means nothing there.
  if (process.platform !== "win32") {
    const exposed: string[] = [];
    for (const path of stateDatabasePaths()) {
      for (const file of [path, `${path}-wal`, `${path}-shm`]) {
        let mode: number;
        try {
          mode = statSync(file).mode;
        } catch {
          continue;
        }
        if (isGroupOrWorldAccessible(mode)) exposed.push(file);
      }
    }
    if (exposed.length > 0) {
      results.push({
        name: "database permissions",
        group: "install",
        severity: "warn",
        message: `${exposed.length} database file(s) readable by other users: ${exposed.join(", ")}`,
        hint: `chmod 600 ${exposed.join(" ")}`,
      });
    }
  }

  // One line per sender identity in the rotation pool. Legacy installs
  // (emailIdentities unset) get their single synthesized identity, so this
  // doubles as the old single-provider gmail check.
  try {
    const identities = resolveIdentities(cfg);
    // Per cap-group capacity (the shared per-domain budget). Used for the usage
    // string so doctor reports the real gate, not a per-mailbox illusion.
    const caps = identityCapacities();
    const groupSize = new Map<string, number>();
    for (const i of identities) {
      const k = capGroupKey(i);
      groupSize.set(k, (groupSize.get(k) ?? 0) + 1);
    }

    // Run external sender checks in parallel with a 5s cap on domain/Smartlead
    // lists so /api/doctor never stalls for 60-80s on slow upstream endpoints.
    type GmailProfileOutcome =
      | { readonly ok: true; readonly emailAddress: string }
      | { readonly ok: false; readonly error: string };
    const missingGmail = missingGmailSecrets().filter((k) => k !== "GMAIL_REFRESH_TOKEN");
    const gmailTasks = identities
      .filter((i) => i.provider === "gmail")
      .map((identity): Promise<readonly [string, GmailProfileOutcome]> | null => {
        const account = missingGmail.length === 0 ? gmailAccountFor(identity) : null;
        if (!account) return null;
        return getGmailProfile(account)
          .then((profile): readonly [string, GmailProfileOutcome] => [
            identity.id,
            { ok: true, emailAddress: profile.emailAddress },
          ])
          .catch((err: unknown): readonly [string, GmailProfileOutcome] => [
            identity.id,
            { ok: false, error: (err as Error).message },
          ]);
      })
      .filter((t): t is Promise<readonly [string, GmailProfileOutcome]> => t !== null);

    const domainTask =
      oneshotEnvReady() && identities.some((i) => i.provider === "oneshot")
        ? withDoctorTimeout(listSendingDomains(), DOCTOR_EXTERNAL_TIMEOUT_MS).catch(() => null)
        : Promise.resolve(null);

    const smartleadTask =
      smartleadApiKey() && identities.some((i) => i.provider === "smartlead")
        ? withDoctorTimeout(listSmartleadAccounts(), DOCTOR_EXTERNAL_TIMEOUT_MS)
            .then((accounts) => ({ ok: true as const, accounts }))
            .catch((err: unknown) => ({ ok: false as const, error: (err as Error).message }))
        : Promise.resolve(null);

    const [domainList, smartleadRes, gmailEntries] = await Promise.all([
      domainTask,
      smartleadTask,
      Promise.all(gmailTasks),
    ]);
    const gmailProfileById = new Map(gmailEntries);

    let domainPool: Map<string, { warmupScore: number | null; status: string }> | null = null;
    if (domainList && domainList.length > 0) {
      domainPool = new Map(
        domainList.map((d) => [
          d.domain.toLowerCase(),
          { warmupScore: d.warmup_score, status: d.pool_status },
        ]),
      );
    }

    let smartleadByAddress: Map<string, SmartleadAccount> | null = null;
    if (smartleadRes) {
      if (smartleadRes.ok) {
        smartleadByAddress = new Map(smartleadRes.accounts.map((a) => [a.fromEmail, a]));
      } else {
        results.push({
          name: "smartlead",
          group: "senders",
          severity: "warn",
          message: `could not verify Smartlead accounts: ${smartleadRes.error}`,
        });
      }
    }
    // Which Smartlead mailboxes the inbox sync reaches directly (local state,
    // no network call): the hint for an API-path sender says whether it can
    // flip to keyed SMTP right away or needs its IMAP/SMTP connected first.
    const mailboxConnected = new Set<string>();
    const mailboxCredentialsMissing = new Set<string>();
    const identityById = new Map(identities.map((i) => [i.id, i]));
    try {
      for (const h of mailboxHealth()) {
        if (h.status === "connected" || h.status === "syncing") mailboxConnected.add(h.identityId);
        const address = identityById.get(h.identityId)?.address ?? h.address;
        if (
          h.status === "credentials_missing" &&
          !hasMailboxConnectionOverride(h.identityId, address || undefined)
        ) {
          mailboxCredentialsMissing.add(h.identityId);
        }
      }
    } catch {
      // no ledger yet: every hint falls back to "connect first"
    }

    for (const identity of identities) {
      const c = caps.get(identity.id);
      const capStr = c && Number.isFinite(c.capToday) ? String(c.capToday) : "∞";
      const shared = (groupSize.get(capGroupKey(identity)) ?? 1) > 1;
      // When mailboxes share a domain, show the shared domain total alongside
      // this mailbox's own count so the cap reads honestly.
      const usage = shared
        ? `today ${c?.identitySentToday ?? 0} · domain ${c?.domainSentToday ?? 0}/${capStr} shared`
        : `today ${c?.identitySentToday ?? 0}/${capStr}`;
      const name = `sender ${identity.id}`;
      if (identity.provider === "gmail") {
        const account = gmailAccountFor(identity);
        if (missingGmail.length > 0 || !account) {
          results.push({
            name,
            group: "senders",
            severity: "fail",
            message:
              missingGmail.length > 0
                ? `missing: ${missingGmail.join(", ")}`
                : "no refresh token stored",
            hint: GMAIL_AUTH_HINT,
          });
          continue;
        }
        const profile = gmailProfileById.get(identity.id);
        if (profile?.ok) {
          results.push({
            name,
            group: "senders",
            severity: "ok",
            message: `sending as ${profile.emailAddress} · ${usage}`,
          });
        } else {
          results.push({
            name,
            group: "senders",
            severity: "fail",
            message: `auth check failed: ${profile?.error ?? "unknown error"}`,
            hint: GMAIL_AUTH_HINT,
          });
        }
      } else if (identity.provider === "smartlead") {
        const address = identity.address?.trim().toLowerCase() ?? "";
        const account = address ? smartleadByAddress?.get(address) : undefined;
        if (!smartleadApiKey()) {
          results.push({
            name,
            group: "senders",
            severity: "fail",
            message: "SMARTLEAD_API_KEY not set — sends from this identity will fail",
            hint: "Store it with: bun run cli -- smartlead connect",
          });
        } else if (smartleadByAddress && !account) {
          results.push({
            name,
            group: "senders",
            severity: "fail",
            message: `${address || identity.id} is no longer connected in Smartlead`,
            hint: "Reconnect the mailbox in Smartlead, or remove the identity from the pool.",
          });
        } else if (identity.sendVia === "smtp" && mailboxCredentialsMissing.has(identity.id)) {
          results.push({
            name,
            group: "senders",
            severity: "fail",
            message: `${address || identity.id} missing direct SMTP/IMAP credentials — excluded from rotation`,
            hint: "Connect IMAP/SMTP in Replies → Connections & reply preferences.",
          });
        } else if (account && !account.isSmtpSuccess) {
          results.push({
            name,
            group: "senders",
            severity: "fail",
            message: `${address} SMTP connection broken in Smartlead — reconnect it there · ${usage}`,
          });
        } else if (account && account.warmupStatus && account.warmupStatus !== "ACTIVE") {
          const api = smartleadApiPathNote(identity, mailboxConnected);
          results.push({
            name,
            group: "senders",
            severity: "warn",
            message: `sending as ${address} · warmup ${account.warmupStatus.toLowerCase()} in Smartlead${api?.message ?? ""} · ${usage}`,
            ...(api ? { hint: api.hint } : {}),
          });
        } else if (account) {
          const rep = account.warmupReputation ? ` (${account.warmupReputation})` : "";
          const warm = account.warmupStatus ? ` · warmup active${rep}` : "";
          const api = smartleadApiPathNote(identity, mailboxConnected);
          results.push({
            name,
            group: "senders",
            severity: api ? "warn" : "ok",
            message: `sending as ${address}${warm}${api?.message ?? ""} · ${usage}`,
            ...(api ? { hint: api.hint } : {}),
          });
        } else {
          results.push({
            name,
            group: "senders",
            severity: "warn",
            message: `sending as ${address || identity.id} · unverified (Smartlead API unreachable) · ${usage}`,
          });
        }
      } else {
        const domain = identity.sendingDomain ?? cfg.sendingDomain;
        const localpart = identity.mailbox ? `${identity.mailbox}@` : "";
        const entry = domain && domainPool ? domainPool.get(domain.toLowerCase()) : undefined;
        if (!domain) {
          results.push({
            name,
            group: "senders",
            severity: "warn",
            message: `no sendingDomain — SDK default domain · ${usage}`,
          });
        } else if (domainPool && !entry) {
          // Known pool, domain absent: not an error (auto-provisions on first
          // send) but it'll go out cold with no server warmup: lean on the cap.
          results.push({
            name,
            group: "senders",
            severity: "warn",
            message: `${localpart}${domain} not yet provisioned — auto-provisions on first send and bypasses server warm-up; client cap is the only throttle · ${usage}`,
            hint: "Confirm you control this domain, or pick a warmed one (oneshot-gtm identities list).",
          });
        } else if (entry && (entry.status === "paused" || entry.status === "removed")) {
          results.push({
            name,
            group: "senders",
            severity: "warn",
            message: `${localpart}${domain} is ${entry.status} in the pool · ${usage}`,
            hint: `Resume it on /setup (Sender → Provisioned domains) or run: oneshot-gtm domains resume ${domain}`,
          });
        } else {
          const warmth =
            entry?.status === "warming"
              ? ` · warming${entry.warmupScore != null ? ` (score ${entry.warmupScore})` : ""} — pinned sends skip server warm-up, client cap throttles`
              : "";
          results.push({
            name,
            group: "senders",
            severity: "ok",
            message: `sending from ${localpart}${domain} · ${usage}${warmth}`,
          });
        }
      }
    }
    const missingSmtpMailboxes = identities.filter(
      (i) =>
        i.provider === "smartlead" && i.sendVia === "smtp" && mailboxCredentialsMissing.has(i.id),
    );
    if (missingSmtpMailboxes.length > 0) {
      const addrs = missingSmtpMailboxes.map((i) => i.address || i.id).join(", ");
      results.push({
        name: "mailbox credentials",
        group: "senders",
        severity: "fail",
        message: `${missingSmtpMailboxes.length} SMTP mailbox${missingSmtpMailboxes.length === 1 ? "" : "es"} missing direct credentials (${addrs})`,
        hint: "Connect IMAP/SMTP in Replies → Connections & reply preferences.",
      });
    }
  } catch (err) {
    results.push({
      name: "sender identities",
      group: "senders",
      severity: "warn",
      message: `could not evaluate: ${(err as Error).message}`,
    });
  }

  // Pushed separately, NOT from inside deliverabilityChecks: that function
  // returns early when nothing has ever bounced, which would have silently
  // dropped the placement line on exactly the fresh installs that most need
  // the "never tested" prompt.
  results.push(...deliverabilityChecks());
  results.push(placementCheck());
  results.push(deliveryCheck());
  try {
    results.push(...finderApprovalChecks());
  } catch (err) {
    results.push({
      name: "finder approval rates",
      group: "finders",
      severity: "warn",
      message: `could not evaluate: ${(err as Error).message}`,
    });
  }

  if (oneshotEnvReady()) {
    try {
      const bal = await cachedBalance(opts.refreshBalance === true);
      const amount = Number.parseFloat(bal.balance.trim());
      // An empty wallet is a FAIL, not a warning: every paid call (research,
      // enrichment, sends) is refused at the payment rail, and the finders
      // quietly enqueue nothing researchable. The founder needs the red pill.
      const severity: CheckSeverity = !Number.isFinite(amount)
        ? "warn"
        : amount <= 0
          ? "fail"
          : amount < LOW_BALANCE_USD
            ? "warn"
            : "ok";
      results.push({
        name: "wallet balance",
        group: "spend",
        severity,
        message: Number.isFinite(amount)
          ? `$${amount.toFixed(2)} USDC · checked ${ageLabel(bal.checkedAt)}`
          : `${bal.balance} · checked ${ageLabel(bal.checkedAt)}`,
        ...(Number.isFinite(amount) ? { balanceUsd: amount } : {}),
        balanceCheckedAt: bal.checkedAt,
        ...(severity === "ok"
          ? {}
          : {
              hint:
                amount <= 0
                  ? "paid calls are being refused — top up USDC on Base, then refresh the wallet pill"
                  : "paid calls require USDC on Base; a day of finders spends $2-3",
            }),
      });
    } catch (err) {
      results.push({
        name: "wallet balance",
        group: "spend",
        severity: "warn",
        message: `could not fetch: ${(err as Error).message}`,
      });
    }
  }

  const spendCeiling = dailySpendCeilingCheck();
  if (spendCeiling) results.push(spendCeiling);

  const paidCache = paidCacheCheck();
  if (paidCache) results.push(paidCache);

  const calendarCheck = await calendarIdentityCheck(cfg);
  if (calendarCheck) results.push(calendarCheck);

  return results;
}
