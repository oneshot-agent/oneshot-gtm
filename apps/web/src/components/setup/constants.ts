import type { LlmProvider, SetupRequest } from "@oneshot-gtm/shared-types";

export type SecretKey = keyof NonNullable<SetupRequest["secrets"]>;
export type KeySource = "env" | "file" | null | undefined;

// A proxy has no default: its model comes from the list the proxy serves.
export const LLM_DEFAULTS: Record<string, string> = {
  openrouter: "anthropic/claude-sonnet-5.5",
  openai: "gpt-4o-mini",
  anthropic: "claude-sonnet-5-5",
  proxy: "",
};

export const LLM_KEY: Record<LlmProvider, SecretKey> = {
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  proxy: "LLM_PROXY_API_KEY",
};

export const LLM_PROVIDER_LABELS: Record<LlmProvider, string> = {
  openrouter: "OpenRouter",
  openai: "OpenAI",
  anthropic: "Anthropic",
  proxy: "Your own proxy (CLIProxyAPI or similar)",
};

export const SECRET_LABELS: Record<SecretKey, string> = {
  OPENROUTER_API_KEY: "OpenRouter API key",
  OPENAI_API_KEY: "OpenAI API key",
  ANTHROPIC_API_KEY: "Anthropic API key",
  LLM_PROXY_API_KEY: "Proxy key",
  CDP_API_KEY_ID: "CDP_API_KEY_ID",
  CDP_API_KEY_SECRET: "CDP_API_KEY_SECRET",
  CDP_WALLET_SECRET: "CDP_WALLET_SECRET",
  AGENT_PRIVATE_KEY: "AGENT_PRIVATE_KEY",
  GMAIL_CLIENT_ID: "GMAIL_CLIENT_ID",
  GMAIL_CLIENT_SECRET: "GMAIL_CLIENT_SECRET",
  GMAIL_REFRESH_TOKEN: "GMAIL_REFRESH_TOKEN",
  SMARTLEAD_API_KEY: "Smartlead API key",
  X_API_KEY: "X_API_KEY",
  X_API_SECRET: "X_API_SECRET",
  X_ACCESS_TOKEN: "X_ACCESS_TOKEN",
  X_ACCESS_SECRET: "X_ACCESS_SECRET",
  TWITTERAPI_IO_KEY: "twitterapi.io API key",
  XDATAAPI_KEY: "xdataapi.io API key",
  GITHUB_TOKEN: "GitHub token",
  LUMA_SESSION_COOKIE: "Luma session cookie",
  LINKEDIN_SESSION_COOKIE: "LinkedIn session cookie (li_at)",
};

export const X_OAUTH_KEYS = [
  "X_API_KEY",
  "X_API_SECRET",
  "X_ACCESS_TOKEN",
  "X_ACCESS_SECRET",
] as const;

export const CDP_KEYS = ["CDP_API_KEY_ID", "CDP_API_KEY_SECRET", "CDP_WALLET_SECRET"] as const;

/**
 * Which wallet keys the runtime actually uses. Core's initAgent ignores the
 * saved `walletMode`: AGENT_PRIVATE_KEY wins whenever it is set, else the CDP
 * trio. The mode only decides which keys the CLI wizards prompt for, so any
 * "in use" marker must be derived from what is set, not from the mode.
 */
export function walletKeysInUse(sources: Record<string, KeySource>): readonly SecretKey[] {
  return sources["AGENT_PRIVATE_KEY"] ? ["AGENT_PRIVATE_KEY"] : CDP_KEYS;
}

export function hintFor(source: KeySource): string {
  if (source === "env") return "From shell env. Blank keeps it.";
  if (source === "file") return "From this workspace's .env. Blank keeps it.";
  return "Not set.";
}

/** Human status of one secret for the preference sections' key line. */
export function keyStatus(source: KeySource): string {
  if (source === "env") return "from shell env";
  if (source === "file") return "from .env";
  return "not set";
}

/**
 * The page's sections in render order. `id` doubles as the anchor
 * (`/setup#credentials`) and the key in the page-level dirty registry.
 */
export const SECTIONS = [
  { id: "profile", eyebrow: "01 · Founder profile", label: "Founder profile" },
  { id: "icp", eyebrow: "02 · Ideal customer profile", label: "ICP" },
  { id: "audiences", eyebrow: "02.5 · Audiences", label: "Audiences" },
  { id: "countries", eyebrow: "02.6 · Countries", label: "Countries" },
  { id: "proof", eyebrow: "03 · Social proof", label: "Social proof" },
  { id: "brief", eyebrow: "04 · Product brief", label: "Product brief" },
  { id: "voice", eyebrow: "04.5 · Voice", label: "Voice" },
  { id: "linkedin-copy", eyebrow: "04.6 · LinkedIn copy", label: "LinkedIn copy" },
  { id: "llm", eyebrow: "05 · LLM provider", label: "LLM provider" },
  { id: "replies", eyebrow: "05.5 · Reply labels", label: "Reply labels" },
  { id: "offers", eyebrow: "05.6 · Offers", label: "Offers" },
  { id: "wallet", eyebrow: "06 · Wallet & spend", label: "Wallet & spend" },
  { id: "notifications", eyebrow: "06.5 · Notifications", label: "Notifications" },
  { id: "x", eyebrow: "07 · X / Twitter", label: "X / Twitter" },
  { id: "email", eyebrow: "08 · Email transport", label: "Email transport" },
  { id: "calendar", eyebrow: "08.5 · Calendar", label: "Calendar" },
  { id: "calls", eyebrow: "08.6 · Calls", label: "Calls" },
  { id: "review", eyebrow: "09 · Review queue & time zone", label: "Queue & time zone" },
  { id: "members", eyebrow: "09.5 · Members", label: "Members" },
  { id: "telemetry", eyebrow: "10 · Telemetry", label: "Telemetry" },
  { id: "credentials", eyebrow: "11 · Credentials", label: "Credentials" },
] as const;

export type SectionId = (typeof SECTIONS)[number]["id"];

export function sectionMeta(id: SectionId): (typeof SECTIONS)[number] {
  return SECTIONS.find((s) => s.id === id)!;
}
