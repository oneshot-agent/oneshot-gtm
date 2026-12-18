import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { trustedMailboxPrefillHost } from "@oneshot-gtm/shared-types";
import { configDir, loadConfig } from "./config.ts";
import { resolveIdentities } from "./identities.ts";
import { smartleadApiKey } from "./smartlead.ts";

export interface MailboxConnection {
  address: string;
  imap: { host: string; port: number; secure: boolean; user: string; pass: string };
  smtp: { host: string; port: number; secure: boolean; user: string; pass: string };
}

/** Non-secret host/port/user hints used to prefill the mailbox connect form. */
export interface MailboxConnectionDefaults {
  imap: { host: string; port: number; secure: boolean; user: string };
  smtp: { host: string; port: number; secure: boolean; user: string };
}

/** Return Smartlead identities configured in the active workspace. */
export function smartleadMailboxIdentities() {
  return resolveIdentities(loadConfig()).filter((i) => i.provider === "smartlead");
}

/**
 * The Smartlead account listing itself could not be read (network, an
 * HTTP error, a malformed reply). Says nothing about the mailbox's credentials.
 */
export class MailboxLookupError extends Error {}

/**
 * The Smartlead account row exists, but lacks usable direct IMAP/SMTP
 * credentials (e.g. Smartlead returned `password: null`) and no workspace
 * override is saved in `mailbox-connections.json`. Carries non-secret
 * host/port/user hints when Smartlead still returned them.
 */
export class MailboxCredentialsMissingError extends Error {
  readonly defaults: MailboxConnectionDefaults;
  constructor(message: string, defaults: MailboxConnectionDefaults) {
    super(message);
    this.name = "MailboxCredentialsMissingError";
    this.defaults = defaults;
  }
}

export function isMailboxCredentialsMissing(err: unknown): err is MailboxCredentialsMissingError {
  return err instanceof Error && err.name === "MailboxCredentialsMissingError";
}

/** Strip passwords from a resolved connection so only safe form defaults are stored. */
export function connectionDefaultsOf(connection: MailboxConnection): MailboxConnectionDefaults {
  return {
    imap: {
      host: connection.imap.host,
      port: connection.imap.port,
      secure: connection.imap.secure,
      user: connection.imap.user,
    },
    smtp: {
      host: connection.smtp.host,
      port: connection.smtp.port,
      secure: connection.smtp.secure,
      user: connection.smtp.user,
    },
  };
}

let cached: {
  workspace: string;
  apiKey: string;
  at: number;
  rows: Record<string, unknown>[];
} | null = null;

/** Normalize an unknown provider field to a trimmed string. */
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
/** Decode a provider's optional base64-encoded credential field. */
const decode = (v: unknown): string => (v ? Buffer.from(str(v), "base64").toString("utf8") : "");
/** Parse a valid TCP port from provider fields, falling back when absent or invalid. */
const validPort = (v: unknown, fallback: number): number => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
};

/** This module is deliberately not re-exported by the public core barrel. */
async function accounts(): Promise<Record<string, unknown>[]> {
  const apiKey = smartleadApiKey();
  if (!apiKey) throw new Error("Smartlead API key is missing. Reconnect Smartlead in Setup.");
  const workspace = configDir();
  if (
    cached?.workspace === workspace &&
    cached.apiKey === apiKey &&
    Date.now() - cached.at < 5 * 60_000
  )
    return cached.rows;
  const rows: Record<string, unknown>[] = [];
  for (let page = 0; page < 50; page++) {
    const query = new URLSearchParams({
      api_key: apiKey,
      limit: "100",
      offset: String(page * 100),
    });
    let response: Response;
    try {
      response = await fetch(`https://server.smartlead.ai/api/v1/email-accounts/?${query}`, {
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new MailboxLookupError("Could not reach Smartlead to resolve mailbox connections.");
    }
    if (!response.ok)
      throw new MailboxLookupError(
        `Smartlead connection lookup failed (HTTP ${response.status}). Reconnect in Setup.`,
      );
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new MailboxLookupError("Smartlead returned an invalid mailbox list.");
    }
    if (
      !Array.isArray(data) ||
      !data.every((row) => row !== null && typeof row === "object" && !Array.isArray(row))
    )
      throw new MailboxLookupError("Smartlead returned an invalid mailbox list.");
    rows.push(...data);
    if (data.length < 100) {
      cached = { workspace, apiKey, at: Date.now(), rows };
      return rows;
    }
  }
  throw new MailboxLookupError("Smartlead mailbox listing is incomplete.");
}

/** Clear the workspace-scoped Smartlead account cache. */
export function resetMailboxConnections(): void {
  cached = null;
}

/** Validate the required IMAP and SMTP connection fields. */
export function validateMailboxConnection(input: MailboxConnection): MailboxConnection {
  if (!input || typeof input.address !== "string") throw new Error("Mailbox address is required.");
  for (const transport of [input.imap, input.smtp]) {
    if (
      !transport ||
      !transport.host?.trim() ||
      !transport.user?.trim() ||
      !transport.pass ||
      !Number.isInteger(transport.port) ||
      transport.port < 1 ||
      transport.port > 65535 ||
      typeof transport.secure !== "boolean"
    ) {
      throw new Error("Both IMAP and SMTP need a host, port, username, password, and TLS mode.");
    }
  }
  return input;
}

/** Read manually configured mailbox connections for the active workspace. */
function overrides(): Record<string, MailboxConnection> {
  const path = join(configDir(), "mailbox-connections.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

/** Whether a valid local credential override exists for this identity (no network call). */
export function hasMailboxConnectionOverride(identityId: string, rawAddress?: string): boolean {
  try {
    const override = overrides()[identityId];
    if (!override) return false;
    if (rawAddress && override.address.toLowerCase() !== rawAddress.trim().toLowerCase())
      return false;
    validateMailboxConnection(override);
    return true;
  } catch {
    return false;
  }
}

/** Persist a verified mailbox connection with owner-only permissions. */
export function saveMailboxConnection(identityId: string, input: MailboxConnection): void {
  const identity = smartleadMailboxIdentities().find((i) => i.id === identityId);
  if (!identity?.address || identity.address.toLowerCase() !== input.address?.toLowerCase())
    throw new Error("Mailbox does not belong to this workspace identity.");
  const next = { ...overrides(), [identityId]: validateMailboxConnection(input) };
  const path = join(configDir(), "mailbox-connections.json");
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
  renameSync(temp, path);
  chmodSync(path, 0o600);
  resetMailboxConnections();
}

/** Resolve a mailbox connection from workspace overrides or Smartlead. */
export async function mailboxConnection(identityId: string): Promise<MailboxConnection> {
  const identity = smartleadMailboxIdentities().find((i) => i.id === identityId);
  if (!identity?.address)
    throw new Error("This mailbox identity is no longer connected to this workspace.");
  return mailboxConnectionForAddress(identity.address, identityId);
}

/**
 * Resolve the direct IMAP/SMTP connection for a Smartlead mailbox address,
 * whether or not it is in the identity pool yet. Registration uses it to
 * decide whether a new mailbox can start on direct SMTP.
 */
export async function mailboxConnectionForAddress(
  rawAddress: string,
  identityId = `smartlead:${rawAddress.trim().toLowerCase()}`,
): Promise<MailboxConnection> {
  const address = rawAddress.trim().toLowerCase();
  if (!address) throw new Error("Mailbox address is required.");
  const override = overrides()[identityId];
  if (override && override.address.toLowerCase() === address)
    return validateMailboxConnection(override);
  const row = (await accounts()).find((a) => str(a["from_email"]).toLowerCase() === address);
  if (!row) throw new Error("This mailbox is missing from this workspace's Smartlead account.");
  const pass = decode(row["password"]);
  const user = str(row["username"] ?? row["user_name"]) || address;
  const imapPass = decode(row["imap_password"]) || pass;
  const imapPort = validPort(row["imap_port"], 993);
  const smtpPort = validPort(row["smtp_port"], 587);
  const rawImapHost = str(row["imap_host"]);
  const rawSmtpHost = str(row["smtp_host"]);
  const imapUser = str(row["imap_username"]) || user;
  const connection: MailboxConnection = {
    address,
    imap: {
      host: rawImapHost,
      port: imapPort,
      secure: imapPort === 993,
      user: imapUser,
      pass: imapPass,
    },
    smtp: { host: rawSmtpHost, port: smtpPort, secure: smtpPort === 465, user, pass },
  };
  try {
    return validateMailboxConnection(connection);
  } catch {
    const defaults: MailboxConnectionDefaults = {
      imap: {
        host: trustedMailboxPrefillHost("imap", rawImapHost, address),
        port: imapPort,
        secure: imapPort === 993,
        user: imapUser,
      },
      smtp: {
        host: trustedMailboxPrefillHost("smtp", rawSmtpHost, address),
        port: smtpPort,
        secure: smtpPort === 465,
        user,
      },
    };
    throw new MailboxCredentialsMissingError(
      "Direct mailbox credentials are unavailable. Connect IMAP and SMTP in the inbox's mailbox settings.",
      defaults,
    );
  }
}
