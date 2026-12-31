import { useMemo, useState, type ReactNode } from "react";
import type { LinkedInReadsView, XEngine } from "@oneshot-gtm/shared-types";
import { api } from "../../api/client.ts";
import { Badge } from "../primitives/Badge.tsx";
import { Button } from "../primitives/Button.tsx";
import { Field, Input } from "../primitives/Field.tsx";
import {
  CDP_KEYS,
  hintFor,
  LLM_KEY,
  SECRET_LABELS,
  walletKeysInUse,
  X_OAUTH_KEYS,
  type SecretKey,
} from "./constants.ts";
import { LinkedInAccountPicker } from "./LinkedInAccountPicker.tsx";
import { LinkedInConnect } from "./LinkedInConnect.tsx";
import { SectionShell } from "./SectionShell.tsx";
import { useSectionDraft } from "./useSectionDraft.ts";
import { useSectionSave } from "./useSectionSave.ts";
import { useReportDirty, type SectionProps } from "./types.ts";

type Secrets = Record<SecretKey, string>;

/** The keys the saved provider and fallback read. */
function llmKeys(cfg: SectionProps["cfg"]): SecretKey[] {
  return [
    LLM_KEY[cfg.llmProvider],
    ...(cfg.llmFallback ? [LLM_KEY[cfg.llmFallback.provider]] : []),
  ];
}

/** The decisions engine reads OPENROUTER_API_KEY whatever the provider is. */
function decisionsEngine(cfg: SectionProps["cfg"]): boolean {
  return cfg.replyClassifier?.engine === "decisions" || cfg.offerJudge?.engine === "decisions";
}

export function llmKeyInUse(cfg: SectionProps["cfg"], k: SecretKey): boolean {
  return llmKeys(cfg).includes(k) || (k === "OPENROUTER_API_KEY" && decisionsEngine(cfg));
}

export function llmCaption(cfg: SectionProps["cfg"]): string {
  const read = [`the saved provider's key (${cfg.llmProvider})`];
  if (cfg.llmFallback) read.push(`the fallback's (${cfg.llmFallback.provider})`);
  if (decisionsEngine(cfg) && !llmKeys(cfg).includes("OPENROUTER_API_KEY"))
    read.push("OpenRouter's (decisions engine)");
  const list = read.length > 1 ? `${read.slice(0, -1).join(", ")} and ${read.at(-1)}` : read[0];
  return `Only ${list} ${read.length > 1 ? "are" : "is"} read.`;
}

/**
 * The badge next to a key. "in use" means the runtime reads THIS key today
 * (selected by the saved preferences AND present). A selected key that is
 * missing is "needed" when core can't run without it, "optional" otherwise:
 * never "in use", which read as a contradiction next to an empty field.
 */
function keyState(
  g: Pick<Group, "inUse" | "optional">,
  k: SecretKey,
  isSet: boolean,
): { label: string; tone: "receipt" | "spend" | "neutral" } {
  if (!g.inUse(k)) return { label: isSet ? "set · not in use" : "not in use", tone: "neutral" };
  if (isSet) return { label: "in use", tone: "receipt" };
  return g.optional ? { label: "optional", tone: "neutral" } : { label: "needed", tone: "spend" };
}

/** Every secret starts blank on screen. The server never echoes a value. */
const EMPTY: Secrets = Object.fromEntries(
  (Object.keys(SECRET_LABELS) as SecretKey[]).map((k) => [k, ""]),
) as Secrets;

interface GroupAction {
  label: string;
  pendingLabel: string;
  disabled: boolean;
  disabledTitle?: string;
  pending: boolean;
  onClick: () => void;
}

interface Group {
  title: string;
  caption?: string;
  keys: readonly SecretKey[];
  /** Keys the runtime routes through given the saved preferences (and what is set). */
  inUse: (k: SecretKey) => boolean;
  /**
   * Nothing core needs stops working without these (a finder, a channel, an
   * integration). A missing key is "optional", not "needed".
   */
  optional?: boolean;
  /** Extra hint for one key (e.g. the legacy-only refresh token). */
  keyHint?: Partial<Record<SecretKey, string>>;
  placeholder?: Partial<Record<SecretKey, string>>;
  /** One line of runtime state under the caption (a session's health, say). */
  status?: string;
  /** Side actions for the group (connect a session), rendered under the status line. */
  actions?: GroupAction[];
  /** One sentence under the actions while a multi-step action is in flight. */
  note?: ReactNode;
  /** An error from the last action, shown next to the buttons. */
  error?: string | null;
  /** A custom body in place of status/actions/note/error (the LinkedIn card). */
  body?: ReactNode;
}

/**
 * Every `type="password"` input on the page, in one place (issue #451 scope
 * item 4), except the LLM section's proxy key, which Load models needs
 * before a first save. Preferences stay in their own sections; this one posts only
 * `{ secrets }`. A blank field means "keep what's there": there is no
 * delete path for a secret from the web UI, same as before.
 */
export function CredentialsSection({
  cfg,
  sources,
  homeDir,
  isLegacyPool,
  xEngine,
  linkedinReads,
  onDirtyChange,
  onSmartleadKeySaved,
}: SectionProps & {
  homeDir: string;
  isLegacyPool: boolean;
  xEngine: XEngine;
  /** What live LinkedIn reads go through; null from a server that predates it. */
  linkedinReads: LinkedInReadsView | null;
  /** A new Smartlead key = a different workspace; the email section drops its loaded list. */
  onSmartleadKeySaved: () => void;
}) {
  const draft = useSectionDraft(EMPTY);
  const save = useSectionSave<Partial<Secrets>>({
    save: async (sent) => {
      const secrets: Partial<Secrets> = {};
      for (const [k, v] of Object.entries(sent) as [SecretKey, string][]) {
        if (v.trim().length > 0) secrets[k] = v.trim();
      }
      await api.setup({ secrets });
    },
    refetch: [["setup"]],
    // triggers: the X card's readiness line names a missing engine key.
    alsoInvalidate: [["doctor"], ["home"], ["triggers"]],
    onCommitted: (sent) => {
      draft.commit(sent);
      if (sent.SMARTLEAD_API_KEY?.trim()) onSmartleadKeySaved();
    },
  });
  useReportDirty("credentials", draft.dirty, onDirtyChange);

  // Connect LinkedIn: one card, one action at a time (LinkedInConnect.tsx).
  // The cookie field stays a secret input on this form, behind "advanced".
  const cookieSet = Boolean(sources.LINKEDIN_SESSION_COOKIE);
  const [linkedinAdvanced, setLinkedinAdvanced] = useState(cookieSet);

  const groups = useMemo<Group[]>(
    () => [
      {
        title: "LLM",
        caption: llmCaption(cfg),
        keys: ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "LLM_PROXY_API_KEY"],
        inUse: (k) => llmKeyInUse(cfg, k),
        placeholder: {
          OPENROUTER_API_KEY: "sk-or-...",
          OPENAI_API_KEY: "sk-...",
          ANTHROPIC_API_KEY: "sk-ant-...",
          LLM_PROXY_API_KEY: "from the proxy's api-keys",
        },
      },
      {
        title: "Wallet",
        caption:
          "AGENT_PRIVATE_KEY wins when set, otherwise the three CDP keys. The wallet mode only drives the CLI wizard.",
        keys: [...CDP_KEYS, "AGENT_PRIVATE_KEY"],
        inUse: (k) => walletKeysInUse(sources).includes(k),
        placeholder: { AGENT_PRIVATE_KEY: "0x..." },
      },
      {
        title: "Gmail",
        caption:
          "Google Cloud OAuth client, Gmail API on. Desktop type on loopback; Web application type from another machine (see Email setup). Needed for Connect Gmail account.",
        keys: ["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN"],
        inUse: (k) =>
          k === "GMAIL_REFRESH_TOKEN" ? isLegacyPool && cfg.emailProvider === "gmail" : true,
        optional: true,
        keyHint: {
          GMAIL_REFRESH_TOKEN:
            "Legacy single-identity mode only; a pool stores tokens per identity.",
        },
      },
      {
        title: "Smartlead",
        caption: "Smartlead → Settings → API.",
        keys: ["SMARTLEAD_API_KEY"],
        inUse: () => true,
        optional: true,
      },
      {
        title: "X / Twitter",
        caption: `Follows the engine saved on the x-reposters trigger: ${xEngine === "xapi" ? "X API" : xEngine === "xdataapi" ? "xdataapi.io" : "twitterapi.io (stopped 2026-12-19)"}.`,
        keys: [...X_OAUTH_KEYS, "XDATAAPI_KEY", "TWITTERAPI_IO_KEY"],
        inUse: (k) =>
          xEngine === "xapi"
            ? k !== "XDATAAPI_KEY" && k !== "TWITTERAPI_IO_KEY"
            : k === (xEngine === "xdataapi" ? "XDATAAPI_KEY" : "TWITTERAPI_IO_KEY"),
        optional: true,
      },
      {
        title: "Finder access",
        caption: "Richer GitHub and Luma discovery.",
        keys: ["GITHUB_TOKEN", "LUMA_SESSION_COOKIE"],
        inUse: () => true,
        optional: true,
      },
      {
        title: "LinkedIn",
        caption:
          linkedinReads?.via === "account"
            ? "Replies and live profile reads, as you, through one LinkedIn sign-in. Optional."
            : "Replies and live profile reads, as you. Two LinkedIn sign-ins behind one button; the profile session costs $0.30 per sign-in. Optional.",
        keys: linkedinAdvanced ? ["LINKEDIN_SESSION_COOKIE"] : [],
        inUse: () => true,
        optional: true,
        body: (
          <div className="flex flex-col gap-3">
            <LinkedInAccountPicker cfg={cfg} />
            <LinkedInConnect
              cfg={cfg}
              cookieSet={cookieSet}
              reads={linkedinReads}
              advancedOpen={linkedinAdvanced}
              onToggleAdvanced={() => setLinkedinAdvanced((v) => !v)}
            />
          </div>
        ),
      },
    ],
    [cfg, sources, isLegacyPool, xEngine, cookieSet, linkedinAdvanced, linkedinReads],
  );

  return (
    <SectionShell
      id="credentials"
      lede={`Every key and token. Saved to ${homeDir}/.env, chmod 600. Nothing leaves your machine; a blank field keeps the stored value.`}
      dirtyCount={draft.dirtyKeys.length}
      savedAt={save.savedAt}
      saving={save.isPending}
      onSubmit={() => save.run(draft.snapshot)}
      saveLabel="Save credentials"
    >
      <div className="flex flex-col gap-6">
        {groups.map((g) => (
          <fieldset key={g.title} className="flex flex-col gap-3 border-t border-ink-rule/60 pt-4">
            <legend className="ln-eyebrow float-left pr-2">{g.title}</legend>
            {g.caption && <p className="clear-both text-[12px] text-ink-faint">{g.caption}</p>}
            {g.body}
            {g.status && (
              <p className="clear-both font-mono text-[11px] text-ink-muted">{g.status}</p>
            )}
            {g.actions && (
              <div className="clear-both flex flex-wrap items-center gap-2">
                {g.actions.map((a) => (
                  <Button
                    key={a.label}
                    type="button"
                    variant="receipt"
                    size="sm"
                    disabled={a.disabled || a.pending}
                    onClick={a.onClick}
                    title={a.disabled ? a.disabledTitle : undefined}
                  >
                    {a.pending ? a.pendingLabel : a.label}
                  </Button>
                ))}
                {g.error && (
                  <span className="text-[12px] text-[color:var(--ink-blocked-2)]">{g.error}</span>
                )}
              </div>
            )}
            {g.note && <p className="clear-both text-[12px] text-ink-muted">{g.note}</p>}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {g.keys.map((k) => {
                const state = keyState(g, k, Boolean(sources[k]));
                const extra = g.keyHint?.[k];
                return (
                  <Field
                    key={k}
                    label={
                      <>
                        {SECRET_LABELS[k]}
                        <Badge tone={state.tone} className="ml-2 align-middle">
                          {state.label}
                        </Badge>
                      </>
                    }
                    hint={extra ? `${hintFor(sources[k])} ${extra}` : hintFor(sources[k])}
                  >
                    <Input
                      type="password"
                      placeholder={sources[k] ? "(unchanged)" : (g.placeholder?.[k] ?? "")}
                      value={draft.values[k]}
                      onChange={(e) => draft.set(k, e.target.value)}
                      autoComplete="new-password"
                      spellCheck={false}
                    />
                  </Field>
                );
              })}
            </div>
          </fieldset>
        ))}
      </div>
    </SectionShell>
  );
}
