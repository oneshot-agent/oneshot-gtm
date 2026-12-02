import {
  LLM_KEY_ENV,
  llmApiKey,
  llmProxyOrigin,
  llmProxyOriginProblem,
  llmReasoningEffortOf,
  loadConfig,
  logEvent,
  type LlmReasoningEffort,
  type OneShotConfig,
} from "@oneshot-gtm/core";
import { loadPrompt } from "./prompts.ts";

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmCompleteInput {
  /**
   * Accounting hook after local preflight, immediately before each provider
   * attempt, including the reasoning-cutoff resend `maxAttempts` leaves out.
   */
  onAttempt?: () => void;
  messages: LlmMessage[];
  temperature?: number;
  maxTokens?: number;
  /**
   * Accept a response cut off at max_tokens instead of throwing. For callers
   * that consume PROSE (weekly review, advise), where a truncated report is
   * still usable. JSON-parsing callers must leave this unset: truncated JSON
   * silently degrades to an empty object downstream.
   */
  allowTruncation?: boolean;
  /**
   * Per-request wall-clock budget. The request is aborted when it expires and
   * the attempt counts as retryable. A hung socket is the failure mode that
   * otherwise stalls a whole 50-target drain behind one target.
   */
  timeoutMs?: number;
  /** Total attempts including the first, clamped to >= 1; the reasoning-cutoff resend is extra. */
  maxAttempts?: number;
  /**
   * Model for this call, on the configured provider. Absent or blank =
   * `cfg.llmModel`, the model every other call uses.
   */
  model?: string;
  /** Use only the configured provider, never `llmFallback`: a check of the primary itself. */
  noFallback?: boolean;
  /**
   * False when a person is waiting on the answer: a timeout ends the call (no
   * retry, no `llmFallback`), so a stuck request fails after one `timeoutMs`,
   * not three. Network errors and 429/5xx still retry. Default true.
   */
  retryTimeouts?: boolean;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 20_000;
/**
 * Maximum accepted Retry-After. complete() fails fast above this budget rather
 * than retrying before the server permits it.
 */
const MAX_RETRY_AFTER_MS = 60_000;
/**
 * Minimum explicit timeout. Zero or negative values would abort every attempt
 * before dispatch. An omitted timeoutMs still means no client-side timeout.
 */
const MIN_TIMEOUT_MS = 1_000;

export interface LlmCompleteOutput {
  /** Provider-reported USD, when available. */
  costUsd?: number;
  content: string;
  provider: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
}

export class LlmError extends Error {
  public status?: number;
  public retryAfterMs?: number;
  /** Billed before this failure (a cut-off try): a retry that answers adds it to its cost. */
  public spentUsd?: number;

  constructor(message: string, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = "LlmError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * The completion was cut off at the token limit. Terminal for the same
 * request, but a caller that can ask for less (a smaller slice of its input)
 * can tell this apart from every other failure and do so.
 */
export class LlmTruncatedError extends LlmError {
  constructor(message: string) {
    super(message);
    this.name = "LlmTruncatedError";
  }
}

/** A per-request timeout that aborted the fetch. Always retryable. */
class LlmTimeoutError extends LlmError {
  constructor(message: string) {
    super(message);
    this.name = "LlmTimeoutError";
  }
}

/**
 * DNS, TLS, or socket failures caught before an HTTP response arrives. Classify
 * at the fetch call site: a TypeError from parsing a malformed body is not a
 * transport failure and must not trigger retries.
 */
class LlmNetworkError extends LlmError {
  constructor(message: string) {
    super(message);
    this.name = "LlmNetworkError";
  }
}

/**
 * Retry rate limits, provider faults, timeouts, and transport failures. Bad
 * requests, invalid credentials/models, truncated or empty completions, and
 * response-parsing bugs are terminal; retries would repeat the failure and cost.
 */
export function isRetryableLlmError(err: unknown): boolean {
  if (err instanceof LlmTimeoutError || err instanceof LlmNetworkError) return true;
  if (err instanceof LlmError) {
    if (err.status === undefined) return false;
    return err.status === 429 || err.status >= 500;
  }
  return false;
}

/**
 * Delta-seconds or HTTP-date, per RFC 9110. Returns undefined for anything
 * unparseable so the caller falls back to its own backoff.
 */
export function parseRetryAfter(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

/**
 * Bounded exponential backoff with equal jitter: half fixed, half random.
 * `attempt` is 1-based and identifies the attempt preceding this delay.
 */
export function backoffDelayMs(
  attempt: number,
  retryAfterMs?: number,
  rand: () => number = Math.random,
): number {
  const capped = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
  const backoff = Math.round(capped / 2 + rand() * (capped / 2));
  if (retryAfterMs === undefined) return backoff;
  // Keep jittered pacing even for zero or past Retry-After values.
  // complete() rejects hints above MAX_RETRY_AFTER_MS before reaching here.
  return Math.max(retryAfterMs, backoff);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Distinguish reasoning-budget exhaustion from answer overflow so callers can
 * choose a non-reasoning model or increase the appropriate token budget.
 */
function truncationMessage(d: {
  provider: string;
  model: string;
  maxTokens: number;
  completionTokens?: number;
  reasoningTokens?: number;
}): string {
  // Diagnostic first: callers surface this through an 80-char slice
  // (errorDraft), so the cause has to survive the truncation of the truncation.
  const where = `${d.provider} ${d.model}`;
  if (d.reasoningTokens && d.reasoningTokens > 0) {
    const of = d.completionTokens ? `/${d.completionTokens}` : "";
    return `truncated at max_tokens=${d.maxTokens} (${d.reasoningTokens}${of} tokens were reasoning) — ${where}. Use a model that does not reason by default, or raise maxTokens above the reasoning budget.`;
  }
  return `truncated at max_tokens=${d.maxTokens} (raise maxTokens) — ${where}.`;
}

let humanizerPrologueCache: string | null = null;
function humanizerPrologue(): string {
  if (humanizerPrologueCache !== null) return humanizerPrologueCache;
  try {
    humanizerPrologueCache = loadPrompt("_humanizer");
  } catch {
    humanizerPrologueCache = "";
  }
  return humanizerPrologueCache;
}

function injectHumanizer(messages: LlmMessage[]): LlmMessage[] {
  const prologue = humanizerPrologue();
  if (!prologue) return messages;
  const sysIdx = messages.findIndex((m) => m.role === "system");
  if (sysIdx < 0) {
    return [{ role: "system", content: prologue }, ...messages];
  }
  const sys = messages[sysIdx];
  if (!sys) return messages;
  // loadPrompt already expands the selected humanizer; never prepend it again.
  if (sys.content.includes("Anti-AI-slop rules")) return messages;
  if (sys.content.includes("_humanizer.md")) {
    const out: LlmMessage[] = messages.slice();
    out[sysIdx] = { role: "system", content: `${prologue}\n\n---\n\n${sys.content}` };
    return out;
  }
  return messages;
}

/** How long the fallback serves alone after the primary fails on availability. */
const BREAKER_MS = 10 * 60_000;
/** Longest a Retry-After may hold the breaker open. */
const BREAKER_MAX_MS = 2 * 60 * 60_000;
/** Primary route (provider + base URL) -> epoch ms until which it is skipped. */
const breakerUntil = new Map<string, number>();

export function _resetLlmBreakerForTests(): void {
  breakerUntil.clear();
}

/**
 * The primary could not serve the call at all: unreachable, rate-limited, out
 * of credit, or refusing the key. A fallback provider can serve these; a bad
 * request, an unknown model or a truncated answer would fail the same there.
 */
export function isAvailabilityFailure(err: unknown): boolean {
  if (err instanceof LlmTimeoutError || err instanceof LlmNetworkError) return true;
  if (!(err instanceof LlmError) || err.status === undefined) return false;
  return [401, 402, 403, 429].includes(err.status) || err.status >= 500;
}

interface Route {
  provider: OneShotConfig["llmProvider"];
  model: string;
  key: string;
  baseUrl?: string;
  /** `llmReasoningEffort`, on the primary route only; read by the openrouter and proxy dispatch. */
  reasoningEffort?: LlmReasoningEffort;
}

function routeName(route: Pick<Route, "provider" | "baseUrl">): string {
  return route.baseUrl ? `${route.provider} ${route.baseUrl}` : route.provider;
}

function requireKey(provider: OneShotConfig["llmProvider"]): string {
  const key = llmApiKey(provider);
  if (!key) throw new LlmError(`No ${LLM_KEY_ENV[provider]} set. Run: oneshot-gtm config llm`);
  return key;
}

export async function complete(input: LlmCompleteInput): Promise<LlmCompleteOutput> {
  const cfg = loadConfig();
  const model = input.model?.trim() || cfg.llmModel;
  const primary: Route = {
    provider: cfg.llmProvider,
    model,
    key: requireKey(cfg.llmProvider),
    baseUrl: cfg.llmProvider === "proxy" ? proxyBaseUrl(cfg.llmBaseUrl) : undefined,
    reasoningEffort: llmReasoningEffortOf(cfg),
  };
  // A fallback without its own key is no fallback: the primary's error stands.
  const fallbackCfg =
    cfg.llmFallback?.model?.trim() &&
    cfg.llmFallback.provider !== cfg.llmProvider &&
    llmApiKey(cfg.llmFallback.provider)
      ? cfg.llmFallback
      : null;

  const expanded: LlmCompleteInput = { ...input, messages: injectHumanizer(input.messages) };

  // `??` treats 0 as "supplied", and 0 (or a negative value) would abort every
  // attempt before it reaches the provider. Only clamp when a value was
  // actually given: leaving timeoutMs unset must keep meaning "no timeout".
  const timeoutMs =
    input.timeoutMs === undefined ? undefined : Math.max(MIN_TIMEOUT_MS, input.timeoutMs);
  const maxAttempts = Math.max(1, input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const run = (route: Route) => completeOnRoute(route, expanded, timeoutMs, maxAttempts);

  if (!fallbackCfg || input.noFallback) return run(primary);
  const fallback = (): Route => ({
    provider: fallbackCfg.provider,
    model: fallbackCfg.model.trim(),
    key: requireKey(fallbackCfg.provider),
    baseUrl: fallbackCfg.provider === "proxy" ? proxyBaseUrl(cfg.llmBaseUrl) : undefined,
    reasoningEffort: llmReasoningEffortOf(cfg),
  });
  const name = routeName(primary);
  const seen = breakerUntil.get(name);
  const skipUntil = seen ?? 0;
  if (Date.now() < skipUntil) {
    const to = fallback();
    logEvent("llm.fallback", {
      from: primary.provider,
      to: to.provider,
      reason: "breaker",
      status: null,
      breaker_until: new Date(skipUntil).toISOString(),
    });
    return run(to);
  }
  try {
    const out = await run(primary);
    // A call that failed while this one ran may have opened a new breaker: keep it.
    if (breakerUntil.get(name) === seen) breakerUntil.delete(name);
    return out;
  } catch (err) {
    // An opted-out timeout leaves the breaker alone: one timeout is weaker evidence than
    // the full retry run that opens it, and callers on the default policy still open it.
    if (!isAvailabilityFailure(err) || endsOnTimeout(input, err)) throw err;
    const primarySpentUsd = err instanceof LlmError ? (err.spentUsd ?? 0) : 0;
    const status = err instanceof LlmError ? (err.status ?? null) : null;
    const retryAfterMs = err instanceof LlmError ? (err.retryAfterMs ?? 0) : 0;
    const opened = Date.now() + Math.min(Math.max(BREAKER_MS, retryAfterMs), BREAKER_MAX_MS);
    // Keep a longer cooldown another call already set (a Retry-After).
    const until = Math.max(breakerUntil.get(name) ?? 0, opened);
    breakerUntil.set(name, until);
    const to = fallback();
    logEvent(
      "llm.fallback",
      {
        from: primary.provider,
        to: to.provider,
        reason: (err as Error).constructor.name,
        status,
        breaker_until: new Date(until).toISOString(),
      },
      "warn",
    );
    try {
      return plusCost(await run(to), primarySpentUsd);
    } catch (fallbackErr) {
      if (fallbackErr instanceof LlmError && primarySpentUsd > 0)
        fallbackErr.spentUsd = (fallbackErr.spentUsd ?? 0) + primarySpentUsd;
      throw fallbackErr;
    }
  }
}

/** A caller with someone waiting opted out of repeating a timed-out request. */
function endsOnTimeout(input: LlmCompleteInput, err: unknown): boolean {
  return input.retryTimeouts === false && err instanceof LlmTimeoutError;
}

/** The retry loop for one provider and model. */
async function completeOnRoute(
  route: Route,
  expanded: LlmCompleteInput,
  timeoutMs: number | undefined,
  maxAttempts: number,
): Promise<LlmCompleteOutput> {
  const { provider, model } = route;
  const startedAt = Date.now();
  logEvent("llm.start", {
    provider,
    model,
    message_count: expanded.messages.length,
    max_tokens: expanded.maxTokens ?? null,
    max_attempts: maxAttempts,
    timeout_ms: timeoutMs ?? null,
  });

  // Keep success logging outside the retry block: a logging failure must not
  // discard a paid completion and resend the prompt.
  let result: LlmCompleteOutput | undefined;
  let attempts = 0;
  let spentUsd = 0;

  for (let attempt = 1; ; attempt++) {
    try {
      expanded.onAttempt?.();
      result = plusCost(await dispatch(route, expanded, timeoutMs), spentUsd);
      attempts = attempt;
      break;
    } catch (err) {
      if (err instanceof LlmError && err.spentUsd) spentUsd += err.spentUsd;
      const status = err instanceof LlmError ? (err.status ?? null) : null;
      const retryAfterMs = err instanceof LlmError ? err.retryAfterMs : undefined;
      // Reject Retry-After above the wait budget only if another retry is
      // possible. Preserve the original error for terminal statuses or an
      // exhausted attempt count.
      const overRetryBudget =
        attempt < maxAttempts &&
        isRetryableLlmError(err) &&
        retryAfterMs !== undefined &&
        retryAfterMs > MAX_RETRY_AFTER_MS;
      const ctx = {
        provider,
        model,
        duration_ms: Date.now() - startedAt,
        error_class: (err as Error).constructor.name,
        message_120: ((err as Error).message ?? "").slice(0, 120),
        status,
        attempt,
        max_attempts: maxAttempts,
      };
      if (
        attempt < maxAttempts &&
        isRetryableLlmError(err) &&
        !overRetryBudget &&
        !endsOnTimeout(expanded, err)
      ) {
        const delayMs = backoffDelayMs(attempt, retryAfterMs);
        logEvent("llm.retry", { ...ctx, delay_ms: delayMs }, "warn");
        await sleep(delayMs);
        continue;
      }
      if (overRetryBudget) {
        logEvent("llm.error", { ...ctx, retry_after_ms: retryAfterMs }, "error");
        const tooLong = new LlmError(
          `${provider} asked us to wait ${Math.round((retryAfterMs as number) / 1000)}s (Retry-After), ` +
            `longer than the ${MAX_RETRY_AFTER_MS / 1000}s retry budget — giving up instead of ` +
            `burning attempts on a guaranteed-failing retry.`,
          status ?? undefined,
          retryAfterMs,
        );
        tooLong.spentUsd = spentUsd || undefined;
        throw tooLong;
      }
      logEvent("llm.error", ctx, "error");
      if (err instanceof LlmError) err.spentUsd = spentUsd || undefined;
      throw err;
    }
  }

  logEvent("llm.done", {
    provider,
    model,
    duration_ms: Date.now() - startedAt,
    response_chars: result.content.length,
    attempts,
  });
  return result;
}

/** The proxy origin without a trailing slash or `/v1`; the request paths add `/v1/...`. */
export function proxyBaseUrl(raw: string | undefined): string {
  const base = llmProxyOrigin(raw);
  if (!base)
    throw new LlmError("No llmBaseUrl set for the proxy provider. Run: oneshot-gtm config llm");
  const problem = llmProxyOriginProblem(base);
  if (problem) throw new LlmError(`llmBaseUrl ${problem}`);
  return base;
}

/**
 * Which API a proxy model speaks. CLIProxyAPI and similar proxies serve Claude
 * models on the Anthropic messages API, which keeps the Claude sampling and
 * effort rules; every other model goes to the OpenAI chat API.
 */
export function proxyShape(model: string): "anthropic" | "openai" {
  return model.startsWith("claude-") ? "anthropic" : "openai";
}

function dispatch(
  route: Route,
  input: LlmCompleteInput,
  timeoutMs: number | undefined,
): Promise<LlmCompleteOutput> {
  const { provider, model, key } = route;
  switch (provider) {
    case "openrouter": {
      const args: OpenAIArgs = {
        key,
        model,
        baseUrl: "https://openrouter.ai/api/v1",
        provider: "openrouter",
        input,
        timeoutMs,
        extraHeaders: {
          "HTTP-Referer": "https://github.com/oneshot-agent/oneshot-gtm",
          "X-Title": "oneshot-gtm",
        },
      };
      if (route.reasoningEffort) return completeAtEffort(args, route.reasoningEffort);
      // OpenRouter counts reasoning against max_tokens. Disable it for callers'
      // small JSON budgets. Models that require reasoning reject that switch
      // with a 400; use low effort plus extra tokens so maxTokens remains an
      // answer budget. Cache the requirement and seed known families to avoid
      // repeating the initial rejection.
      if (mandatoryReasoningModels.has(model) || seededMandatory(model)) {
        return completeWithMandatoryReasoning(args);
      }
      return openaiCompatibleComplete({ ...args, disableReasoning: true }).catch((err: unknown) => {
        if (isMandatoryReasoningRejection(err)) {
          mandatoryReasoningModels.add(model);
          return completeWithMandatoryReasoning(args);
        }
        throw err;
      });
    }
    case "openai":
      return openaiCompatibleComplete({
        key,
        model,
        baseUrl: "https://api.openai.com/v1",
        provider: "openai",
        input,
        timeoutMs,
      });
    case "anthropic":
      return anthropicComplete({ key, model, input, timeoutMs });
    case "proxy": {
      const baseUrl = route.baseUrl ?? proxyBaseUrl(undefined);
      const effort = route.reasoningEffort;
      const refusalKey = `proxy\n${baseUrl}\n${model}\n${effort}`;
      if (proxyShape(model) === "anthropic") {
        const claude: AnthropicArgs = { key, model, input, timeoutMs, baseUrl, provider: "proxy" };
        if (!effort || !anthropicTakesEffort(model)) return anthropicComplete(claude);
        return withEffortOrToday(
          refusalKey,
          () => anthropicComplete({ ...claude, reasoningEffort: effort }),
          () => anthropicComplete(claude),
        );
      }
      const chat: OpenAIArgs = {
        key,
        model,
        baseUrl: `${baseUrl}/v1`,
        provider: "proxy",
        input,
        timeoutMs,
      };
      if (!effort) return openaiCompatibleComplete(chat);
      return withEffortOrToday(
        refusalKey,
        () =>
          openaiCompatibleComplete({
            ...chat,
            openaiReasoningEffort: effort,
            extraMaxTokens: REASONING_ALLOWANCE_TOKENS[effort],
          }),
        () => openaiCompatibleComplete(chat),
      );
    }
  }
}

/**
 * Reasoning headroom per effort on top of maxTokens: Gemini 4 Neon reasons
 * 2,000 to 5,000+ tokens before a 500-token draft. Unused tokens are not billed.
 */
export const REASONING_ALLOWANCE_TOKENS: Readonly<Record<LlmReasoningEffort, number>> = {
  low: 8192,
  medium: 16384,
  high: 32768,
  xhigh: 49152,
};

/** Extra tokens for a reasoning-mandatory model with no effort chosen: the `low` allowance. */
export const MANDATORY_REASONING_ALLOWANCE_TOKENS = REASONING_ALLOWANCE_TOKENS.low;
/** Every reasoning-mandatory model on OpenRouter accepts `low`; not all accept `minimal`. */
export const MANDATORY_REASONING_EFFORT = "low";

/** Below this reasoning share of max_tokens the answer overflowed, which more room won't fix. */
const REASONING_BOUND_SHARE = 0.9;
/** The retry's whole max_tokens never goes past this: 65,536 is a common output ceiling. */
export const REASONING_RETRY_MAX_TOKENS = 65536;

/**
 * Cache mandatory-reasoning models discovered from provider 400s and seed known
 * families to avoid that first rejection. Unlisted models are still detected;
 * seeds that later allow reasoning to be disabled only waste token headroom.
 */
const mandatoryReasoningModels = new Set<string>();
// anthropic/claude-sonnet-5.5 answers `enabled: false` with a 400 ("Reasoning
// is mandatory for this endpoint and cannot be disabled"), checked live.
const MANDATORY_REASONING_SEED = [
  /^google\/gemini-3\.[5-9]-flash/,
  /^openai\/gpt-5/,
  /^anthropic\/claude-sonnet-5\.5/,
];
function seededMandatory(model: string): boolean {
  return MANDATORY_REASONING_SEED.some((re) => re.test(model));
}

/**
 * The mandatory path: lowest effort plus the allowance. A model that rejects
 * the `effort` parameter too (a second 400 about reasoning) is called with no
 * reasoning parameter at all, but still with the raised budget, which is the
 * half of the fix that actually matters.
 */
function completeWithMandatoryReasoning(args: OpenAIArgs): Promise<LlmCompleteOutput> {
  const raised = { ...args, extraMaxTokens: MANDATORY_REASONING_ALLOWANCE_TOKENS };
  return openaiCompatibleComplete({ ...raised, reasoningEffort: MANDATORY_REASONING_EFFORT }).catch(
    (err: unknown) => {
      if (isMandatoryReasoningRejection(err)) return openaiCompatibleComplete(raised);
      throw err;
    },
  );
}

/** Model + chosen effort -> the effort that model answered at; null is no effort parameter. */
const settledEffort = new Map<string, string | null>();

/**
 * The workspace's effort, for every OpenRouter model. A 400 about reasoning or
 * effort steps down to `low`, then to no reasoning parameter, each keeping the
 * chosen effort's allowance. The step that answered is remembered per model.
 */
async function completeAtEffort(
  args: OpenAIArgs,
  effort: LlmReasoningEffort,
): Promise<LlmCompleteOutput> {
  const raised = { ...args, extraMaxTokens: REASONING_ALLOWANCE_TOKENS[effort] };
  const key = `${args.model}\n${effort}`;
  const settled = settledEffort.get(key);
  const efforts =
    settled === undefined
      ? [...new Set([effort, MANDATORY_REASONING_EFFORT])]
      : settled
        ? [settled]
        : [];
  for (const reasoningEffort of efforts) {
    try {
      const out = await openaiCompatibleComplete({ ...raised, reasoningEffort });
      settledEffort.set(key, reasoningEffort);
      return out;
    } catch (err) {
      if (!isEffortRejection(err)) throw err;
    }
  }
  const out = await openaiCompatibleComplete(raised);
  settledEffort.set(key, null);
  return out;
}

/** Proxy endpoint + model + effort that drew a 400: today's request from then on. */
const effortRefused = new Set<string>();

/** The proxy's effort step: a 400 about reasoning or effort falls back to today's request. */
async function withEffortOrToday(
  key: string,
  atEffort: () => Promise<LlmCompleteOutput>,
  today: () => Promise<LlmCompleteOutput>,
): Promise<LlmCompleteOutput> {
  if (effortRefused.has(key)) return today();
  try {
    return await atEffort();
  } catch (err) {
    if (!isEffortRejection(err)) throw err;
    effortRefused.add(key);
    return today();
  }
}

function isEffortRejection(err: unknown): boolean {
  return err instanceof LlmError && err.status === 400 && /reasoning|effort/i.test(err.message);
}

/** A 400 whose body talks about reasoning: the model cannot have it switched off. */
function isMandatoryReasoningRejection(err: unknown): boolean {
  return err instanceof LlmError && err.status === 400 && /reasoning/i.test(err.message);
}

/**
 * One POST under a single abort budget covering the body read too. A provider
 * that accepts the connection and then stalls mid-stream is the same failure as
 * one that never answers. Non-2xx becomes an LlmError carrying status and
 * Retry-After so the retry loop can classify and pace it.
 */
async function postJson(args: {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  provider: string;
  timeoutMs: number | undefined;
}): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = args.timeoutMs ? setTimeout(() => controller.abort(), args.timeoutMs) : undefined;
  const timedOut = () =>
    new LlmTimeoutError(`${args.provider} request timed out after ${args.timeoutMs}ms`);
  try {
    let res: Response;
    try {
      res = await fetch(args.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...args.headers },
        body: JSON.stringify(args.body),
        signal: controller.signal,
        // A redirect would carry x-api-key to another origin: fail on the 3xx instead.
        redirect: "manual",
      });
    } catch (err) {
      // No response at all: either our own abort or a transport failure. These
      // are the only two shapes a retry can fix.
      if (controller.signal.aborted) throw timedOut();
      throw new LlmNetworkError(`${args.provider} request failed: ${(err as Error).message}`);
    }

    if (!res.ok) {
      // The status is known, so the status decides. A 401 that happens to time
      // out while we read its body is still a 401, and retrying it three times
      // just burns the budget on the same rejected key.
      let text = "";
      try {
        text = await res.text();
      } catch {
        text = "<error body unreadable>";
      }
      throw new LlmError(
        `${args.provider} ${res.status}: ${text.slice(0, 400)}`,
        res.status,
        parseRetryAfter(res.headers.get("retry-after"), Date.now()),
      );
    }

    try {
      const parsed: unknown = await res.json();
      // A 2xx body that parses to JSON `null` (or any non-object shape) is the
      // same "nothing usable" case as a body that never arrives. Both provider
      // paths immediately do `data.choices` / `data.content`, so an
      // unclassified null here used to surface as a bare TypeError at the call
      // site instead of a named, retry-classified error.
      if (parsed === null || typeof parsed !== "object") {
        throw new LlmError(
          `${args.provider} returned a 2xx response with a non-object JSON body (${JSON.stringify(parsed)})`,
        );
      }
      return parsed as Record<string, unknown>;
    } catch (err) {
      if (err instanceof LlmError) throw err;
      // A 2xx whose body never arrives or is not JSON leaves us with nothing
      // usable, so this one genuinely is worth another attempt.
      if (controller.signal.aborted) throw timedOut();
      throw new LlmNetworkError(
        `${args.provider} response body could not be read: ${(err as Error).message}`,
      );
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface OpenAIArgs {
  key: string;
  model: string;
  baseUrl: string;
  provider: string;
  input: LlmCompleteInput;
  timeoutMs: number | undefined;
  extraHeaders?: Record<string, string>;
  /** Send OpenRouter's `reasoning: { enabled: false }`: see the openrouter dispatch. */
  disableReasoning?: boolean;
  /**
   * Send OpenRouter's `reasoning: { effort }` instead: for models whose
   * reasoning cannot be switched off. Mutually exclusive with disableReasoning.
   */
  reasoningEffort?: string;
  /** Send the OpenAI chat API's top-level `reasoning_effort`: the proxy's form. */
  openaiReasoningEffort?: string;
  /**
   * Extra completion budget on top of the caller's `maxTokens`. A reasoning-
   * mandatory model spends its thinking inside `max_tokens`, so the caller's
   * "tokens of answer I want" has to be topped up or the answer never starts.
   */
  extraMaxTokens?: number;
  reasoningRetried?: boolean;
}

/** The doubled allowance for the one retry a reasoning-bound cut-off gets, or undefined. */
function reasoningRetryAllowance(
  args: OpenAIArgs,
  maxTokens: number,
  reasoningTokens: number | undefined,
): number | undefined {
  const extra = args.extraMaxTokens ?? 0;
  if (args.reasoningRetried || extra <= 0 || !reasoningTokens) return undefined;
  if (reasoningTokens < maxTokens * REASONING_BOUND_SHARE) return undefined;
  const doubled = Math.min(extra * 2, REASONING_RETRY_MAX_TOKENS - (maxTokens - extra));
  return doubled > extra ? doubled : undefined;
}

function plusCost(out: LlmCompleteOutput, spentUsd: number): LlmCompleteOutput {
  return spentUsd > 0 && out.costUsd !== undefined
    ? { ...out, costUsd: out.costUsd + spentUsd }
    : out;
}

function usableCost(cost: unknown): number | undefined {
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

async function openaiCompatibleComplete(args: OpenAIArgs): Promise<LlmCompleteOutput> {
  const maxTokens = (args.input.maxTokens ?? 1024) + (args.extraMaxTokens ?? 0);
  const data = (await postJson({
    url: `${args.baseUrl}/chat/completions`,
    headers: { Authorization: `Bearer ${args.key}`, ...args.extraHeaders },
    body: {
      model: args.model,
      messages: args.input.messages,
      temperature: args.input.temperature ?? 0.7,
      max_tokens: maxTokens,
      // OpenRouter only. The OpenAI API rejects unknown parameters.
      ...(args.disableReasoning
        ? { reasoning: { enabled: false } }
        : args.reasoningEffort
          ? { reasoning: { effort: args.reasoningEffort } }
          : {}),
      ...(args.openaiReasoningEffort ? { reasoning_effort: args.openaiReasoningEffort } : {}),
    },
    provider: args.provider,
    timeoutMs: args.timeoutMs,
  })) as {
    choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
    error?: { message?: string; code?: number };
    usage?: {
      cost?: number;
      prompt_tokens?: number;
      completion_tokens?: number;
      completion_tokens_details?: { reasoning_tokens?: number };
    };
  };

  // OpenRouter answers upstream faults with 200 and an error envelope instead of
  // choices. Naming it here keeps the failure a terminal LlmError: reaching for
  // data.choices[0] on it would throw a bare TypeError, which reads as weather.
  if (data.error) {
    const code = data.error.code === undefined ? "" : ` (code ${data.error.code})`;
    // Pass numeric codes through as status so retry logic can classify them (429/5xx).
    // Non-numeric or absent codes stay terminal.
    const status = typeof data.error.code === "number" ? data.error.code : undefined;
    throw new LlmError(
      `${args.provider} returned an error envelope${code}: ${data.error.message ?? "no message"}`,
      status,
    );
  }

  const choice = data.choices?.[0];
  if (!choice) throw new LlmError(`${args.provider} returned no choices`);

  // A response cut off at max_tokens is unusable: every caller parses JSON out
  // of it, and truncated JSON silently degrades to an empty object four layers
  // up (empty subject/body on a draft). Fail loudly at the source instead.
  if (choice.finish_reason === "length" && !args.input.allowTruncation) {
    const reasoningTokens = data.usage?.completion_tokens_details?.reasoning_tokens;
    const retryAllowance = reasoningRetryAllowance(args, maxTokens, reasoningTokens);
    if (retryAllowance !== undefined) {
      args.input.onAttempt?.();
      const first = usableCost(data.usage?.cost) ?? 0;
      try {
        return plusCost(
          await openaiCompatibleComplete({
            ...args,
            extraMaxTokens: retryAllowance,
            reasoningRetried: true,
          }),
          first,
        );
      } catch (err) {
        if (err instanceof LlmError && first > 0) err.spentUsd = (err.spentUsd ?? 0) + first;
        throw err;
      }
    }
    const truncated = new LlmTruncatedError(
      truncationMessage({
        provider: args.provider,
        model: args.model,
        maxTokens,
        completionTokens: data.usage?.completion_tokens,
        reasoningTokens,
      }),
    );
    truncated.spentUsd = usableCost(data.usage?.cost);
    throw truncated;
  }

  // A refusal, or a tool-call/reasoning-only message, carries no text. That is a
  // real answer from the provider, not a transport hiccup: repeating the prompt
  // buys the same reply at twice the price, so name the signal and stop.
  const content = choice.message?.content;
  if (typeof content !== "string") {
    throw new LlmError(
      `${args.provider} returned a message with no text content (finish_reason=${choice.finish_reason ?? "none"})`,
    );
  }

  const costUsd = usableCost(data.usage?.cost);
  return {
    content,
    provider: args.provider,
    model: args.model,
    ...(costUsd === undefined ? {} : { costUsd }),
    inputTokens: data.usage?.prompt_tokens,
    outputTokens: data.usage?.completion_tokens,
  };
}

interface AnthropicArgs {
  key: string;
  model: string;
  input: LlmCompleteInput;
  timeoutMs: number | undefined;
  /** Origin of an Anthropic-shaped server other than api.anthropic.com. */
  baseUrl?: string;
  /** Provider name for errors and the result; default `anthropic`. */
  provider?: string;
  /** `llmReasoningEffort` in place of `low`, for a model `anthropicEffort` sets an effort on. */
  reasoningEffort?: LlmReasoningEffort;
}

/**
 * Models that answer a non-default `temperature` (or top_p/top_k) with a 400.
 * Sonnet 4.6 and older accept sampling params; these do not.
 */
const ANTHROPIC_NO_SAMPLING = /^claude-(sonnet-5|opus-5|opus-4-[78]|haiku-5|fable|mythos)/;

/**
 * claude-sonnet-5-5 always thinks (adaptive, effort `high` by default) and
 * rejects `thinking: { type: "disabled" }`, and its thinking is spent inside
 * max_tokens. Sonnet 4.6 did not think, so callers size maxTokens for the
 * answer alone. Low effort keeps thinking short or skipped, and the same
 * allowance the OpenRouter path adds keeps maxTokens an answer budget.
 * Through the proxy, `llmReasoningEffort` replaces `low` and its allowance;
 * the `anthropic` provider and other Claude models are unchanged.
 */
function anthropicEffort(
  model: string,
  chosen?: LlmReasoningEffort,
): {
  extra: { output_config?: { effort: string } };
  extraMaxTokens: number;
} {
  if (!anthropicTakesEffort(model)) return { extra: {}, extraMaxTokens: 0 };
  return chosen
    ? {
        extra: { output_config: { effort: chosen } },
        extraMaxTokens: REASONING_ALLOWANCE_TOKENS[chosen],
      }
    : {
        extra: { output_config: { effort: MANDATORY_REASONING_EFFORT } },
        extraMaxTokens: MANDATORY_REASONING_ALLOWANCE_TOKENS,
      };
}

function anthropicTakesEffort(model: string): boolean {
  return model.startsWith("claude-sonnet-5-5");
}

async function anthropicComplete(args: AnthropicArgs): Promise<LlmCompleteOutput> {
  const system = args.input.messages.find((m) => m.role === "system")?.content;
  const messages = args.input.messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role, content: m.content }));
  const effort = anthropicEffort(args.model, args.reasoningEffort);
  const maxTokens = (args.input.maxTokens ?? 1024) + effort.extraMaxTokens;
  const provider = args.provider ?? "anthropic";

  const data = (await postJson({
    url: `${args.baseUrl ?? "https://api.anthropic.com"}/v1/messages`,
    headers: { "x-api-key": args.key, "anthropic-version": "2023-06-01" },
    body: {
      model: args.model,
      max_tokens: maxTokens,
      ...(ANTHROPIC_NO_SAMPLING.test(args.model)
        ? {}
        : { temperature: args.input.temperature ?? 0.7 }),
      ...effort.extra,
      ...(system ? { system } : {}),
      messages,
    },
    provider,
    timeoutMs: args.timeoutMs,
  })) as {
    content?: Array<{ type: string; text?: string }>;
    stop_reason?: string;
    stop_details?: { category?: string | null } | null;
    usage?: { input_tokens?: number; output_tokens?: number };
  };

  // A safety decline is an HTTP 200 with no usable answer. Naming it keeps the
  // caller from parsing an empty or partial reply, and a retry gets the same no.
  if (data.stop_reason === "refusal") {
    throw new LlmError(
      `${provider} declined the request (stop_reason=refusal, category=${data.stop_details?.category ?? "none"})`,
    );
  }

  // No reasoning retry: Messages usage does not count thinking tokens apart.
  if (data.stop_reason === "max_tokens" && !args.input.allowTruncation) {
    throw new LlmTruncatedError(
      truncationMessage({
        provider,
        model: args.model,
        maxTokens,
        completionTokens: data.usage?.output_tokens,
      }),
    );
  }

  // Same as the OpenAI path: an absent content array is a provider signal
  // (refusal, filtered output), not something a second attempt recovers.
  if (!Array.isArray(data.content)) {
    throw new LlmError(
      `${provider} returned no content blocks (stop_reason=${data.stop_reason ?? "none"})`,
    );
  }

  // Read by type: a response can carry `thinking` blocks ahead of the text.
  const text = data.content
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("");
  return {
    content: text,
    provider,
    model: args.model,
    inputTokens: data.usage?.input_tokens,
    outputTokens: data.usage?.output_tokens,
  };
}
