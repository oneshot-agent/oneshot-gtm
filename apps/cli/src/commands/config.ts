import {
  callsOf,
  getLedger,
  dailySpendStatus,
  DEFAULT_LINKEDIN_INVITE_TIMEOUT_DAYS,
  MAX_CALL_STEP_DAYS,
  LLM_KEY_ENV,
  LLM_PROVIDERS,
  llmApiKey,
  loadConfig,
  saveConfig,
  withConfigLock,
  saveSecrets,
  secretsPath,
  isSlackWebhookUrl,
  oneshotEnvReady,
  type OneShotConfig,
} from "@oneshot-gtm/core";
import { listLlmModels } from "@oneshot-gtm/doctor";
import {
  TRIGGERS,
  checkReadiness,
  connectLinkedInWithCookie,
  finishLinkedInLogin,
  linkedinCookie,
  linkedinLoginState,
  linkedinSessionState,
  newLinkedInLoginLink,
  startLinkedInLogin,
  type LinkedInLoginStart,
} from "@oneshot-gtm/find";
import {
  CALL_TECHNIQUES,
  callTechniqueLabel,
  isCallScriptStyle,
  isCallTechnique,
  withXEngine,
  type CallTechnique,
  type XEngine,
} from "@oneshot-gtm/shared-types";
import prompts from "prompts";
import { complete, loadPrompt, tryParseJsonObject } from "@oneshot-gtm/intel";
import { loadVoiceCorpus, voiceCorpusPrompt } from "./_voice-corpus.ts";
import { isHttpUrl } from "./init.ts";
import { c, header, note, ok } from "../output.ts";

type LlmProviderName = OneShotConfig["llmProvider"];

const PROVIDER_TITLES: Record<LlmProviderName, string> = {
  openrouter: "OpenRouter",
  openai: "OpenAI",
  anthropic: "Anthropic",
  proxy: "Your own proxy (CLIProxyAPI or similar)",
};

/** How long `config llm` waits for the proxy's model list. */
const MODEL_LIST_TIMEOUT_MS = 5_000;
const OTHER_MODEL = "\u0000other";

export interface ConfigLlmOptions {
  provider?: string;
  model?: string;
  baseUrl?: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  /** False from `--no-fallback`. */
  fallback?: boolean;
}

function parseProvider(value: string, flag: string): LlmProviderName {
  const v = value.trim().toLowerCase();
  if ((LLM_PROVIDERS as readonly string[]).includes(v)) return v as LlmProviderName;
  throw new Error(`${flag} must be one of ${LLM_PROVIDERS.join(", ")}`);
}

/**
 * `config llm`: the provider, its model, the proxy's address and key when the
 * provider is `proxy`, and an optional fallback. A flag answers its question;
 * with any flag given, only what is still missing is asked.
 */
export async function configLlm(opts: ConfigLlmOptions = {}): Promise<void> {
  header("Configure LLM provider");
  const cfg = loadConfig();
  const flagged =
    opts.provider !== undefined ||
    opts.model !== undefined ||
    opts.baseUrl !== undefined ||
    opts.fallbackProvider !== undefined ||
    opts.fallbackModel !== undefined ||
    opts.fallback === false;
  const ask = async <T>(q: Omit<prompts.PromptObject, "name">): Promise<T> =>
    (await prompts({ ...q, name: "v" }, { onCancel: () => process.exit(0) }))["v"] as T;

  let baseUrl = cfg.llmBaseUrl;
  let proxySetUp = false;
  const secrets: Record<string, string> = {};
  const proxyKey = () => secrets["LLM_PROXY_API_KEY"] ?? llmApiKey("proxy") ?? "";
  const setUpProxy = async (): Promise<void> => {
    proxySetUp = true;
    if (opts.baseUrl !== undefined) {
      if (!isHttpUrl(opts.baseUrl))
        throw new Error("--base-url must be an http:// or https:// URL with no query or fragment");
      baseUrl = opts.baseUrl.trim();
    } else if (!flagged || !baseUrl) {
      baseUrl = (
        await ask<string>({
          type: "text",
          message: "Proxy address, e.g. http://127.0.0.1:8317",
          initial: baseUrl ?? "",
          validate: (v: string) => (isHttpUrl(v) ? true : "an http:// or https:// URL"),
        })
      ).trim();
    }
    if (flagged && llmApiKey("proxy")) return;
    const saved = !!llmApiKey("proxy");
    const key = await ask<string | undefined>({
      type: "password",
      message: `LLM_PROXY_API_KEY (${saved ? "empty = keep the saved one" : "a key from the proxy's config"})`,
    });
    if (key?.trim()) secrets["LLM_PROXY_API_KEY"] = key.trim();
  };
  const askModel = async (provider: LlmProviderName, initial: string): Promise<string> => {
    if (provider === "proxy" && baseUrl) {
      const listed = await listLlmModels(baseUrl, proxyKey(), MODEL_LIST_TIMEOUT_MS);
      if (listed.ok && listed.models.length > 0) {
        const picked = await ask<string>({
          type: "select",
          message: `Model on the proxy (${listed.models.length} listed)`,
          choices: [
            ...listed.models.map((m) => ({ title: m, value: m })),
            { title: "Other (type it)", value: OTHER_MODEL },
          ],
          initial: Math.max(0, listed.models.indexOf(initial)),
        });
        if (picked !== OTHER_MODEL) return picked;
      } else if (!listed.ok) {
        note(c.dim(`could not list the proxy's models: ${listed.message}`));
      }
    }
    return (
      await ask<string>({
        type: "text",
        message: `Model name for ${provider}`,
        initial,
        validate: (v: string) => (v.trim() ? true : "required"),
      })
    ).trim();
  };

  const provider =
    opts.provider !== undefined
      ? parseProvider(opts.provider, "--provider")
      : await ask<LlmProviderName>({
          type: "select",
          message: "Provider",
          choices: LLM_PROVIDERS.map((p) => ({ title: PROVIDER_TITLES[p], value: p })),
          initial: Math.max(0, LLM_PROVIDERS.indexOf(cfg.llmProvider)),
        });
  if (provider === "proxy") await setUpProxy();
  const model =
    opts.model?.trim() ||
    (await askModel(provider, provider === cfg.llmProvider ? cfg.llmModel : ""));

  let fallback = cfg.llmFallback ?? null;
  if (opts.fallback === false) {
    fallback = null;
  } else if (opts.fallbackProvider !== undefined) {
    const fp = parseProvider(opts.fallbackProvider, "--fallback-provider");
    if (fp === provider) throw new Error("--fallback-provider must differ from the main provider");
    if (fp === "proxy" && provider !== "proxy") await setUpProxy();
    fallback = {
      provider: fp,
      model:
        opts.fallbackModel?.trim() ||
        (await askModel(fp, fp === fallback?.provider ? fallback.model : "")),
    };
  } else if (opts.fallbackModel !== undefined) {
    if (!fallback) throw new Error("--fallback-model needs --fallback-provider");
    if (!opts.fallbackModel.trim()) throw new Error("--fallback-model is blank");
    fallback = { ...fallback, model: opts.fallbackModel.trim() };
  } else if (!flagged) {
    const others = LLM_PROVIDERS.filter((p) => p !== provider);
    const fp = await ask<LlmProviderName | "">({
      type: "select",
      message: "Fallback when the main provider is down (optional)",
      choices: [
        { title: "None", value: "" },
        ...others.map((p) => ({ title: PROVIDER_TITLES[p], value: p })),
      ],
      initial: fallback ? Math.max(0, others.indexOf(fallback.provider) + 1) : 0,
    });
    if (!fp) {
      fallback = null;
    } else {
      if (fp === "proxy") await setUpProxy();
      fallback = {
        provider: fp,
        model: await askModel(fp, fp === fallback?.provider ? fallback.model : ""),
      };
    }
  }
  if (fallback?.provider === provider)
    throw new Error(
      `the saved fallback is also ${provider}: pass --fallback-provider with another one, or --no-fallback`,
    );
  // A saved proxy fallback is never set up above, but an explicit --base-url still applies to it.
  if (opts.baseUrl !== undefined && !proxySetUp) {
    if (provider !== "proxy" && fallback?.provider !== "proxy")
      throw new Error("--base-url is only used when the provider or the fallback is proxy");
    await setUpProxy();
  }

  const { llmFallback: _old, ...rest } = cfg;
  void _old;
  if (Object.keys(secrets).length > 0) saveSecrets(secrets);
  saveConfig({
    ...rest,
    llmProvider: provider,
    llmModel: model,
    ...(baseUrl ? { llmBaseUrl: baseUrl } : {}),
    ...(fallback ? { llmFallback: fallback } : {}),
  });
  ok(
    `provider=${c.cyan(provider)} model=${c.cyan(model)}${provider === "proxy" ? ` base=${c.cyan(baseUrl ?? "")}` : ""}`,
  );
  if (fallback) {
    ok(`fallback=${c.cyan(fallback.provider)} model=${c.cyan(fallback.model)}`);
    if (fallback.provider !== "proxy" && !llmApiKey(fallback.provider))
      note(
        c.yellow(
          `${LLM_KEY_ENV[fallback.provider]} is not set, so the fallback is never used. Run: oneshot-gtm config keys`,
        ),
      );
  }
}

export async function configFounder(): Promise<void> {
  header("Configure founder profile");
  const cfg = loadConfig();
  const answers = await prompts(
    [
      { type: "text", name: "founderName", message: "Your name", initial: cfg.founderName ?? "" },
      {
        type: "text",
        name: "founderEmail",
        message: "Your email (lead capture on generated pages — not the reply address)",
        initial: cfg.founderEmail ?? "",
      },
      {
        type: "text",
        name: "productOneLiner",
        message: "Product one-liner",
        initial: cfg.productOneLiner ?? "",
      },
      // Optional: press enter to skip. Mirrors the `init` wizard + /setup page.
      {
        type: "text",
        name: "icpOneLiner",
        message: "ICP one-liner — who you sell to (blank = no filtering)",
        initial: cfg.icpOneLiner ?? "",
      },
      {
        type: "text",
        name: "productDomain",
        message: "Signature domain — bare domain under your name in emails (blank = none)",
        initial: cfg.productDomain ?? "",
      },
      {
        type: "text",
        name: "sendingDomain",
        message: "Sending domain — the domain your wallet owns (blank = SDK default)",
        initial: cfg.sendingDomain ?? "",
      },
      {
        type: "text",
        name: "founderCredentials",
        message: "Founder background — prior roles/companies that build trust (optional)",
        initial: cfg.founderCredentials ?? "",
      },
      {
        type: "text",
        name: "productPortfolio",
        message: "Products you've shipped — comma-separated (optional)",
        initial: cfg.productPortfolio ?? "",
      },
      {
        type: "text",
        name: "partners",
        message: "Notable partners / customers — brand names that open doors (optional)",
        initial: cfg.partners ?? "",
      },
      {
        type: "text",
        name: "founderCohort",
        message:
          "Your own accelerator batch, e.g. yc-w23 — ONLY if you actually did one; blank is the right answer for most founders (optional)",
        initial: cfg.founderCohort ?? "",
      },
      {
        type: "text",
        name: "founderAdmission",
        message:
          "One true concession — what you'd rather not say but is true, e.g. 'two people, no enterprise logos yet' (optional)",
        initial: cfg.founderAdmission ?? "",
      },
    ],
    { onCancel: () => process.exit(0) },
  );
  saveConfig({
    ...cfg,
    founderName: (answers["founderName"] ?? cfg.founderName) || null,
    founderEmail: (answers["founderEmail"] ?? cfg.founderEmail) || null,
    productOneLiner: (answers["productOneLiner"] ?? cfg.productOneLiner) || null,
    productDomain: (answers["productDomain"] ?? cfg.productDomain) || null,
    sendingDomain: (answers["sendingDomain"] ?? cfg.sendingDomain) || null,
    icpOneLiner: (answers["icpOneLiner"] ?? cfg.icpOneLiner) || null,
    founderCredentials: (answers["founderCredentials"] ?? cfg.founderCredentials) || null,
    productPortfolio: (answers["productPortfolio"] ?? cfg.productPortfolio) || null,
    partners: (answers["partners"] ?? cfg.partners) || null,
    founderCohort: (answers["founderCohort"] ?? cfg.founderCohort) || null,
    founderAdmission: (answers["founderAdmission"] ?? cfg.founderAdmission) || null,
  });
  ok("Saved.");
}

export async function configTelemetry(state: "on" | "off"): Promise<void> {
  const cfg = loadConfig();
  saveConfig({ ...cfg, telemetryEnabled: state === "on" });
  ok(`telemetry ${state === "on" ? c.green("enabled") : c.dim("disabled")}`);
}

/**
 * Show or set the Slack incoming-webhook URL (reply/bounce/daily-summary
 * notifications, see slack-notify.ts). Blank input clears it. The feature is
 * off whenever this is unset, mirroring `config x-engine`'s show-then-set shape.
 */
export async function configSlackWebhook(url?: string): Promise<void> {
  header("Slack notifications");
  const cfg = loadConfig();
  if (url === undefined) {
    note(
      cfg.slackWebhookUrl
        ? `webhook: ${c.cyan(cfg.slackWebhookUrl)}`
        : `webhook: ${c.dim("not set — reply/bounce/daily-summary notifications are off")}`,
    );
    note(c.dim("set with: oneshot-gtm config slack-webhook <url>"));
    note(c.dim("clear with: oneshot-gtm config slack-webhook ''"));
    return;
  }
  const trimmed = url.trim();
  if (trimmed.length > 0 && !isSlackWebhookUrl(trimmed)) {
    throw new Error(
      "not a Slack incoming-webhook URL — expected https://hooks.slack.com/services/…",
    );
  }
  saveConfig({ ...cfg, slackWebhookUrl: trimmed.length > 0 ? trimmed : null });
  ok(
    trimmed.length > 0
      ? `webhook saved: ${c.cyan(trimmed)}`
      : "webhook cleared — notifications off",
  );
}

/**
 * Show or set the install-wide daily USD spend ceiling (issue #481). No
 * argument prints the current ceiling + today's spend; `off` clears it back
 * to unlimited (the historical default); any other value must parse as a
 * positive number.
 */
export async function configSpendCeiling(amountArg?: string): Promise<void> {
  header("Daily spend ceiling");
  const cfg = loadConfig();

  if (amountArg === undefined) {
    const status = dailySpendStatus();
    if (cfg.dailySpendCeilingUsd == null) {
      note("unlimited (no ceiling set)");
    } else {
      note(
        `$${status.effectiveUsd.toFixed(2)} / $${cfg.dailySpendCeilingUsd.toFixed(2)} spent today${status.ceilingReached ? c.dim(" — ceiling reached, automated paths halted") : ""}`,
      );
    }
    note(c.dim(`set with: oneshot-gtm config spend-ceiling <amount|off>`));
    return;
  }

  if (amountArg === "off") {
    withConfigLock(() => saveConfig({ ...loadConfig(), dailySpendCeilingUsd: null }));
    ok("daily spend ceiling cleared — unlimited");
    return;
  }

  // Number(), not Number.parseFloat(): parseFloat parses a numeric PREFIX
  // and ignores trailing garbage (e.g. "2usd" -> 2), silently persisting a
  // ceiling the user didn't type. Number() requires the whole string to be
  // numeric, so "2usd" -> NaN and falls into the rejection below.
  const amount = Number(amountArg);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`invalid amount '${amountArg}' — pass a positive number of USD, or 'off'`);
  }
  withConfigLock(() => saveConfig({ ...loadConfig(), dailySpendCeilingUsd: amount }));
  ok(`daily spend ceiling set to $${amount.toFixed(2)}`);
}

/**
 * Show or set `finderWalletFloorUsd`: no finder starts while the wallet holds
 * less. `off` clears it; anything but a positive number is refused.
 */
export async function configFinderWalletFloor(amountArg?: string): Promise<void> {
  header("Finder wallet floor");
  const cfg = loadConfig();
  if (amountArg === undefined) {
    note(
      cfg.finderWalletFloorUsd == null
        ? "off (finders run at any balance)"
        : `finders pause under $${cfg.finderWalletFloorUsd.toFixed(2)}`,
    );
    note(c.dim(`set with: oneshot-gtm config finder-wallet-floor <amount|off>`));
    return;
  }
  if (amountArg === "off") {
    withConfigLock(() => saveConfig({ ...loadConfig(), finderWalletFloorUsd: null }));
    ok("finder wallet floor cleared");
    return;
  }
  const amount = Number(amountArg);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`invalid amount '${amountArg}' — pass a positive number of USD, or 'off'`);
  }
  withConfigLock(() => saveConfig({ ...loadConfig(), finderWalletFloorUsd: amount }));
  ok(`finders pause under $${amount.toFixed(2)}`);
}

/**
 * Show or set `linkedin.invitesPerDay`: this workspace's share of the LinkedIn
 * account's daily invite cap. `off` clears it (only the account cap applies);
 * 0 pauses this workspace's invites. Must be a whole number; anything else is
 * refused rather than saved.
 */
export async function configLinkedInInvites(valueArg?: string): Promise<void> {
  header("LinkedIn invites per day");
  const cfg = loadConfig();
  const current = cfg.linkedin?.invitesPerDay;

  if (valueArg === undefined) {
    note(
      current === undefined
        ? "no workspace share (only the LinkedIn account's daily cap applies)"
        : current === 0
          ? "paused: this workspace sends no invites"
          : `${current} per UTC day for this workspace, within the account's daily cap`,
    );
    note(c.dim("set with: oneshot-gtm config linkedin-invites <count|off>"));
    return;
  }

  if (valueArg === "off") {
    const { invitesPerDay: _removed, ...rest } = cfg.linkedin ?? {};
    saveConfig({ ...cfg, linkedin: rest });
    ok("workspace invite share cleared — only the account cap applies");
    return;
  }

  // Number(), not parseInt: "12abc" must not save as 12.
  const count = Number(valueArg);
  if (valueArg.trim() === "" || !Number.isInteger(count) || count < 0) {
    throw new Error(
      `invalid count '${valueArg}' — pass a whole number (0 pauses invites), or 'off'`,
    );
  }
  saveConfig({ ...cfg, linkedin: { ...cfg.linkedin, invitesPerDay: count } });
  ok(
    count === 0
      ? "LinkedIn invites paused for this workspace; set a count or 'off' to resume"
      : `this workspace may send ${count} LinkedIn invites per UTC day (the account cap still applies)`,
  );
}

/**
 * Show or set `linkedin.inviteTimeoutDays`: days an unaccepted invite waits
 * before it is withdrawn and its cadence ends. `off` clears it (the default
 * applies). Must be a positive integer; anything else is refused.
 */
export async function configLinkedInInviteTimeout(valueArg?: string): Promise<void> {
  header("LinkedIn invite timeout");
  const cfg = loadConfig();
  const current = cfg.linkedin?.inviteTimeoutDays;

  if (valueArg === undefined) {
    note(
      current === undefined
        ? `${DEFAULT_LINKEDIN_INVITE_TIMEOUT_DAYS} days (the default) before an unaccepted invite is withdrawn`
        : `${current} days before an unaccepted invite is withdrawn`,
    );
    note(c.dim("set with: oneshot-gtm config linkedin-invite-timeout <days|off>"));
    return;
  }

  if (valueArg === "off") {
    const { inviteTimeoutDays: _removed, ...rest } = cfg.linkedin ?? {};
    saveConfig({ ...cfg, linkedin: rest });
    ok(
      `invite timeout cleared — the default of ${DEFAULT_LINKEDIN_INVITE_TIMEOUT_DAYS} days applies`,
    );
    return;
  }

  // Number(), not parseInt: "14abc" must not save as 14.
  const days = Number(valueArg);
  if (!Number.isInteger(days) || days <= 0) {
    throw new Error(`invalid days '${valueArg}' — pass a positive whole number, or 'off'`);
  }
  saveConfig({ ...cfg, linkedin: { ...cfg.linkedin, inviteTimeoutDays: days } });
  ok(`an invite not accepted after ${days} days is withdrawn and its cadence ends`);
}

/**
 * Show or set `linkedin.inviteExpiryDays`: days a continuation invite may stay
 * due and unsent before its cadence is completed without it. `off` clears it
 * (the invite waits as long as it takes). Must be a positive integer.
 */
export async function configLinkedInInviteExpiry(valueArg?: string): Promise<void> {
  header("LinkedIn invite expiry");
  const cfg = loadConfig();
  const current = cfg.linkedin?.inviteExpiryDays;

  if (valueArg === undefined) {
    note(
      current === undefined
        ? "off: a due connection request waits until it is sent"
        : `a connection request still unsent ${current} days after it fell due ends its cadence`,
    );
    note(c.dim("set with: oneshot-gtm config linkedin-invite-expiry <days|off>"));
    return;
  }

  if (valueArg === "off") {
    const { inviteExpiryDays: _removed, ...rest } = cfg.linkedin ?? {};
    saveConfig({ ...cfg, linkedin: rest });
    ok("invite expiry off — a due connection request waits until it is sent");
    return;
  }

  // Number(), not parseInt: "14abc" must not save as 14.
  const days = Number(valueArg);
  if (!Number.isInteger(days) || days <= 0) {
    throw new Error(`invalid days '${valueArg}' — pass a positive whole number, or 'off'`);
  }
  saveConfig({ ...cfg, linkedin: { ...cfg.linkedin, inviteExpiryDays: days } });
  ok(`a connection request still unsent ${days} days after it fell due ends its cadence`);
}

/**
 * A whole-number argument, `min` to `max`; `fallback` when it was left out.
 * Decimal digits only, so "3abc", "1e3", "0x10" and "2.0" are refused rather
 * than saved as numbers, and a value past a safe integer is refused too.
 */
function whole(
  raw: string | undefined,
  min: number,
  what: string,
  fallback?: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (raw === undefined && fallback !== undefined) return fallback;
  const digits = raw?.trim() ?? "";
  const n = Number(digits);
  if (!/^\d+$/.test(digits) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(
      `invalid ${what} '${raw ?? ""}' — pass a whole number, ${min} or more${max < Number.MAX_SAFE_INTEGER ? ` and ${max} at most` : ""}`,
    );
  }
  return n;
}

const RECORD_TEXT: Record<string, string> = {
  ask: "recorded only once you press Record, after they agree",
  always: "recorded from your answer (get permission before dialing)",
  false: "not recorded (no transcript, no suggested outcome)",
};

/**
 * Show or set the dialler (`calls`); off by default. Subcommands: `on|off`,
 * `first email|call` (the first touch of a row that has a phone),
 * `step <position> [delay] [hold]` (position counts the first email as 1),
 * `step off`, `window <HH:MM-HH:MM> [weekdays|every-day]`, `record ask|always|off`, `minutes <1-60>`.
 * Anything but whole numbers is refused rather than saved.
 */
export async function configCalls(action?: string, args: string[] = []): Promise<void> {
  header("Calls");
  const cfg = loadConfig();
  const current = cfg.calls ?? { enabled: false };

  if (action === undefined) {
    const calls = callsOf(cfg);
    note(calls.enabled ? "on: the Calls page is shown" : "off: no call step, no Calls page");
    note(
      calls.cadenceStep
        ? `call step at position ${calls.cadenceStep.position} of new email cadences, ${calls.cadenceStep.delayDays} days after the touch before it; skipped after ${calls.cadenceStep.holdDays} days unlogged`
        : "no call step in cadences (the Calls page only)",
    );
    note(
      calls.firstTouch === "call"
        ? "first touch: a call for a row with a phone, the intro email for the rest"
        : "first touch: the intro email (a row can be moved to a call by hand)",
    );
    note(
      `call window ${calls.window.start}–${calls.window.end} their time, ${calls.window.weekdays ? "weekdays" : "every day"}`,
    );
    note(
      calls.scriptStyle === "split"
        ? `script style: randomized across ${calls.scriptArms.join(", ")}`
        : `script style: ${calls.scriptStyle} (${callTechniqueLabel(calls.scriptStyle)})`,
    );
    note(
      !calls.bridge
        ? "bridged calls off: Call opens a tel: link"
        : !oneshotEnvReady()
          ? "Call opens a tel: link until you connect a OneShot wallet and verify your phone in Setup → Calls."
          : !calls.enabled
            ? `bridged calls set up but inactive while calls are off; ${RECORD_TEXT[String(calls.bridge.record)]}`
            : `OneShot rings each verified member's phone. Others get a tel: link. Calls last up to ${calls.bridge.maxMinutes} minutes and are ${RECORD_TEXT[String(calls.bridge.record)]}`,
    );
    note(
      c.dim(
        "set with: oneshot-gtm config calls <on|off> | first <email|call> | step <position> [delay] [hold] | step off | window <09:00-17:00> [weekdays|every-day] | script <split|dos|pbo|context|value|question|callout> | arms <t1,t2,...> | record <ask|always|off> | minutes <1-60>",
      ),
    );
    return;
  }

  if (action === "on" || action === "off") {
    saveConfig({ ...cfg, calls: { ...current, enabled: action === "on" } });
    ok(
      action === "on"
        ? "calls on for this workspace (a cadence already running keeps its plan)"
        : "calls off for this workspace",
    );
    return;
  }

  if (action === "first") {
    const value = args[0];
    if (value !== "email" && value !== "call")
      throw new Error(`invalid first touch '${value ?? ""}' — pass email or call`);
    saveConfig({ ...cfg, calls: { ...current, firstTouch: value } });
    ok(
      value === "email"
        ? "every row starts with the intro email; a row can still be moved to a call by hand"
        : current.enabled
          ? "a row with a phone starts as a first call on the Calls page; the rest start with the intro email"
          : "saved: a row with a phone will start as a first call. Calls are off, so nothing changes until you run: oneshot-gtm config calls on",
    );
    return;
  }

  if (action === "step") {
    if (args[0] === "off") {
      saveConfig({ ...cfg, calls: { ...current, cadenceStep: null } });
      ok("no call step in new cadences — the Calls page only");
      return;
    }
    const position = whole(args[0], 2, "position");
    const delayDays = whole(args[1], 0, "delay", 3, MAX_CALL_STEP_DAYS);
    const holdDays = whole(
      args[2],
      1,
      "hold",
      current.cadenceStep?.holdDays ?? 3,
      MAX_CALL_STEP_DAYS,
    );
    saveConfig({ ...cfg, calls: { ...current, cadenceStep: { position, delayDays, holdDays } } });
    ok(
      `new email cadences get a call at position ${position}, ${delayDays} days after the touch before it; skipped after ${holdDays} days unlogged`,
    );
    return;
  }

  if (action === "window") {
    const m = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(args[0] ?? "");
    const days = args[1];
    if (!m || `${m[1]}:${m[2]}` >= `${m[3]}:${m[4]}`) {
      throw new Error(`invalid window '${args[0] ?? ""}' — pass HH:MM-HH:MM, the start first`);
    }
    if (days !== undefined && days !== "weekdays" && days !== "every-day") {
      throw new Error(`invalid days '${days}' — pass weekdays or every-day`);
    }
    const window = {
      start: `${m[1]}:${m[2]}`,
      end: `${m[3]}:${m[4]}`,
      weekdays: days === undefined ? (current.window?.weekdays ?? true) : days === "weekdays",
    };
    saveConfig({ ...cfg, calls: { ...current, window } });
    ok(
      `calls ${window.start}–${window.end} the prospect's time, ${window.weekdays ? "weekdays" : "every day"}`,
    );
    return;
  }

  if (action === "minutes") {
    const bridge = callsOf(cfg).bridge;
    if (!bridge) throw new Error("bridged calls are off for this workspace");
    const maxMinutes = whole(args[0], 1, "minutes", undefined, 60);
    saveConfig({ ...cfg, calls: { ...current, bridge: { ...bridge, maxMinutes } } });
    ok(`OneShot calls end after ${maxMinutes} minute${maxMinutes === 1 ? "" : "s"}`);
    return;
  }

  if (action === "record") {
    const value = args[0];
    if (value !== "ask" && value !== "always" && value !== "off")
      throw new Error(`invalid record '${value ?? ""}' — pass ask, always or off`);
    // The bridge as callsOf reads it: an unknown provider is off, and stays off.
    const bridge = callsOf(cfg).bridge;
    if (!bridge) throw new Error("bridged calls are off for this workspace");
    const record = value === "off" ? false : value;
    saveConfig({
      ...cfg,
      calls: { ...current, bridge: { ...bridge, record } },
    });
    ok(`bridged calls are ${RECORD_TEXT[String(record)]}`);
    return;
  }

  if (action === "script") {
    const value = args[0];
    if (!isCallScriptStyle(value)) {
      const names = ["split", ...CALL_TECHNIQUES.map((t) => t.id)].join(", ");
      throw new Error(`invalid script style '${value ?? ""}' — pass one of: ${names}`);
    }
    saveConfig({ ...cfg, calls: { ...current, scriptStyle: value } });
    ok(
      value === "split"
        ? `call scripts randomized per prospect across ${callsOf({ calls: { ...current, scriptStyle: value } }).scriptArms.join(", ")}`
        : `call scripts pinned to ${value} (${callTechniqueLabel(value)})`,
    );
    return;
  }

  if (action === "arms") {
    const tokens = args
      .flatMap((a) => a.split(","))
      .map((s) => s.trim())
      .filter(Boolean);
    const bad = tokens.filter((t) => !isCallTechnique(t));
    if (tokens.length === 0 || bad.length > 0) {
      const names = CALL_TECHNIQUES.map((t) => t.id).join(", ");
      throw new Error(
        bad.length > 0
          ? `unknown technique(s): ${bad.join(", ")} — valid: ${names}`
          : `pass comma-separated techniques from: ${names}`,
      );
    }
    const arms = [...new Set(tokens as CallTechnique[])];
    if (arms.length < 2) {
      throw new Error(
        "pass at least two techniques for split mode (or use `script <name>` to pin one)",
      );
    }
    saveConfig({ ...cfg, calls: { ...current, scriptArms: arms } });
    ok(`split call techniques: ${arms.join(", ")}`);
    return;
  }

  throw new Error(
    `unknown action '${action}' — pass on, off, first, step, window, script, arms, record or minutes`,
  );
}

const X_TRIGGER = "x-reposters";
const set = (k: string) => (process.env[k] ? c.green("set") : c.red("missing"));

/**
 * Show or switch the x-reposters data provider. Mirrors the /setup card:
 * switching drops the maxSpendPerRun/knobs overrides (via withXEngine) so the
 * new engine's defaults re-apply, and never flips the trigger's enablement.
 */
export async function configXEngine(engineArg?: string): Promise<void> {
  header("X data provider (x-reposters)");
  const ledger = getLedger();
  const spec = TRIGGERS.find((t) => t.name === X_TRIGGER);
  if (!spec) throw new Error(`trigger '${X_TRIGGER}' is not registered`);
  const stored = ledger.getTrigger(X_TRIGGER);
  let config: Record<string, unknown> = { ...spec.defaultConfig };
  if (stored?.config_json) {
    try {
      config = JSON.parse(stored.config_json) as Record<string, unknown>;
    } catch {
      note(c.dim("stored config is unparseable — treating as defaults"));
    }
  }
  const current: XEngine =
    config["engine"] === "twitterapiio"
      ? "twitterapiio"
      : config["engine"] === "xdataapi"
        ? "xdataapi"
        : "xapi";

  if (!engineArg) {
    note(`engine: ${c.cyan(current)} · trigger ${stored?.enabled ? "enabled" : "disabled"}`);
    note(
      `  X API (first-party):  X_API_KEY ${set("X_API_KEY")} · X_API_SECRET ${set("X_API_SECRET")} · X_ACCESS_TOKEN ${set("X_ACCESS_TOKEN")} · X_ACCESS_SECRET ${set("X_ACCESS_SECRET")}`,
    );
    note(`  xdataapi.io:          XDATAAPI_KEY ${set("XDATAAPI_KEY")}`);
    note(c.dim("  twitterapi.io:        stopped its API on 2026-12-19"));
    const ready = checkReadiness(spec, config);
    note(ready.ready ? c.green("ready") : `not ready — ${ready.reason}`);
    note(c.dim(`switch with: oneshot-gtm config x-engine <xapi|xdataapi>`));
    return;
  }

  if (engineArg !== "xapi" && engineArg !== "xdataapi" && engineArg !== "twitterapiio") {
    throw new Error(`unknown engine '${engineArg}' — use xapi or xdataapi`);
  }
  const next = engineArg as XEngine;
  if (next === current) {
    ok(`already on ${c.cyan(next)} — nothing to change`);
    return;
  }
  const merged = withXEngine(config, next);
  if (stored) {
    ledger.setTriggerConfig(X_TRIGGER, JSON.stringify(merged));
  } else {
    // Never silently enable an opt-in paid finder from a config write.
    ledger.upsertTrigger({ name: X_TRIGGER, configJson: JSON.stringify(merged), enabled: false });
  }
  ok(`engine: ${c.dim(current)} → ${c.cyan(next)}`);
  note(c.dim("maxSpendPerRun/knobs overrides reset — the new engine's defaults apply"));
  const ready = checkReadiness(spec, merged);
  note(ready.ready ? c.green("ready") : `not ready — ${ready.reason}`);
}

/**
 * `config linkedin-session`: connect the founder's LinkedIn session to a
 * OneShot browser profile so person research can read live profiles. With
 * `LINKEDIN_SESSION_COOKIE` set the cookie is imported into a fresh profile;
 * otherwise the platform opens a hosted browser on the login page behind a
 * single-use sign-in link, the founder signs in there (2FA included) and
 * presses Done on that page, which saves the session into the profile.
 * Either way the session is then verified.
 */
export async function configLinkedInSession(opts: { login?: boolean } = {}): Promise<void> {
  header("LinkedIn session (live profile reads)");
  note(`state: ${c.cyan(linkedinSessionState())}`);
  const ctx = { playName: "config", memo: "connect linkedin session" };
  const report = (r: {
    loggedIn: boolean;
    name: string | null;
    profileId: string;
    costUsd: number;
    reason?: string;
  }) => {
    if (r.loggedIn) {
      ok(
        `logged in as ${c.cyan(r.name ?? "(name not shown)")} · profile ${c.dim(r.profileId)} · $${r.costUsd.toFixed(3)}`,
      );
    } else {
      note(
        `not signed in — ${r.reason ?? "LinkedIn showed no signed-in member"}. Run this again to retry, or ${c.cyan("oneshot-gtm config linkedin-session --login")} to log in through a hosted browser instead. Profile ${c.dim(r.profileId)} · $${r.costUsd.toFixed(3)}`,
      );
    }
  };
  try {
    if (linkedinCookie() && !opts.login) {
      note(
        c.dim(
          "importing the stored li_at cookie into a fresh OneShot browser profile, then checking the feed… about a minute",
        ),
      );
      report(await connectLinkedInWithCookie(ctx));
      return;
    }
    note(c.dim("opening a hosted browser on the LinkedIn login page ($0.30 platform allowance)…"));
    const showLink = (link: LinkedInLoginStart) => {
      note(
        `Sign in to LinkedIn (2FA included) on this page, then press Done there:\n  ${c.cyan(link.setupUrl)}`,
      );
      note(
        c.dim(
          `the link opens once${link.setupUrlExpiresAt ? ` and stops opening at ${link.setupUrlExpiresAt}` : ""}${link.expiresAt ? `; the login closes at ${link.expiresAt}` : ""}`,
        ),
      );
    };
    showLink(await startLinkedInLogin(ctx));
    // The open login belongs to this profile; a rerun would start another
    // billed one, so stay here until it is done or given up.
    for (;;) {
      const { next } = await prompts({
        type: "select",
        name: "next",
        message: "Pressed Done on the sign-in page?",
        choices: [
          { title: "Yes — check the session", value: "done" },
          { title: "Not yet — ask me again", value: "wait" },
          { title: "Send me a new link (the old one stops working)", value: "link" },
          { title: "Give up this login", value: "abandon" },
        ],
        initial: 0,
      });
      if (next === "done") {
        const state = await linkedinLoginState(ctx);
        if (state.pending && state.completedAt) break;
        note(
          "OneShot has not seen Done yet — sign in on the page, press Done there, or ask for a new link",
        );
        continue;
      }
      if (next === "link") {
        note(c.dim("minting a new sign-in link…"));
        showLink(await newLinkedInLoginLink(ctx));
        continue;
      }
      if (next !== "wait") {
        note(
          "login abandoned — the hosted browser closes on its own; run this again to start a new one",
        );
        return;
      }
    }
    note(c.dim("checking the saved session's feed… about a minute"));
    report(await finishLinkedInLogin(ctx));
  } catch (err) {
    note(
      c.dim(
        "run this again; to skip the browser login, paste your li_at with `oneshot-gtm config keys` first",
      ),
    );
    throw new Error(`connect failed: ${(err as Error).message}`, { cause: err });
  }
}

const VOICE_CARD_MAX_CHARS = 1500;

/**
 * `config voice`: show, set, clear, or draft the founder's voice card. With
 * `--from`, the founder's own writing (local files) goes through the
 * `voice-derive` prompt on the configured LLM and the proposed card is
 * shown before it is saved; the /setup Voice card is where it is edited
 * afterwards. Nothing is saved without a yes.
 */
export async function configVoice(opts: {
  from?: string[];
  messages?: string[];
  guide?: string;
  show?: boolean;
  clear?: boolean;
  yes?: boolean;
}): Promise<void> {
  header("Founder voice");
  const cfg = loadConfig();
  if (opts.clear) {
    saveConfig({ ...cfg, founderVoice: null });
    ok("voice card cleared — drafts use the plain register");
    return;
  }
  const hasSources = (opts.from?.length ?? 0) + (opts.messages?.length ?? 0) > 0;
  if (!hasSources) {
    if (cfg.founderVoice?.trim()) {
      note(`card (${cfg.founderVoice.length} chars):\n${c.dim(cfg.founderVoice)}`);
    } else {
      note(c.dim("no voice card — drafts use the plain register"));
    }
    note(
      c.dim(
        "draft one from your writing: oneshot-gtm config voice --from <posts>... [--messages <sent messages>...] [--guide <file>]",
      ),
    );
    note(c.dim("edit it on /setup (Voice); clear with --clear"));
    return;
  }
  const corpus = loadVoiceCorpus(opts.from ?? [], {
    ...(opts.messages ? { messages: opts.messages } : {}),
    ...(opts.guide ? { guide: opts.guide } : {}),
  });
  const posts = corpus.items.filter((i) => i.kind === "post").length;
  const dms = corpus.items.filter((i) => i.kind === "dm").length;
  note(
    `read ${corpus.files} file${corpus.files === 1 ? "" : "s"} → ${posts} post${posts === 1 ? "" : "s"}, ${dms} approved message${dms === 1 ? "" : "s"}${corpus.guide ? ", plus your guide" : ""}`,
  );
  if (corpus.items.length === 0) {
    throw new Error(
      "nothing readable under those paths — point --from / --messages at .md or .txt files of your own writing",
    );
  }
  note(c.dim(`asking ${cfg.llmProvider}/${cfg.llmModel} for the card…`));
  const res = await complete({
    messages: [
      { role: "system", content: loadPrompt("voice-derive") },
      { role: "user", content: voiceCorpusPrompt(corpus) },
    ],
    temperature: 0.3,
    maxTokens: 1200,
  });
  const parsed = tryParseJsonObject<{ card?: unknown; thin?: unknown; notes?: unknown }>(
    res.content,
    {},
  );
  const card = typeof parsed.card === "string" ? parsed.card.trim() : "";
  if (!card) throw new Error("the model returned no card — try again, or write one on /setup");
  const thin = parsed.thin === true;
  const notes = Array.isArray(parsed.notes)
    ? parsed.notes.filter((n): n is string => typeof n === "string")
    : [];
  process.stdout.write(`\n${card}\n\n`);
  for (const n of notes) note(`note: ${n}`);
  if (card.length > VOICE_CARD_MAX_CHARS) {
    note(
      c.yellow(
        `card is ${card.length} chars; the drafts read the first ${VOICE_CARD_MAX_CHARS} — trim it on /setup`,
      ),
    );
  }
  if (thin && !opts.yes) {
    note(
      c.yellow(
        "the samples were thin; this card is a sketch. Pass --yes to save it anyway, or add more of your writing to --from.",
      ),
    );
    return;
  }
  const { save } = opts.yes
    ? { save: true }
    : await prompts({
        type: "confirm",
        name: "save",
        message: "Save this card? (edit it later on /setup)",
        initial: true,
      });
  if (!save) {
    note("not saved");
    return;
  }
  saveConfig({ ...loadConfig(), founderVoice: card });
  ok(`voice card saved (${card.length} chars) — every email draft now carries it`);
}

export async function configKeys(): Promise<void> {
  header("Configure API keys");
  note(`Keys are saved to ${c.cyan(secretsPath())} (chmod 600). Empty input = leave unchanged.\n`);
  const cfg = loadConfig();
  const llmEnvName = LLM_KEY_ENV[cfg.llmProvider];
  // The fallback's key is asked only while it is missing; it never serves without one.
  const fallback = cfg.llmFallback;
  const fallbackEnvName =
    fallback && fallback.provider !== cfg.llmProvider && !llmApiKey(fallback.provider)
      ? LLM_KEY_ENV[fallback.provider]
      : null;

  const answers = await prompts(
    [
      {
        type: "password",
        name: "llmKey",
        message: `${llmEnvName} (current provider: ${cfg.llmProvider})`,
      },
      {
        type: fallbackEnvName ? "password" : null,
        name: "fallbackKey",
        message: `${fallbackEnvName} (fallback provider: ${fallback?.provider})`,
      },
      {
        type: "select",
        name: "walletMode",
        message: "Update wallet keys?",
        choices: [
          { title: "CDP (Coinbase server wallet)", value: "cdp" },
          { title: "Raw private key", value: "private-key" },
          { title: "Skip", value: "skip" },
        ],
        initial: 2,
      },
      {
        type: (prev) => (prev === "cdp" ? "password" : null),
        name: "cdpId",
        message: "CDP_API_KEY_ID",
      },
      {
        type: (_, v) => (v["walletMode"] === "cdp" ? "password" : null),
        name: "cdpSecret",
        message: "CDP_API_KEY_SECRET",
      },
      {
        type: (_, v) => (v["walletMode"] === "cdp" ? "password" : null),
        name: "cdpWallet",
        message: "CDP_WALLET_SECRET",
      },
      {
        type: (_, v) => (v["walletMode"] === "private-key" ? "password" : null),
        name: "agentKey",
        message: "AGENT_PRIVATE_KEY",
      },
      {
        type: "select",
        name: "xMode",
        message: "Update X (Twitter) keys? (x-reposters finder)",
        choices: [
          { title: "X API (first-party) — 4 OAuth1 user-context keys", value: "xapi" },
          { title: "xdataapi.io — 1 key (third-party)", value: "xdataapi" },
          { title: "twitterapi.io — stopped its API on 2026-12-19", value: "twitterapiio" },
          { title: "Skip", value: "skip" },
        ],
        initial: 3,
      },
      {
        type: (_, v) => (v["xMode"] === "xapi" ? "password" : null),
        name: "xApiKey",
        message: "X_API_KEY",
      },
      {
        type: (_, v) => (v["xMode"] === "xapi" ? "password" : null),
        name: "xApiSecret",
        message: "X_API_SECRET",
      },
      {
        type: (_, v) => (v["xMode"] === "xapi" ? "password" : null),
        name: "xAccessToken",
        message: "X_ACCESS_TOKEN",
      },
      {
        type: (_, v) => (v["xMode"] === "xapi" ? "password" : null),
        name: "xAccessSecret",
        message: "X_ACCESS_SECRET",
      },
      {
        type: (_, v) => (v["xMode"] === "xdataapi" ? "password" : null),
        name: "xDataApiKey",
        message: "XDATAAPI_KEY (from xdataapi.io/dashboard)",
      },
      {
        type: (_, v) => (v["xMode"] === "twitterapiio" ? "password" : null),
        name: "twitterApiIoKey",
        message: "TWITTERAPI_IO_KEY",
      },
      {
        type: "password",
        name: "githubToken",
        message: "GITHUB_TOKEN (GitHub finders; classic token needs no scopes)",
      },
      {
        type: "password",
        name: "lumaSessionCookie",
        message: "LUMA_SESSION_COOKIE (optional; hosted-event guest lists)",
      },
      {
        type: "password",
        name: "linkedinSessionCookie",
        message:
          "LINKEDIN_SESSION_COOKIE (optional; live LinkedIn profile reads, your li_at cookie)",
      },
    ],
    { onCancel: () => process.exit(0) },
  );

  const updates: Record<string, string> = {};
  if (answers["llmKey"]) updates[llmEnvName] = answers["llmKey"] as string;
  if (fallbackEnvName && answers["fallbackKey"])
    updates[fallbackEnvName] = answers["fallbackKey"] as string;
  if (answers["cdpId"]) updates["CDP_API_KEY_ID"] = answers["cdpId"] as string;
  if (answers["cdpSecret"]) updates["CDP_API_KEY_SECRET"] = answers["cdpSecret"] as string;
  if (answers["cdpWallet"]) updates["CDP_WALLET_SECRET"] = answers["cdpWallet"] as string;
  if (answers["agentKey"]) updates["AGENT_PRIVATE_KEY"] = answers["agentKey"] as string;
  if (answers["xApiKey"]) updates["X_API_KEY"] = answers["xApiKey"] as string;
  if (answers["xApiSecret"]) updates["X_API_SECRET"] = answers["xApiSecret"] as string;
  if (answers["xAccessToken"]) updates["X_ACCESS_TOKEN"] = answers["xAccessToken"] as string;
  if (answers["xAccessSecret"]) updates["X_ACCESS_SECRET"] = answers["xAccessSecret"] as string;
  if (answers["xDataApiKey"]) updates["XDATAAPI_KEY"] = answers["xDataApiKey"] as string;
  if (answers["twitterApiIoKey"])
    updates["TWITTERAPI_IO_KEY"] = answers["twitterApiIoKey"] as string;
  if (answers["githubToken"]) updates["GITHUB_TOKEN"] = answers["githubToken"] as string;
  if (answers["lumaSessionCookie"])
    updates["LUMA_SESSION_COOKIE"] = answers["lumaSessionCookie"] as string;
  if (answers["linkedinSessionCookie"])
    updates["LINKEDIN_SESSION_COOKIE"] = answers["linkedinSessionCookie"] as string;

  if (Object.keys(updates).length === 0) {
    note("No changes.");
    return;
  }
  saveSecrets(updates);
  ok(`Saved ${Object.keys(updates).length} key(s) to ${c.dim(secretsPath())}`);
}
