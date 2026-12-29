import { currentMember } from "../members.ts";
import { saveServerConfig } from "./_config-save.ts";
import {
  countryDisplayName,
  isCallScriptStyle,
  isCallTechnique,
  LINKEDIN_TEMPLATE_FIELDS,
  normalizeWebsite,
  parseCountryEntry,
  renderLinkedInTemplate,
  templateProblems,
  type CallTechnique,
  type LinkedInTemplateStep,
} from "@oneshot-gtm/shared-types";
import { aiFingerprint, invalidateOnboardingAI } from "./onboarding.ts";
import {
  countriesOf,
  defaultSendViaForSmartlead,
  deleteGmailToken,
  hasCalendarScope,
  identityCapacities,
  isValidTimeZone,
  listSendingDomains,
  LLM_PROVIDERS,
  loadConfig,
  loadGmailTokens,
  MAX_OFFER_WRITER_ROUNDS,
  followUpOfferPlaysOf,
  approvedTermsOf,
  namedOffersOf,
  parseAudiences,
  offerChecksOf,
  offerExclusionsOf,
  offerRulesOf,
  OFFER_CHECKS,
  parseSendVia,
  registerOneShotIdentity,
  registerSmartleadIdentity,
  resolveIdentities,
  saveSecrets,
  secretSource,
  secretsPath,
  validateSendVia,
  withDeadline,
  withSendVia,
  type DomainPoolEntry,
  type EmailIdentity,
  type OneShotConfig,
  isSlackWebhookUrl,
  getLedger,
  callsOf,
  MAX_CALL_STEP_DAYS,
  llmProxyOrigin,
  llmProxyOriginProblem,
  llmReasoningEffortOf,
  LLM_REASONING_EFFORTS,
} from "@oneshot-gtm/core";
import {
  NAMED_OFFER_ID,
  NAMED_OFFER_LIMITS,
  saysPrice,
  type DomainPoolView,
  type LinkedInReadsView,
  type LlmProvider,
  type SenderIdentityView,
  type SetupRequest,
  type WalletMode,
} from "@oneshot-gtm/shared-types";
import {
  connectLinkedInWithCookie,
  finishLinkedInLogin,
  newLinkedInLoginLink,
  startLinkedInLogin,
  type LinkedInLoginStart,
  type LinkedInSessionResult,
  cancelLinkedInLogin,
  linkedinLoginState,
  countLiveReadsWaiting,
  listLiveReadRows,
  linkedInAccountReadsToday,
  linkedInReadsPerDay,
  linkedInReadsToday,
  liveReadOffByPlay,
  liveReadVia,
} from "@oneshot-gtm/find";
import { jsonResponse } from "../server.ts";

/** Keep clientId local: strip it from responses so browser updates cannot clobber it. */
export function publicCfg(cfg: OneShotConfig): Omit<OneShotConfig, "clientId"> {
  const { clientId: _omit, countries: rawCountries, ...rest } = cfg;
  void _omit;
  if (rawCountries === undefined) return rest;
  const normalized = countriesOf(cfg);
  const countries = {
    ...(normalized.first.length > 0 ? { first: normalized.first } : {}),
    ...(normalized.skip.length > 0 ? { skip: normalized.skip } : {}),
  };
  return Object.keys(countries).length > 0 ? { ...rest, countries } : rest;
}

function identityViews(cfg: OneShotConfig): SenderIdentityView[] {
  const legacy = cfg.emailIdentities == null;
  // Per cap-group: capToday + domainSentToday reflect the shared per-domain
  // budget (all mailboxes on one OneShot domain pool one reputation/limit).
  const caps = identityCapacities();
  const tokens = loadGmailTokens();
  return resolveIdentities(cfg).map((i) => {
    const cap = caps.get(i.id);
    return {
      id: i.id,
      provider: i.provider,
      label: i.label ?? null,
      address: i.address ?? null,
      sendingDomain: i.sendingDomain ?? null,
      mailbox: i.mailbox ?? null,
      maxPerDay: i.maxPerDay,
      warmup: i.warmup,
      sendVia: i.provider === "smartlead" ? (i.sendVia ?? "provider") : null,
      sentToday: cap?.identitySentToday ?? 0,
      domainSentToday: cap?.domainSentToday ?? 0,
      capToday: cap && Number.isFinite(cap.capToday) ? cap.capToday : null,
      legacy,
      hasCalendarScope: i.provider === "gmail" ? hasCalendarScope(tokens[i.id] ?? null) : null,
    };
  });
}

/** SDK domain-pool entries → the trimmed shape the browser consumes. */
function domainViews(entries: DomainPoolEntry[]): DomainPoolView[] {
  return entries.map((d) => ({
    domain: d.domain,
    defaultFrom: d.default_from,
    mailboxMode: d.mailbox_mode,
    warmupState: d.warmup_state,
    addresses: d.addresses,
    poolStatus: d.pool_status,
    warmupScore: d.warmup_score,
    dailySendLimit: d.daily_send_limit,
    dailySentCount: d.daily_sent_count,
  }));
}

/**
 * Bound the setup status wait: listDomains can take 60-80s. The sender picker
 * fetches the full list separately through /api/setup/domains.
 */
const SETUP_STATUS_DOMAINS_DEADLINE_MS = 2_500;
/** The dedicated domain-list route can wait longer; it's off the page's critical path. */
const SETUP_DOMAINS_DEADLINE_MS = 45_000;

/** A pool this old is served immediately but refreshed in the background. */
const DOMAIN_CACHE_FRESH_MS = 60_000;

/**
 * The last pool the platform returned, shared by both routes. `[]` is never
 * cached. It means "unknown", and a later real answer must replace it. One
 * underlying `listSendingDomains()` is shared between concurrent callers, and
 * it keeps running after a caller's deadline fires, so a status call that
 * gave up at 2.5s still fills the cache for the next load.
 */
let domainCache: { views: DomainPoolView[]; at: number } | null = null;
let domainInflight: Promise<DomainPoolView[]> | null = null;
let domainGeneration = 0;
/** When the platform last answered empty (or failed): "unknown", not cached, but not re-asked on every page load either. */
let lastEmptyAt = 0;

/** Test seam: forget the cached pool between cases. */
export function resetDomainCacheForTests(): void {
  invalidateDomainViews();
}

function refreshDomainViews(): Promise<DomainPoolView[]> {
  if (domainInflight) return domainInflight;
  const generation = domainGeneration;
  const p: Promise<DomainPoolView[]> = listSendingDomains()
    .then((entries) => {
      if (generation !== domainGeneration) return domainCache?.views ?? refreshDomainViews();
      const views = domainViews(entries);
      if (views.length > 0) domainCache = { views, at: Date.now() };
      else lastEmptyAt = Date.now();
      return views;
    })
    .catch((err: unknown) => {
      if (generation !== domainGeneration) return domainCache?.views ?? refreshDomainViews();
      lastEmptyAt = Date.now();
      throw err;
    })
    .finally(() => {
      if (domainInflight === p) domainInflight = null;
    });
  domainInflight = p;
  return p;
}

/**
 * Best-effort provisioned-domain pool for the setup UI. Swallows every failure
 * (transient, auth, OR the deadline) to the last good pool, or `[]` when there
 * is none, so the setup page always renders. A missing domain list degrades
 * the picker, it shouldn't 500 or stall the status call.
 */
async function provisionedDomainViews(deadlineMs: number): Promise<DomainPoolView[]> {
  try {
    return await withDeadline(refreshDomainViews(), deadlineMs, "provisioned domain list");
  } catch {
    return domainCache?.views ?? [];
  }
}

/**
 * Serve cached pools immediately and refresh stale ones in the background.
 * Only the first cold-cache caller waits; later callers get [] while the fetch
 * is in flight or for one minute after an empty response.
 */
async function cachedDomainViews(): Promise<DomainPoolView[]> {
  if (domainCache) {
    if (Date.now() - domainCache.at > DOMAIN_CACHE_FRESH_MS) {
      refreshDomainViews().catch(() => {
        // background refresh; the stale pool stays until a real answer lands
      });
    }
    return domainCache.views;
  }
  if (domainInflight) return [];
  if (Date.now() - lastEmptyAt < DOMAIN_CACHE_FRESH_MS) return [];
  return provisionedDomainViews(SETUP_STATUS_DOMAINS_DEADLINE_MS);
}

/** GET /api/setup/domains. The provisioned pool alone, for the sender picker. */
export async function getSetupDomains(req: Request): Promise<Response> {
  const fresh =
    new URL(req.url).searchParams.get("refresh") !== "1" &&
    domainCache &&
    Date.now() - domainCache.at <= DOMAIN_CACHE_FRESH_MS;
  return jsonResponse(
    {
      provisionedDomains: fresh
        ? domainCache!.views
        : await provisionedDomainViews(SETUP_DOMAINS_DEADLINE_MS),
    },
    200,
    req,
  );
}

/**
 * The live-read counter for /setup: what reads go through, today's reads
 * against the cap (counted over the day the cap counts: UTC for the account,
 * local for the browser session), and how many unsent rows still wait for
 * a first read. A count the shared cache cannot answer is reported as the
 * cap: the read path fails closed on it, so no read runs until it answers.
 */
export function linkedInReadsView(cfg: OneShotConfig): LinkedInReadsView {
  const via = liveReadVia();
  const perDay = linkedInReadsPerDay(cfg);
  const counted = via === "account" ? linkedInAccountReadsToday() : linkedInReadsToday();
  let waiting = 0;
  try {
    const ledger = getLedger();
    const rows = listLiveReadRows(ledger);
    waiting = countLiveReadsWaiting(rows, liveReadOffByPlay(ledger));
  } catch {
    // an unreadable queue waits on nothing the counter can show
  }
  return { via, today: Number.isFinite(counted) ? counted : perDay, perDay, waiting };
}

export async function getSetupStatus(req: Request): Promise<Response> {
  const cfg = loadConfig();
  return jsonResponse(
    {
      cfg: publicCfg(cfg),
      // The dialler's settings with every default filled (no secrets: the
      // provider keys live in .env).
      calls: callsOf(cfg),
      identities: identityViews(cfg),
      linkedinReads: linkedInReadsView(cfg),
      provisionedDomains: await cachedDomainViews(),
      secretsPath: secretsPath(),
      sources: {
        OPENROUTER_API_KEY: secretSource("OPENROUTER_API_KEY"),
        OPENAI_API_KEY: secretSource("OPENAI_API_KEY"),
        ANTHROPIC_API_KEY: secretSource("ANTHROPIC_API_KEY"),
        LLM_PROXY_API_KEY: secretSource("LLM_PROXY_API_KEY"),
        CDP_API_KEY_ID: secretSource("CDP_API_KEY_ID"),
        CDP_API_KEY_SECRET: secretSource("CDP_API_KEY_SECRET"),
        CDP_WALLET_SECRET: secretSource("CDP_WALLET_SECRET"),
        AGENT_PRIVATE_KEY: secretSource("AGENT_PRIVATE_KEY"),
        GMAIL_CLIENT_ID: secretSource("GMAIL_CLIENT_ID"),
        GMAIL_CLIENT_SECRET: secretSource("GMAIL_CLIENT_SECRET"),
        GMAIL_REFRESH_TOKEN: secretSource("GMAIL_REFRESH_TOKEN"),
        SMARTLEAD_API_KEY: secretSource("SMARTLEAD_API_KEY"),
        X_API_KEY: secretSource("X_API_KEY"),
        X_API_SECRET: secretSource("X_API_SECRET"),
        X_ACCESS_TOKEN: secretSource("X_ACCESS_TOKEN"),
        X_ACCESS_SECRET: secretSource("X_ACCESS_SECRET"),
        TWITTERAPI_IO_KEY: secretSource("TWITTERAPI_IO_KEY"),
        GITHUB_TOKEN: secretSource("GITHUB_TOKEN"),
        LUMA_SESSION_COOKIE: secretSource("LUMA_SESSION_COOKIE"),
        LINKEDIN_SESSION_COOKIE: secretSource("LINKEDIN_SESSION_COOKIE"),
      },
    },
    200,
    req,
  );
}

/**
 * The LinkedIn connect routes. Two ways in, one outcome shape:
 *  - POST /api/setup/linkedin-login/start: open a hosted browser on the
 *    LinkedIn login page in a fresh OneShot browser profile and return its
 *    single-use sign-in link (a credential: shown to the founder, never
 *    logged); the founder signs in and presses Done on that page;
 *  - POST /api/setup/linkedin-login/link: a fresh link for the login in
 *    progress, when the first one expired, was opened, or was lost;
 *  - GET /api/setup/linkedin-login/state: polled until `completedAt` says
 *    Done was pressed;
 *  - POST /api/setup/linkedin-login/finish: verify the profile once Done
 *    was pressed;
 *  - POST /api/setup/linkedin-session: import the stored `li_at`
 *    cookie into a fresh profile and verify it (no browser login needed).
 * The cookie never appears in a response or a log; only the outcome does.
 */
function sessionResponse(result: LinkedInSessionResult, req: Request): Response {
  return jsonResponse(
    {
      ok: true,
      loggedIn: result.loggedIn,
      name: result.name,
      profileId: result.profileId,
      costUsd: result.costUsd,
      reason: result.reason ?? null,
      checkedAt: new Date().toISOString(),
    },
    200,
    req,
  );
}

function platformFailure(err: unknown, req: Request): Response {
  const message = ((err as Error).message ?? "connect failed").slice(0, 300);
  return jsonResponse({ error: message }, 502, req);
}

export async function linkedinSessionRoute(req: Request): Promise<Response> {
  if (!secretSource("LINKEDIN_SESSION_COOKIE")) {
    return jsonResponse(
      { error: "paste the LinkedIn session cookie (li_at) first, or log in with LinkedIn instead" },
      400,
      req,
    );
  }
  try {
    const result = await connectLinkedInWithCookie({
      playName: "setup",
      memo: "connect linkedin session (cookie)",
    });
    return sessionResponse(result, req);
  } catch (err) {
    return platformFailure(err, req);
  }
}

function loginLinkResponse(started: LinkedInLoginStart, req: Request): Response {
  return jsonResponse(
    {
      ok: true,
      profileId: started.profileId,
      setupUrl: started.setupUrl,
      setupUrlExpiresAt: started.setupUrlExpiresAt,
      status: started.status,
      expiresAt: started.expiresAt,
    },
    200,
    req,
  );
}

export async function linkedinLoginStartRoute(req: Request): Promise<Response> {
  try {
    const started = await startLinkedInLogin({
      playName: "setup",
      memo: "connect linkedin session (login)",
    });
    return loginLinkResponse(started, req);
  } catch (err) {
    return platformFailure(err, req);
  }
}

export async function linkedinLoginLinkRoute(req: Request): Promise<Response> {
  try {
    const minted = await newLinkedInLoginLink({
      playName: "setup",
      memo: "new linkedin sign-in link",
    });
    return loginLinkResponse(minted, req);
  } catch (err) {
    return platformFailure(err, req);
  }
}

export async function linkedinLoginCancelRoute(req: Request): Promise<Response> {
  try {
    const out = await cancelLinkedInLogin({ playName: "setup", memo: "cancel linkedin login" });
    return jsonResponse({ ok: true, ...out }, 200, req);
  } catch (err) {
    return platformFailure(err, req);
  }
}

export async function linkedinLoginStateRoute(req: Request): Promise<Response> {
  try {
    const out = await linkedinLoginState({ playName: "setup", memo: "linkedin login state" });
    return jsonResponse({ ok: true, ...out }, 200, req);
  } catch (err) {
    return platformFailure(err, req);
  }
}

export async function linkedinLoginFinishRoute(req: Request): Promise<Response> {
  try {
    const result = await finishLinkedInLogin({
      playName: "setup",
      memo: "connect linkedin session (login)",
    });
    return sessionResponse(result, req);
  } catch (err) {
    return platformFailure(err, req);
  }
}

/**
 * Thrown for a body the caller can fix (bad cap, bad ceiling, unknown time
 * zone). The handler maps it to a 400 so the /setup form can show the message
 * inline; anything else still surfaces as the generic 500.
 */
export class SetupValidationError extends Error {
  override readonly name = "SetupValidationError";
}

/**
 * Accept null (uncapped) or a finite non-negative number (floored). Reject all
 * other values so malformed caps cannot silently permit unlimited sends.
 */
export function validateIdentityCap(value: unknown, where: string): number | null {
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  throw new SetupValidationError(
    `invalid maxPerDay ${JSON.stringify(value)} for ${where} — must be a whole number of sends per day (0 or more), or null for no cap`,
  );
}

export async function setup(req: Request): Promise<Response> {
  const body = (await req.json()) as SetupRequest;
  let sendViaNotices: SendViaNotice[] = [];
  try {
    await validateNewOneShotSenders(body);
    await validateSendViaUpdates(body);
    sendViaNotices = await resolveNewSmartleadSendVia(body);
    applySetup(body, currentMember(req)?.email ?? null);
  } catch (err) {
    if (err instanceof SetupValidationError) {
      return jsonResponse({ error: err.message }, 400, req);
    }
    throw err;
  }
  const warnings = linkedinTemplateWarnings(body.linkedin);
  return jsonResponse(
    {
      ok: true,
      ...(sendViaNotices.length > 0 ? { sendViaNotices } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    200,
    req,
  );
}

/** Resolve new sender addresses before any configuration is persisted. */
async function validateNewOneShotSenders(body: SetupRequest): Promise<void> {
  const adds = (body.addIdentities ?? []).filter((add) => add.provider === "oneshot");
  const current = loadConfig();
  const nextDomain = mergeString(body.sendingDomain, current.sendingDomain);
  const nextProvider = body.emailProvider ?? current.emailProvider;
  const legacy =
    !current.emailIdentities?.length &&
    nextProvider === "oneshot" &&
    nextDomain &&
    (nextDomain !== current.sendingDomain || nextProvider !== current.emailProvider)
      ? { sendingDomain: nextDomain, mailbox: undefined as string | undefined }
      : null;
  const candidates = legacy ? [...adds, legacy] : adds;
  if (candidates.length === 0) return;
  const domains = await listSendingDomains();
  for (const add of candidates) {
    const domain = domains.find((d) => d.domain === add.sendingDomain?.trim().toLowerCase());
    const mailbox = add.mailbox?.trim().toLowerCase() || domain?.default_from?.split("@")[0];
    if (
      !domain ||
      !mailbox ||
      !domain.addresses?.some(
        (a) => a.address === `${mailbox}@${domain.domain}` && a.status === "active",
      )
    ) {
      throw new SetupValidationError(
        "Set up the OneShot domain and address first, then wait until the address is active before adding the sender.",
      );
    }
    add.sendingDomain = domain.domain;
    add.mailbox = mailbox;
  }
  if (legacy) body.sendingDomain = legacy.sendingDomain;
}

interface SendViaNotice {
  address: string;
  sendVia: "provider" | "smtp";
  reason: string | null;
}

/**
 * Decide the send path of each NEW Smartlead mailbox before the synchronous
 * apply (it needs a network lookup): direct SMTP when the mailbox's SMTP +
 * IMAP credentials resolve, else the Smartlead API with the reason. An
 * explicit `sendVia: "smtp"` without credentials is a 400; an explicit
 * "provider" is respected. The decision is written back onto the add.
 */
async function resolveNewSmartleadSendVia(body: SetupRequest): Promise<SendViaNotice[]> {
  const notices: SendViaNotice[] = [];
  const existing = new Set(resolveIdentities(loadConfig()).map((i) => i.id));
  for (const add of body.addIdentities ?? []) {
    if (add.provider !== "smartlead" || !add.address?.trim()) continue;
    const address = add.address.trim().toLowerCase();
    if (existing.has(`smartlead:${address}`)) continue; // re-add: a no-op
    if (add.sendVia !== undefined) {
      try {
        parseSendVia(add.sendVia);
      } catch (err) {
        throw new SetupValidationError(`${address}: ${(err as Error).message}`);
      }
    }
    if (add.sendVia === "provider") {
      notices.push({ address, sendVia: "provider", reason: "chosen" });
      continue;
    }
    const decided = await defaultSendViaForSmartlead(address);
    if (add.sendVia === "smtp" && decided.sendVia !== "smtp") {
      throw new SetupValidationError(`${address}: ${decided.reason ?? "no SMTP credentials"}`);
    }
    // An outage is not "no credentials": never park the mailbox on the
    // unprotected API path because Smartlead was briefly unreachable.
    if (decided.lookupFailed) {
      throw new SetupValidationError(
        `${address}: could not check its SMTP credentials (${decided.reason}). Retry in a moment.`,
      );
    }
    add.sendVia = decided.sendVia;
    notices.push({ address, sendVia: decided.sendVia, reason: decided.reason });
  }
  return notices;
}

/**
 * `sendVia` edits need a network check (the mailbox's SMTP + IMAP credentials
 * must resolve), so they are validated here, before the synchronous apply.
 */
async function validateSendViaUpdates(body: SetupRequest): Promise<void> {
  for (const upd of body.identityUpdates ?? []) {
    if (upd.sendVia === undefined) continue;
    try {
      await validateSendVia(upd.id, parseSendVia(upd.sendVia));
    } catch (err) {
      throw new SetupValidationError(`${upd.id}: ${(err as Error).message}`);
    }
  }
}

/**
 * Validate before writing so a 400 leaves config, identity pool, and .env unchanged.
 */
function applySetup(body: SetupRequest, member: string | null): void {
  if (body.onboardingStep === 1) {
    if (!body.founderName?.trim() || !body.productOneLiner?.trim())
      throw new SetupValidationError("Enter your name and product description.");
    const domain = normalizeWebsite(body.productDomain ?? "");
    if (!domain) throw new SetupValidationError("Enter a website domain or HTTP(S) URL.");
    body.productDomain = domain;
  }
  if (body.onboardingStep === 2 && !body.icpOneLiner?.trim())
    throw new SetupValidationError("Describe your target customer.");
  if (
    body.onboardingStep === 3 &&
    (!(LLM_PROVIDERS as readonly string[]).includes(body.llmProvider ?? "") ||
      !body.llmModel?.trim())
  )
    throw new SetupValidationError("Select a provider and model.");
  const current = loadConfig();
  const llmProvider: LlmProvider = body.llmProvider ?? current.llmProvider;
  const walletMode: WalletMode = body.walletMode ?? current.walletMode;

  // OneShot adds were checked against active addresses before entering this
  // synchronous apply. Client-side caps remain independent of provisioning.
  const adds = body.addIdentities ?? [];
  for (const add of adds) {
    if ("maxPerDay" in add && add.maxPerDay !== undefined) {
      const where = add.provider === "smartlead" ? add.address : add.sendingDomain;
      validateIdentityCap(add.maxPerDay, `new ${add.provider} sender ${where}`);
    }
  }

  // Identity-pool edits (cap changes / removals). The first edit materializes
  // the pool from legacy config so the change has somewhere to persist.
  let emailIdentities = current.emailIdentities;
  const hasIdentityEdits =
    (body.identityUpdates?.length ?? 0) > 0 || (body.removeIdentityIds?.length ?? 0) > 0;
  const remove = new Set(body.removeIdentityIds ?? []);
  if (hasIdentityEdits) {
    let pool: EmailIdentity[] = current.emailIdentities ?? resolveIdentities(current);
    for (const upd of body.identityUpdates ?? []) {
      if (upd.maxPerDay !== undefined) {
        const cap = validateIdentityCap(upd.maxPerDay, upd.id);
        pool = pool.map((i) => (i.id === upd.id ? { ...i, maxPerDay: cap } : i));
      }
      if (upd.sendVia !== undefined) {
        const sendVia = parseSendVia(upd.sendVia);
        pool = pool.map((i) => (i.id === upd.id ? withSendVia(i, sendVia) : i));
      }
    }
    if (remove.size > 0) pool = pool.filter((i) => !remove.has(i.id));
    emailIdentities = pool;
  }

  // clientId is preserved from current: body.clientId is intentionally
  // ignored so a malicious or accidental web POST can't rotate the anonymous
  // install id. saveConfig writes the entire cfg, so omitting clientId here
  // would silently drop it from disk.
  // mergeSetupConfig is the last validator (ceiling, time zone): nothing
  // below this line runs if it throws.
  const merged = mergeSetupConfig(current, body, emailIdentities, llmProvider, walletMode);

  // A calendarIdentityId must point at a Gmail identity actually in the pool
  // (post-edits): refusing here is much cheaper than a scheduler tick
  // discovering it can't find the identity every 10 minutes forever.
  if (body.calendarIdentityId !== undefined && body.calendarIdentityId !== null) {
    const pool = merged.emailIdentities ?? resolveIdentities(merged);
    const identity = pool.find((i) => i.id === body.calendarIdentityId);
    if (!identity || identity.provider !== "gmail") {
      throw new SetupValidationError(
        `calendarIdentityId '${body.calendarIdentityId}' is not a connected Gmail identity`,
      );
    }
  }

  const previousAI = aiFingerprint();
  saveServerConfig(merged, member, "setup");

  for (const id of remove) {
    try {
      deleteGmailToken(id);
    } catch {
      // token-store cleanup is best-effort; the identity is gone either way.
    }
  }

  // Adds run AFTER the main saveConfig: registerOneShotIdentity reloads the
  // freshly-persisted config (so it sees the cap/removal edits above and any
  // legacy-pool materialization) before appending. Validated already.
  for (const add of adds) {
    if (add.provider === "smartlead") {
      if (!add.address?.trim()) continue;
      registerSmartleadIdentity({
        address: add.address,
        label: add.label,
        ...("maxPerDay" in add ? { maxPerDay: add.maxPerDay ?? null } : {}),
        providerMessagePerDay: add.providerMessagePerDay ?? null,
        ...(add.sendVia ? { sendVia: add.sendVia } : {}),
      });
      continue;
    }
    if (!add.sendingDomain?.trim()) continue;
    registerOneShotIdentity({
      sendingDomain: add.sendingDomain,
      mailbox: add.mailbox,
      label: add.label,
      ...("maxPerDay" in add ? { maxPerDay: add.maxPerDay ?? null } : {}),
    });
  }

  if (body.secrets && Object.keys(body.secrets).length > 0) {
    saveSecrets(body.secrets);
  }
  if (previousAI !== aiFingerprint()) invalidateOnboardingAI();
}

export function mergeSetupConfig(
  current: OneShotConfig,
  body: SetupRequest,
  emailIdentities: EmailIdentity[] | null,
  llmProvider: LlmProvider = body.llmProvider ?? current.llmProvider,
  walletMode: WalletMode = body.walletMode ?? current.walletMode,
): OneShotConfig {
  // Optional fields a save can remove: left out of the spread, put back below.
  const {
    sourceRepo: _sourceRepo,
    codeAnswerDisclosure: _disclosure,
    offerExclusions: _exclusions,
    offerRules: _rules,
    offers: _offers,
    audiences: _audiences,
    approvedTerms: _terms,
    offerChecks: _checks,
    offerAnchor: _anchor,
    messageOpening: _opening,
    followUpOfferPlays: _followUpOfferPlays,
    linkedin: _linkedin,
    calls: _calls,
    countries: _countries,
    llmBaseUrl: _llmBaseUrl,
    llmFallback: _llmFallback,
    llmReasoningEffort: _reasoningEffort,
    ...kept
  } = current;
  const llm = mergeLlm(body, current, llmProvider);
  const llmReasoningEffort = mergeLlmReasoningEffort(
    body.llmReasoningEffort,
    current.llmReasoningEffort,
  );
  const linkedin = mergeLinkedIn(body.linkedin, current.linkedin);
  const calls = mergeCalls(body.calls, current.calls);
  const countries = mergeCountries(body.countries, current.countries);
  const offerExclusions = mergeOfferExclusions(body.offerExclusions, current.offerExclusions);
  const offerRules = mergeOfferRules(body.offerRules, current.offerRules);
  const offers = mergeNamedOffers(body.offers, current.offers);
  // The body is untyped JSON, whatever the request type says.
  if (body.commitment != null && typeof body.commitment !== "string")
    throw new SetupValidationError("commitment must be text");
  const audiences = mergeAudiences(body, { audiences: current.audiences, offers });
  const approvedTerms = mergeApprovedTerms(body.approvedTerms, current.approvedTerms);
  const offerChecks = mergeOfferChecks(body.offerChecks, current.offerChecks);
  const offerAnchor = mergeOfferAnchor(body.offerAnchor, current.offerAnchor);
  const messageOpening = mergeMessageOpening(body.messageOpening, current.messageOpening);
  const followUpOfferPlays = mergeFollowUpOfferPlays(
    body.followUpOfferPlays,
    current.followUpOfferPlays,
  );
  const sourceRepo = mergeSourceRepo(body.sourceRepo, current.sourceRepo);
  const codeAnswerDisclosure = mergeDisclosure(
    body.codeAnswerDisclosure,
    current.codeAnswerDisclosure,
  );
  return {
    ...kept,
    ...(sourceRepo ? { sourceRepo } : {}),
    ...(codeAnswerDisclosure ? { codeAnswerDisclosure } : {}),
    ...(offerExclusions ? { offerExclusions } : {}),
    ...(offerRules ? { offerRules } : {}),
    ...(offers ? { offers } : {}),
    ...(audiences ? { audiences } : {}),
    ...(approvedTerms ? { approvedTerms } : {}),
    ...(offerChecks ? { offerChecks } : {}),
    ...(offerAnchor ? { offerAnchor } : {}),
    ...(messageOpening ? { messageOpening } : {}),
    ...(followUpOfferPlays ? { followUpOfferPlays } : {}),
    ...(linkedin ? { linkedin } : {}),
    ...(calls ? { calls } : {}),
    ...(countries ? { countries } : {}),
    walletMode,
    llmProvider,
    llmModel: body.llmModel ?? current.llmModel,
    ...(llm.llmBaseUrl ? { llmBaseUrl: llm.llmBaseUrl } : {}),
    ...(llm.llmFallback ? { llmFallback: llm.llmFallback } : {}),
    ...(llmReasoningEffort ? { llmReasoningEffort } : {}),
    telemetryEnabled: body.telemetryEnabled ?? current.telemetryEnabled,
    founderName: mergeString(body.founderName, current.founderName),
    founderEmail: mergeString(body.founderEmail, current.founderEmail),
    productOneLiner: mergeString(body.productOneLiner, current.productOneLiner),
    productDomain: mergeString(body.productDomain, current.productDomain),
    sendingDomain: mergeString(body.sendingDomain, current.sendingDomain),
    emailProvider:
      body.emailProvider === "gmail" || body.emailProvider === "oneshot"
        ? body.emailProvider
        : current.emailProvider,
    emailIdentities,
    icpOneLiner: mergeString(body.icpOneLiner, current.icpOneLiner),
    founderCredentials: mergeString(body.founderCredentials, current.founderCredentials),
    productPortfolio: mergeString(body.productPortfolio, current.productPortfolio),
    partners: mergeString(body.partners, current.partners),
    founderCohort: mergeString(body.founderCohort, current.founderCohort ?? null),
    founderAdmission: mergeString(body.founderAdmission, current.founderAdmission),
    // Optional field: absent on both sides stays absent (byte-identical re-save).
    ...(body.pilotOffer !== undefined || current.pilotOffer !== undefined
      ? { pilotOffer: mergeString(body.pilotOffer, current.pilotOffer ?? null) }
      : {}),
    ...(body.commitment !== undefined || current.commitment !== undefined
      ? {
          commitment: mergeString(
            body.commitment === null ? "" : body.commitment,
            current.commitment ?? null,
          ),
        }
      : {}),
    productBrief: mergeString(body.productBrief, current.productBrief),
    // Optional field: absent on both sides stays absent, so a body that does
    // not touch it re-saves the config byte-identical.
    ...(body.founderVoice !== undefined || current.founderVoice !== undefined
      ? { founderVoice: mergeString(body.founderVoice, current.founderVoice ?? null) }
      : {}),
    mobileSignature: body.mobileSignature ?? current.mobileSignature,
    slackWebhookUrl: mergeSlackWebhookUrl(body.slackWebhookUrl, current.slackWebhookUrl),
    queueReviewOrder:
      body.queueReviewOrder === "ranked" || body.queueReviewOrder === "newest"
        ? body.queueReviewOrder
        : current.queueReviewOrder,
    // Optional field: absent on both sides stays absent.
    ...(typeof body.phoneOnApprove === "boolean" || current.phoneOnApprove !== undefined
      ? {
          phoneOnApprove:
            typeof body.phoneOnApprove === "boolean"
              ? body.phoneOnApprove
              : current.phoneOnApprove === true,
        }
      : {}),
    // Optional field: absent on both sides stays absent.
    ...(body.replyClassifier !== undefined || current.replyClassifier !== undefined
      ? {
          replyClassifier:
            body.replyClassifier === undefined
              ? current.replyClassifier
              : validateReplyClassifier(body.replyClassifier),
        }
      : {}),
    ...(body.offerJudge !== undefined || current.offerJudge !== undefined
      ? {
          offerJudge:
            body.offerJudge === undefined
              ? current.offerJudge
              : validateOfferJudge(body.offerJudge),
        }
      : {}),
    // A body's offerWriter replaces the stored one whole; null clears it.
    ...(body.offerWriter !== undefined || current.offerWriter !== undefined
      ? {
          offerWriter:
            body.offerWriter === undefined
              ? current.offerWriter
              : validateOfferWriter(body.offerWriter),
        }
      : {}),
    timezone: mergeTimeZone(body.timezone, current.timezone),
    dailySpendCeilingUsd:
      body.dailySpendCeilingUsd === undefined
        ? current.dailySpendCeilingUsd
        : validateSpendCeiling(body.dailySpendCeilingUsd),
    calendarIdentityId:
      body.calendarIdentityId === undefined ? current.calendarIdentityId : body.calendarIdentityId,
    calendarId:
      body.calendarId === undefined ? current.calendarId : body.calendarId.trim() || "primary",
  };
}

/**
 * Merge a form-submitted string into the stored config:
 *   undefined → keep existing (caller didn't touch the field)
 *   ""        → clear (caller deliberately emptied the field)
 *   non-empty → trim + save
 */
/**
 * Same merge as `mergeString`, but a non-empty value must be a real Slack
 * incoming-webhook URL. The server POSTs reply/bounce/summary data to it, so
 * an arbitrary destination is a data-exfiltration hole, not a typo.
 */
function mergeSlackWebhookUrl(incoming: string | undefined, current: string | null): string | null {
  const merged = mergeString(incoming, current);
  if (incoming !== undefined && merged != null && !isSlackWebhookUrl(merged)) {
    throw new SetupValidationError(
      "slackWebhookUrl must be a Slack incoming-webhook URL (https://hooks.slack.com/services/…)",
    );
  }
  return merged;
}

const MAX_LLM_BASE_URL_CHARS = 300;
const MAX_LLM_MODEL_CHARS = 200;

/**
 * The proxy base URL and the fallback provider. `undefined` keeps each,
 * blank or `null` clears it. The rules below run only when the body touches
 * an LLM field, so a hand-edited config does not block unrelated saves.
 */
export function mergeLlm(
  body: SetupRequest,
  current: OneShotConfig,
  llmProvider: LlmProvider,
): Pick<OneShotConfig, "llmBaseUrl" | "llmFallback"> {
  const llmBaseUrl =
    body.llmBaseUrl === undefined
      ? current.llmBaseUrl
      : validateLlmBaseUrl(body.llmBaseUrl) || undefined;
  const llmFallback =
    body.llmFallback === undefined
      ? (current.llmFallback ?? undefined)
      : validateLlmFallback(body.llmFallback);
  const touched =
    body.llmProvider !== undefined ||
    body.llmBaseUrl !== undefined ||
    body.llmFallback !== undefined;
  if (!touched) return { llmBaseUrl, llmFallback };
  if (!(LLM_PROVIDERS as readonly string[]).includes(llmProvider))
    throw new SetupValidationError(
      `invalid llmProvider '${String(llmProvider)}' — must be one of ${LLM_PROVIDERS.join(", ")}`,
    );
  if (llmProvider === "proxy" && !llmBaseUrl)
    throw new SetupValidationError("The proxy provider needs llmBaseUrl, the proxy's address.");
  if (llmFallback && llmFallback.provider === llmProvider)
    throw new SetupValidationError(
      `llmFallback.provider must differ from the main provider (${llmProvider})`,
    );
  if (llmFallback?.provider === "proxy" && !llmBaseUrl)
    throw new SetupValidationError("A proxy fallback needs llmBaseUrl, the proxy's address.");
  return { llmBaseUrl, llmFallback };
}

export function validateLlmBaseUrl(value: unknown): string {
  if (value === null) return "";
  if (typeof value !== "string") throw new SetupValidationError("llmBaseUrl must be a URL");
  const raw = value.trim();
  if (!raw) return "";
  if (raw.length > MAX_LLM_BASE_URL_CHARS)
    throw new SetupValidationError(`llmBaseUrl is at most ${MAX_LLM_BASE_URL_CHARS} characters`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SetupValidationError("llmBaseUrl must be a URL such as http://127.0.0.1:8317");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new SetupValidationError("llmBaseUrl must start with http:// or https://");
  if (/[?#]/.test(raw))
    throw new SetupValidationError("llmBaseUrl must not have a query or a fragment");
  const problem = llmProxyOriginProblem(llmProxyOrigin(raw));
  if (problem) throw new SetupValidationError(`llmBaseUrl ${problem}`);
  return raw;
}

function validateLlmFallback(value: unknown): OneShotConfig["llmFallback"] {
  if (value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value))
    throw new SetupValidationError("llmFallback must be { provider, model }, or null to clear it");
  const { provider, model } = value as Record<string, unknown>;
  if (!(LLM_PROVIDERS as readonly unknown[]).includes(provider))
    throw new SetupValidationError(
      `invalid llmFallback.provider '${String(provider)}' — must be one of ${LLM_PROVIDERS.join(", ")}`,
    );
  const id = typeof model === "string" ? model.trim() : "";
  if (!id) throw new SetupValidationError("llmFallback.model is blank — name a model");
  if (id.length > MAX_LLM_MODEL_CHARS)
    throw new SetupValidationError(
      `llmFallback.model is at most ${MAX_LLM_MODEL_CHARS} characters`,
    );
  return { provider: provider as LlmProvider, model: id };
}

const MAX_REF_CHARS = 200;
const MAX_DISCLOSURE_CHARS = 2000;

/**
 * The source repo read to answer how-it-works questions. `undefined` keeps
 * it; `null`, or a body with neither `url` nor `path`, turns it off. A URL
 * must be a GitHub repo (`https://github.com/owner/repo`), a path must be
 * absolute (or start at `~`), a ref is one name with no spaces.
 */
export function mergeSourceRepo(
  incoming: SetupRequest["sourceRepo"],
  current: OneShotConfig["sourceRepo"],
): OneShotConfig["sourceRepo"] {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  if (typeof incoming !== "object" || Array.isArray(incoming))
    throw new SetupValidationError("sourceRepo must be an object with url or path, and ref");
  const field = (name: "url" | "path" | "ref"): string => {
    const value = (incoming as Record<string, unknown>)[name];
    if (value === undefined || value === null) return "";
    if (typeof value !== "string")
      throw new SetupValidationError(`sourceRepo.${name} must be text`);
    return value.trim();
  };
  const url = field("url");
  const path = field("path");
  const ref = field("ref");
  if (!url && !path) return undefined;
  if (url && !isGitHubRepoUrl(url))
    throw new SetupValidationError(
      "sourceRepo.url must be a GitHub repo URL (https://github.com/owner/repo)",
    );
  if (path && !path.startsWith("/") && !path.startsWith("~"))
    throw new SetupValidationError("sourceRepo.path must be an absolute path to a local checkout");
  if (ref && (ref.length > MAX_REF_CHARS || /\s/.test(ref) || ref.startsWith("-")))
    throw new SetupValidationError("sourceRepo.ref must be a branch, tag or commit");
  return { ...(url ? { url } : {}), ...(path ? { path } : {}), ...(ref ? { ref } : {}) };
}

function isGitHubRepoUrl(value: string): boolean {
  try {
    const u = new URL(value);
    const parts = u.pathname
      .replace(/\.git$/, "")
      .split("/")
      .filter(Boolean);
    return (
      u.protocol === "https:" &&
      (u.hostname === "github.com" || u.hostname === "www.github.com") &&
      parts.length === 2
    );
  } catch {
    return false;
  }
}

function mergeDisclosure(incoming: unknown, current: string | undefined): string | undefined {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  if (typeof incoming !== "string")
    throw new SetupValidationError("codeAnswerDisclosure must be text");
  const trimmed = incoming.trim();
  if (trimmed.length > MAX_DISCLOSURE_CHARS)
    throw new SetupValidationError(
      `codeAnswerDisclosure is limited to ${MAX_DISCLOSURE_CHARS} characters`,
    );
  return trimmed || undefined;
}

type LinkedInSettings = NonNullable<OneShotConfig["linkedin"]>;

/**
 * `linkedin` merge. Rebuilt from the stored object so `invitesPerDay` (set
 * by the CLI) always survives a Setup save. `writer`: `undefined` keeps it,
 * `null` clears it (back to templates), else `template` or `model`.
 * `templates`: `undefined` keeps them, `null` clears them all; per step,
 * `undefined` keeps it, blank or `null` removes it, text sets it (trimmed)
 * after `templateProblems` passes. An unknown step is a 400. An object left
 * empty is dropped rather than saved as `{}`.
 */
export function mergeLinkedIn(
  incoming: SetupRequest["linkedin"],
  current: OneShotConfig["linkedin"],
): OneShotConfig["linkedin"] {
  if (incoming === undefined) return current;
  if (incoming === null || typeof incoming !== "object" || Array.isArray(incoming))
    throw new SetupValidationError(
      "linkedin must be an object with accountKey, templates and/or writer",
    );
  const { writer: currentWriter, templates: currentTemplates, ...rest } = current ?? {};
  if (incoming.accountKey !== undefined) {
    if (incoming.accountKey !== null && typeof incoming.accountKey !== "string")
      throw new SetupValidationError("linkedin.accountKey must be a string or null");
    const key = incoming.accountKey?.trim();
    if (key) rest.accountKey = key;
    else delete rest.accountKey;
  }
  const writer = mergeLinkedInWriter(incoming.writer, currentWriter);
  const templates = mergeLinkedInTemplates(incoming.templates, currentTemplates);
  const next: LinkedInSettings = {
    ...rest,
    ...(writer ? { writer } : {}),
    ...(templates ? { templates } : {}),
  };
  return Object.keys(next).length > 0 ? next : undefined;
}

const CALL_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const whole = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER) =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/**
 * `calls` merge, like `mergeLinkedIn`: rebuilt from the stored object, so the
 * `bridge` survives a Setup save; only `record` and `maxMinutes` change the bridge,
 * and a bridge off in config.json stays off. `cadenceStep: null` removes the
 * step. A position under 2 (the first email is 1), a delay outside 0 to
 * `MAX_CALL_STEP_DAYS` days or a hold outside 1 to it, a window not two
 * HH:MM times with the start first, or a `firstTouch` other than `email` or
 * `call`, is a 400.
 */
export function mergeCalls(
  incoming: SetupRequest["calls"],
  current: OneShotConfig["calls"],
): OneShotConfig["calls"] {
  if (incoming === undefined) return current;
  if (incoming === null || typeof incoming !== "object" || Array.isArray(incoming))
    throw new SetupValidationError("calls must be an object");
  const next: NonNullable<OneShotConfig["calls"]> = {
    ...current,
    enabled: current?.enabled ?? false,
  };
  if (incoming.enabled !== undefined) {
    if (typeof incoming.enabled !== "boolean")
      throw new SetupValidationError("calls.enabled must be true or false");
    next.enabled = incoming.enabled;
  }
  if (incoming.firstTouch !== undefined) {
    if (incoming.firstTouch !== "email" && incoming.firstTouch !== "call")
      throw new SetupValidationError("calls.firstTouch must be email or call");
    next.firstTouch = incoming.firstTouch;
  }
  if (incoming.cadenceStep !== undefined) {
    const step = incoming.cadenceStep;
    if (step === null) {
      next.cadenceStep = null;
    } else {
      if (!step || typeof step !== "object" || !whole(step.position, 2))
        throw new SetupValidationError(
          "calls.cadenceStep.position must be a whole number, 2 or more (the first email is 1)",
        );
      if (!whole(step.delayDays, 0, MAX_CALL_STEP_DAYS))
        throw new SetupValidationError(
          `calls.cadenceStep.delayDays must be a whole number of days, ${MAX_CALL_STEP_DAYS} at most`,
        );
      if (step.holdDays !== undefined && !whole(step.holdDays, 1, MAX_CALL_STEP_DAYS))
        throw new SetupValidationError(
          `calls.cadenceStep.holdDays must be a whole number, 1 to ${MAX_CALL_STEP_DAYS}`,
        );
      next.cadenceStep = {
        position: step.position,
        delayDays: step.delayDays,
        ...(step.holdDays !== undefined ? { holdDays: step.holdDays } : {}),
      };
    }
  }
  if (incoming.window !== undefined) {
    const w = incoming.window;
    if (
      !w ||
      typeof w !== "object" ||
      typeof w.start !== "string" ||
      typeof w.end !== "string" ||
      !CALL_TIME.test(w.start) ||
      !CALL_TIME.test(w.end) ||
      w.start >= w.end
    )
      throw new SetupValidationError(
        "calls.window needs a start and an end like 09:00 and 17:00, the start first",
      );
    if (w.weekdays !== undefined && typeof w.weekdays !== "boolean")
      throw new SetupValidationError("calls.window.weekdays must be true or false");
    next.window = {
      start: w.start,
      end: w.end,
      ...(w.weekdays !== undefined ? { weekdays: w.weekdays } : {}),
    };
  }
  if (incoming.record !== undefined || incoming.maxMinutes !== undefined) {
    if (!callsOf({ calls: next }).bridge)
      throw new SetupValidationError("bridged calls are off for this workspace");
    if (incoming.maxMinutes !== undefined && !whole(incoming.maxMinutes, 1, 60))
      throw new SetupValidationError("calls.maxMinutes must be a whole number from 1 to 60");
    const mode = incoming.record;
    if (
      mode !== undefined &&
      mode !== "ask" &&
      mode !== "always" &&
      mode !== false &&
      mode !== true
    )
      throw new SetupValidationError('calls.record must be "ask", "always" or false');
    const record = mode ?? next.bridge?.record;
    const maxMinutes = incoming.maxMinutes ?? next.bridge?.maxMinutes;
    next.bridge = {
      provider: "oneshot",
      ...(record !== undefined ? { record: record === true ? "ask" : record } : {}),
      ...(maxMinutes !== undefined ? { maxMinutes } : {}),
    };
  }
  if (incoming.scriptStyle !== undefined) {
    if (!isCallScriptStyle(incoming.scriptStyle))
      throw new SetupValidationError(
        "calls.scriptStyle must be split, dos, pbo, context, value, question or callout",
      );
    next.scriptStyle = incoming.scriptStyle;
  }
  if (incoming.scriptArms !== undefined) {
    if (
      !Array.isArray(incoming.scriptArms) ||
      incoming.scriptArms.length === 0 ||
      incoming.scriptArms.some((a) => !isCallTechnique(a))
    )
      throw new SetupValidationError(
        "calls.scriptArms must be a non-empty list of call techniques",
      );
    next.scriptArms = [...new Set(incoming.scriptArms as CallTechnique[])];
  }
  return next;
}

function mergeLinkedInWriter(
  incoming: unknown,
  current: LinkedInSettings["writer"],
): LinkedInSettings["writer"] {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  if (incoming !== "template" && incoming !== "model" && incoming !== "model-last")
    throw new SetupValidationError("linkedin.writer must be one of template, model, model-last");
  return incoming;
}

function linkedinTemplateField(step: string): (typeof LINKEDIN_TEMPLATE_FIELDS)[number] {
  const field = LINKEDIN_TEMPLATE_FIELDS.find((f) => f.step === step);
  if (!field) throw new SetupValidationError(`linkedin.templates: unknown step ${step}`);
  return field;
}

function mergeLinkedInTemplates(
  incoming: unknown,
  current: LinkedInSettings["templates"],
): LinkedInSettings["templates"] {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  if (typeof incoming !== "object" || Array.isArray(incoming))
    throw new SetupValidationError("linkedin.templates must be an object of text per step");
  const next: Partial<Record<LinkedInTemplateStep, string>> = { ...current };
  for (const [step, value] of Object.entries(incoming)) {
    const field = linkedinTemplateField(step);
    if (value === undefined) continue;
    if (value !== null && typeof value !== "string")
      throw new SetupValidationError(`${field.label}: the template must be text`);
    const text = value?.trim() ?? "";
    if (!text) {
      delete next[field.step];
      continue;
    }
    const problems = templateProblems(field.step, text);
    if (problems.length > 0)
      throw new SetupValidationError(`${field.label}: ${problems.join("; ")}`);
    next[field.step] = text;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** The longest values a template is checked against for its step's limit. */
const LONGEST_TEMPLATE_VALUES = {
  first_name: "x".repeat(20),
  // An aged clause is at most 80 characters; "you're " is its subject.
  evidence: `you're ${"x".repeat(80)}`,
  offer: "x".repeat(140),
  company: "x".repeat(60),
} as const;

/**
 * Templates in this save that can run past their step's limit once filled
 * with long values. Saved anyway: a short name or offer fits, so this is a
 * warning on the response, not a 400. Call after the body validated.
 */
export function linkedinTemplateWarnings(incoming: SetupRequest["linkedin"]): string[] {
  const templates = incoming?.templates;
  if (!templates || typeof templates !== "object") return [];
  const warnings: string[] = [];
  for (const field of LINKEDIN_TEMPLATE_FIELDS) {
    const text = templates[field.step]?.trim();
    if (!text) continue;
    const rendered = renderLinkedInTemplate(text, LONGEST_TEMPLATE_VALUES);
    if (!("text" in rendered) || rendered.text.length <= field.limit) continue;
    warnings.push(
      field.premiumLimit
        ? `${field.label}: up to ${rendered.text.length} characters with a long name, evidence or offer, over the ${field.limit}-character limit of a free LinkedIn account (${field.premiumLimit} with LinkedIn Premium).`
        : `${field.label}: up to ${rendered.text.length} characters with a long name, evidence or offer, over its ${field.limit}-character limit.`,
    );
  }
  return warnings;
}

function mergeString(incoming: string | undefined, current: string | null): string | null {
  if (incoming === undefined) return current;
  const trimmed = incoming.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Same validation the CLI path (`configSpendCeiling`) already enforces
 * before persisting the daily USD spend ceiling: `null` clears it back to
 * unlimited, anything else must be a positive finite number. Without this,
 * a direct API client (or a founder typing/submitting 0 in the /setup form,
 * whose `<Input type="number" min="0">` doesn't stop 0) could persist a
 * ceiling of 0, negative, or NaN. A ceiling of 0 makes
 * `effectiveUsd (0) >= ceilingUsd (0)` true immediately with zero spend:
 * silently halting every scheduled finder, run-now, and automatic drain
 * install-wide, the opposite of the unlimited default this feature ships.
 */
/**
 * Reply-classifier merge: null clears back to the default (`llm`, stored as
 * absent). `decisions` without a model would silently fall back on every
 * reply, so it's a 400, as is a confidence threshold outside 0–1.
 */
export function validateReplyClassifier(
  value: SetupRequest["replyClassifier"],
): OneShotConfig["replyClassifier"] {
  return validateEngineConfig("replyClassifier", value);
}

const MAX_OFFER_EXCLUSIONS = 20;
const MAX_OFFER_EXCLUSION_CHARS = 500;

/**
 * `offerExclusions` merge: `undefined` keeps the stored list, `null` or a
 * list with nothing left after trimming clears it. Each entry must be a
 * string; at most 20 entries of 500 characters.
 */
export function mergeOfferExclusions(
  incoming: SetupRequest["offerExclusions"],
  current: OneShotConfig["offerExclusions"],
): OneShotConfig["offerExclusions"] {
  return mergeOfferEntries("offerExclusions", incoming, current, (list) =>
    offerExclusionsOf({ offerExclusions: list }),
  );
}

/** `offerRules` merge: the same handling and limits as `offerExclusions`. */
export function mergeOfferRules(
  incoming: SetupRequest["offerRules"],
  current: OneShotConfig["offerRules"],
): OneShotConfig["offerRules"] {
  return mergeOfferEntries("offerRules", incoming, current, (list) =>
    offerRulesOf({ offerRules: list }),
  );
}

function mergeOfferEntries(
  name: string,
  incoming: string[] | null | undefined,
  current: string[] | undefined,
  read: (list: string[]) => string[],
  max: { entries: number; chars: number } = {
    entries: MAX_OFFER_EXCLUSIONS,
    chars: MAX_OFFER_EXCLUSION_CHARS,
  },
): string[] | undefined {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  if (!Array.isArray(incoming) || incoming.some((e) => typeof e !== "string")) {
    throw new SetupValidationError(`${name} must be a list of strings`);
  }
  // Checked on what was sent: a reader that drops an over-long entry must not hide it.
  const sent = [...new Set(incoming.map(flatText).filter(Boolean))];
  if (sent.length > max.entries) {
    throw new SetupValidationError(`${name} holds at most ${max.entries} entries`);
  }
  if (sent.some((e) => e.length > max.chars)) {
    throw new SetupValidationError(`each ${name} entry is at most ${max.chars} characters`);
  }
  const list = read(incoming);
  return list.length > 0 ? list : undefined;
}

const flatText = (value: unknown): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

/**
 * `approvedTerms` merge: the same handling as `offerExclusions`, within
 * `NAMED_OFFER_LIMITS`. Prices are allowed: only the call guide quotes them.
 */
export function mergeApprovedTerms(
  incoming: SetupRequest["approvedTerms"],
  current: OneShotConfig["approvedTerms"],
): OneShotConfig["approvedTerms"] {
  return mergeOfferEntries(
    "approvedTerms",
    incoming,
    current,
    (list) => approvedTermsOf({ approvedTerms: list }),
    { entries: NAMED_OFFER_LIMITS.terms, chars: NAMED_OFFER_LIMITS.term },
  );
}

const NAMED_OFFER_TEXTS = ["name", "problem", "question", "work", "verify"] as const;

const isJsonObject = (e: unknown): e is Record<string, unknown> =>
  !!e && typeof e === "object" && !Array.isArray(e);

/**
 * Named `offers` merge: `undefined` keeps the stored list, `null` or `[]`
 * clears it. Each entry needs a slug-like id no other entry has and a
 * `name`, `problem`, `question`, `work` and `verify`; `audience` is optional.
 * Anything missing, repeated, over `NAMED_OFFER_LIMITS` or naming a price
 * is a 400, so a mistake is caught at the save instead of the offer quietly not being used.
 */
export function mergeNamedOffers(
  incoming: SetupRequest["offers"],
  current: OneShotConfig["offers"],
): OneShotConfig["offers"] {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  // The body is untyped JSON, whatever the request type says.
  const entries: unknown = incoming;
  if (!Array.isArray(entries) || !entries.every(isJsonObject)) {
    throw new SetupValidationError("offers must be a list of named offers");
  }
  if (entries.length > NAMED_OFFER_LIMITS.offers) {
    throw new SetupValidationError(`offers holds at most ${NAMED_OFFER_LIMITS.offers} entries`);
  }
  const ids = new Set<string>();
  for (const entry of entries) {
    const id = flatText(entry["id"]);
    if (id.length > NAMED_OFFER_LIMITS.id || !NAMED_OFFER_ID.test(id)) {
      throw new SetupValidationError(
        `offers: an id is lowercase letters, digits and hyphens, at most ${NAMED_OFFER_LIMITS.id} characters`,
      );
    }
    if (ids.has(id)) throw new SetupValidationError(`offers: the id ${id} is used twice`);
    ids.add(id);
    for (const field of NAMED_OFFER_TEXTS) {
      if (!flatText(entry[field])) throw new SetupValidationError(`offers: ${id} needs ${field}`);
    }
    if (entry["audience"] != null && typeof entry["audience"] !== "string") {
      throw new SetupValidationError(`offers: ${id}: audience must be text`);
    }
    for (const field of [...NAMED_OFFER_TEXTS, "audience"] as const) {
      const max = field === "name" ? NAMED_OFFER_LIMITS.name : NAMED_OFFER_LIMITS.text;
      if (flatText(entry[field]).length > max) {
        throw new SetupValidationError(`offers: ${id}: ${field} is at most ${max} characters`);
      }
      if (field !== "name" && saysPrice(flatText(entry[field]), true)) {
        throw new SetupValidationError(
          `offers: ${id}: ${field} names a price; prices go in approvedTerms`,
        );
      }
    }
  }
  const list = namedOffersOf({ offers: entries });
  return list.length > 0 ? list : undefined;
}

/**
 * `audiences` merge: `undefined` keeps the stored list, `null` or `[]`
 * clears it. Any fault is a 400, and so is removing a named offer an
 * audience still uses: its people would be left without one.
 */
export function mergeAudiences(
  body: Pick<SetupRequest, "audiences" | "offers">,
  after: Pick<OneShotConfig, "audiences" | "offers">,
): OneShotConfig["audiences"] {
  if (body.audiences === undefined && body.offers === undefined) return after.audiences;
  const { audiences, errors } = parseAudiences({
    audiences: body.audiences === undefined ? after.audiences : body.audiences,
    offers: after.offers,
  });
  if (errors.length > 0) throw new SetupValidationError(`audiences: ${errors[0]}`);
  return audiences.length > 0 ? audiences : undefined;
}

/**
 * `offerChecks` merge: `undefined` keeps the stored list, `null` or `[]`
 * clears it. A name outside `OFFER_CHECKS` is a 400, so a misspelling is
 * caught at the save instead of quietly running no check.
 */
export function mergeOfferChecks(
  incoming: SetupRequest["offerChecks"],
  current: OneShotConfig["offerChecks"],
): OneShotConfig["offerChecks"] {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  if (!Array.isArray(incoming) || incoming.some((e) => typeof e !== "string")) {
    throw new SetupValidationError("offerChecks must be a list of check names");
  }
  const unknown = incoming.filter((c) => !(OFFER_CHECKS as readonly string[]).includes(c));
  if (unknown.length > 0) {
    throw new SetupValidationError(
      `offerChecks: unknown check ${unknown.join(", ")} (known: ${OFFER_CHECKS.join(", ")})`,
    );
  }
  const list = offerChecksOf({ offerChecks: incoming });
  return list.length > 0 ? list : undefined;
}

const OFFER_ANCHORS: ReadonlyArray<NonNullable<OneShotConfig["offerAnchor"]>> = [
  "prefer-product",
  "either",
];

/**
 * `offerAnchor` merge: `undefined` keeps the stored value, `null` clears it
 * (back to `either`, the default). Anything outside `OFFER_ANCHORS` is a 400
 * rather than a silent fall back to the default, so a misspelling is caught
 * at the save instead of quietly turning the preference off.
 */
export function mergeOfferAnchor(
  incoming: SetupRequest["offerAnchor"],
  current: OneShotConfig["offerAnchor"],
): OneShotConfig["offerAnchor"] {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  if (!OFFER_ANCHORS.includes(incoming as NonNullable<OneShotConfig["offerAnchor"]>)) {
    throw new SetupValidationError(`offerAnchor must be one of ${OFFER_ANCHORS.join(", ")}`);
  }
  return incoming as OneShotConfig["offerAnchor"];
}

const MESSAGE_OPENINGS: ReadonlyArray<NonNullable<OneShotConfig["messageOpening"]>> = [
  "offer",
  "problem",
  "mixed",
];

/** Same shape as `mergeOfferAnchor`: a misspelling is a 400, not a silent `offer`. */
export function mergeMessageOpening(
  incoming: SetupRequest["messageOpening"],
  current: OneShotConfig["messageOpening"],
): OneShotConfig["messageOpening"] {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  if (!MESSAGE_OPENINGS.includes(incoming as NonNullable<OneShotConfig["messageOpening"]>)) {
    throw new SetupValidationError(`messageOpening must be one of ${MESSAGE_OPENINGS.join(", ")}`);
  }
  return incoming as OneShotConfig["messageOpening"];
}

/** Same shape as `mergeMessageOpening`: a misspelling is a 400, not a silent default. */
export function mergeLlmReasoningEffort(
  incoming: SetupRequest["llmReasoningEffort"],
  current: OneShotConfig["llmReasoningEffort"],
): OneShotConfig["llmReasoningEffort"] {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  const effort = llmReasoningEffortOf({ llmReasoningEffort: incoming });
  if (!effort) {
    throw new SetupValidationError(
      `llmReasoningEffort must be one of ${LLM_REASONING_EFFORTS.join(", ")}, or null to clear it`,
    );
  }
  return effort;
}

const MAX_FOLLOW_UP_OFFER_PLAYS = 50;
const PLAY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** `followUpOfferPlays` merge: `undefined` keeps, `null` or empty clears; a non-play-name is a 400. */
export function mergeFollowUpOfferPlays(
  incoming: SetupRequest["followUpOfferPlays"],
  current: OneShotConfig["followUpOfferPlays"],
): OneShotConfig["followUpOfferPlays"] {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  if (!Array.isArray(incoming) || incoming.some((e) => typeof e !== "string")) {
    throw new SetupValidationError("followUpOfferPlays must be a list of play names");
  }
  const list = followUpOfferPlaysOf({ followUpOfferPlays: incoming });
  const bad = list.filter((name) => !PLAY_NAME.test(name));
  if (bad.length > 0) {
    throw new SetupValidationError(`followUpOfferPlays: not a play name: ${bad.join(", ")}`);
  }
  if (list.length > MAX_FOLLOW_UP_OFFER_PLAYS) {
    throw new SetupValidationError(
      `followUpOfferPlays holds at most ${MAX_FOLLOW_UP_OFFER_PLAYS} entries`,
    );
  }
  return list.length > 0 ? list : undefined;
}

/** Offer-judge merge: the same rules as the reply classifier's. */
export function validateOfferJudge(value: SetupRequest["offerJudge"]): OneShotConfig["offerJudge"] {
  return validateEngineConfig("offerJudge", value);
}

const MAX_FALLBACK_MODEL_CHARS = 200;

/**
 * `offerWriter` from a setup body. `null`, or an object with nothing set,
 * clears it (stored as absent: three rounds, no fallback). An object is the
 * whole setting, not a patch: a field it leaves out is not kept from the
 * stored one, so a body without `fallbackModel` clears the model. `rounds`
 * must be an integer 0–5, `fallbackModel` non-blank text of at most 200
 * characters, `fallbackOnWeak` a boolean (`true` needs a `fallbackModel`);
 * anything else is a 400.
 */
export function validateOfferWriter(
  value: SetupRequest["offerWriter"],
): OneShotConfig["offerWriter"] {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new SetupValidationError("offerWriter must be an object, or null to clear it");
  }
  const { rounds, fallbackModel, fallbackOnWeak } = value;
  if (
    rounds !== undefined &&
    (typeof rounds !== "number" ||
      !Number.isInteger(rounds) ||
      rounds < 0 ||
      rounds > MAX_OFFER_WRITER_ROUNDS)
  ) {
    throw new SetupValidationError(
      `invalid offerWriter.rounds '${String(rounds)}' — must be a whole number from 0 to ${MAX_OFFER_WRITER_ROUNDS}`,
    );
  }
  let model: string | undefined;
  if (fallbackModel !== undefined) {
    if (typeof fallbackModel !== "string") {
      throw new SetupValidationError("offerWriter.fallbackModel must be a model id");
    }
    model = fallbackModel.trim();
    if (!model) {
      throw new SetupValidationError(
        "offerWriter.fallbackModel is blank — name a model, or leave it out to clear it",
      );
    }
    if (model.length > MAX_FALLBACK_MODEL_CHARS) {
      throw new SetupValidationError(
        `offerWriter.fallbackModel is at most ${MAX_FALLBACK_MODEL_CHARS} characters`,
      );
    }
  }
  if (fallbackOnWeak !== undefined && typeof fallbackOnWeak !== "boolean") {
    throw new SetupValidationError("offerWriter.fallbackOnWeak must be true or false");
  }
  // A toggle with no model to switch to would silently do nothing.
  if (fallbackOnWeak === true && !model) {
    throw new SetupValidationError("offerWriter.fallbackOnWeak needs a fallbackModel");
  }
  const out = {
    ...(rounds !== undefined ? { rounds } : {}),
    ...(model ? { fallbackModel: model } : {}),
    ...(fallbackOnWeak !== undefined ? { fallbackOnWeak } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateEngineConfig(
  field: "replyClassifier" | "offerJudge",
  value: SetupRequest["replyClassifier"],
): { engine: "llm" | "decisions"; model?: string; minConfidence?: number } | undefined {
  if (value === null || value === undefined) return undefined;
  if (value.engine !== "llm" && value.engine !== "decisions") {
    throw new SetupValidationError(
      `invalid ${field}.engine '${String(value.engine)}' — must be "llm" or "decisions"`,
    );
  }
  const model = typeof value.model === "string" ? value.model.trim() : "";
  if (value.engine === "decisions" && !model) {
    throw new SetupValidationError(`${field}.engine "decisions" needs a model`);
  }
  if (
    value.minConfidence !== undefined &&
    (typeof value.minConfidence !== "number" ||
      !Number.isFinite(value.minConfidence) ||
      value.minConfidence < 0 ||
      value.minConfidence > 1)
  ) {
    throw new SetupValidationError(
      `invalid ${field}.minConfidence '${String(value.minConfidence)}' — must be a number from 0 to 1`,
    );
  }
  return {
    engine: value.engine,
    ...(model ? { model } : {}),
    ...(value.minConfidence !== undefined ? { minConfidence: value.minConfidence } : {}),
  };
}

function validateSpendCeiling(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isFinite(value) || value <= 0) {
    throw new SetupValidationError(
      `invalid dailySpendCeilingUsd '${value}' — must be a positive number of USD, or null to clear`,
    );
  }
  return value;
}

/**
 * Time zone merge: undefined keeps the stored zone, null/blank clears it back
 * to the runtime default (installTimeZone in core), anything else must be an
 * IANA name Intl recognises: "Mars/Olympus" is a 400, not a saved string that
 * later makes every Luma slot resolve to UTC.
 */
function mergeTimeZone(incoming: string | null | undefined, current: string | null): string | null {
  if (incoming === undefined) return current;
  if (incoming === null || incoming.trim().length === 0) return null;
  const zone = incoming.trim();
  if (!isValidTimeZone(zone)) {
    throw new SetupValidationError(
      `invalid timezone '${zone}' — must be an IANA zone such as America/New_York, or blank to use this machine's zone`,
    );
  }
  return zone;
}

const MAX_COUNTRY_LIST = 250;

function mergeCountryList(
  field: "countries.first" | "countries.skip",
  incoming: unknown,
  current: string[] | undefined,
): string[] | undefined {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  if (!Array.isArray(incoming) || incoming.some((e) => typeof e !== "string")) {
    throw new SetupValidationError(`${field} must be a list of country names or ISO codes`);
  }
  const out: string[] = [];
  for (const raw of incoming) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const code = parseCountryEntry(trimmed);
    if (!code) {
      throw new SetupValidationError(
        `${field}: unrecognized country "${trimmed}" — use a country name or 2-letter ISO code`,
      );
    }
    if (!out.includes(code)) out.push(code);
  }
  if (out.length > MAX_COUNTRY_LIST) {
    throw new SetupValidationError(`${field} holds at most ${MAX_COUNTRY_LIST} entries`);
  }
  return out.length > 0 ? out : undefined;
}

export function mergeCountries(
  incoming: SetupRequest["countries"],
  current: OneShotConfig["countries"],
): OneShotConfig["countries"] {
  if (incoming === undefined) return current;
  if (incoming === null) return undefined;
  if (typeof incoming !== "object" || Array.isArray(incoming)) {
    throw new SetupValidationError("countries must be an object with first and/or skip lists");
  }
  const normalizedCurrent = countriesOf({ countries: current });
  const first = mergeCountryList(
    "countries.first",
    incoming.first,
    normalizedCurrent.first.length > 0 ? normalizedCurrent.first : undefined,
  );
  const skip = mergeCountryList(
    "countries.skip",
    incoming.skip,
    normalizedCurrent.skip.length > 0 ? normalizedCurrent.skip : undefined,
  );
  if (first && skip) {
    const skipSet = new Set(skip);
    const overlap = first.find((code) => skipSet.has(code));
    if (overlap) {
      throw new SetupValidationError(
        `${countryDisplayName(overlap)} cannot be in both countries.first and countries.skip`,
      );
    }
  }
  const next = {
    ...(first ? { first } : {}),
    ...(skip ? { skip } : {}),
  };
  return Object.keys(next).length > 0 ? next : undefined;
}

export function invalidateDomainViews(): void {
  domainGeneration += 1;
  domainInflight = null;
  lastEmptyAt = 0;
  domainCache = null;
}
