import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig, saveConfig } from "../src/config.ts";
import { getLedger } from "../src/ledger.ts";
import { resetMailboxConnections, saveMailboxConnection } from "../src/mailbox-config.ts";
import { mailboxHealth, syncSmartleadMailboxes } from "../src/mailbox.ts";
import { sendEmail } from "../src/oneshot.ts";
import {
  hasAnySendCapacity,
  identityCapacities,
  poolSendCapacity,
  resolveSenderSlot,
  senderCredentialIssue,
  SendDeferredError,
} from "../src/send-routing.ts";

vi.mock("imapflow", () => ({
  ImapFlow: class {
    on() {}
    async connect() {
      throw new Error("unrelated IMAP outage");
    }
    close() {}
  },
}));

const smtp = {
  id: "smartlead:me@example.com",
  address: "me@example.com",
  provider: "smartlead",
  sendVia: "smtp",
  maxPerDay: 50,
  warmup: null,
} as const;
const account = {
  from_email: smtp.address,
  password: null,
  imap_password: null,
  imap_host: "imap.example.com",
  imap_port: "143",
  smtp_host: "smtp.example.com",
  smtp_port: 465,
  username: "private-user",
};
const lookup = vi.fn(async () => Response.json([account]));

beforeEach(() => {
  saveConfig({ ...loadConfig(), emailIdentities: [smtp] });
  resetMailboxConnections();
  vi.stubEnv("SMARTLEAD_API_KEY", "test-key");
  vi.stubGlobal("fetch", lookup.mockClear());
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("records missing SMTP credentials and only the four public connection defaults", async () => {
  await syncSmartleadMailboxes(true);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(mailboxHealth()[0]).toMatchObject({
    status: "credentials_missing",
    prefill: {
      imapHost: "imap.example.com",
      imapPort: 143,
      smtpHost: "smtp.example.com",
      smtpPort: 465,
    },
  });
  expect(JSON.stringify(mailboxHealth())).not.toMatch(/private-user|test-key|password/);
  lookup.mockRejectedValueOnce(new Error("offline"));
  await syncSmartleadMailboxes(true);
  expect(mailboxHealth()[0]?.status).toBe("credentials_missing");
});

it.each(["key", "account"])(
  "replaces stale prefill when the Smartlead %s is removed",
  async (removed) => {
    await syncSmartleadMailboxes(true);
    expect(mailboxHealth()[0]?.status).toBe("credentials_missing");
    if (removed === "key") vi.stubEnv("SMARTLEAD_API_KEY", "");
    else lookup.mockResolvedValueOnce(Response.json([]));
    await syncSmartleadMailboxes(true);
    const health = mailboxHealth()[0];
    expect(health?.status).toBe("error");
    expect(health?.error).toMatch(removed === "key" ? /API key is missing/ : /missing from/);
    expect(health?.prefill).toBeUndefined();
    expect(hasAnySendCapacity()).toBe(false);
  },
);

it("defers a missing SMTP sender discovered during a send before the first sync", async () => {
  const identity = { ...smtp, id: "cold" };
  saveConfig({ ...loadConfig(), emailIdentities: [identity] });
  await expect(
    sendEmail({ to: "cold@example.org", subject: "Hello", body: "Hi" }, { playName: "cold" }),
  ).rejects.toMatchObject({
    name: "SendDeferredError",
    message: expect.stringContaining(`Missing credentials for ${smtp.address}`),
  });
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(hasAnySendCapacity()).toBe(false);
  expect(getLedger().getSenderAssignment("cold@example.org")).toBeNull();
});

it("routes a fresh prospect past an unsynced missing mailbox before pinning", async () => {
  const cold = { ...smtp, id: "cold-pool" };
  const api = { ...smtp, id: "api", address: "other@example.com", sendVia: "provider" as const };
  saveConfig({ ...loadConfig(), emailIdentities: [cold, api] });
  lookup
    .mockResolvedValueOnce(Response.json([account]))
    .mockResolvedValueOnce(Response.json({ id: "sent" }));
  const to = "new-pool@example.org";
  await sendEmail({ to, subject: "Hello", body: "Hi" }, { playName: "cold" });
  expect(getLedger().getSenderAssignment(to)).toBe(api.id);
  expect(mailboxHealth()[0]?.status).toBe("credentials_missing");
  expect(lookup).toHaveBeenCalledTimes(2);
});

it("checks a syncing SMTP mailbox before assigning a fresh prospect", async () => {
  const syncing = { ...smtp, id: "syncing" };
  const api = { ...smtp, id: "api", address: "other@example.com", sendVia: "provider" as const };
  saveConfig({ ...loadConfig(), emailIdentities: [syncing, api] });
  const pending = Promise.withResolvers<Response>();
  lookup
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(Response.json([account]))
    .mockResolvedValueOnce(Response.json({ id: "sent" }));
  const poll = syncSmartleadMailboxes(false, [syncing.id]);
  const to = "during-sync@example.org";
  try {
    expect(mailboxHealth()[0]?.status).toBe("syncing");
    await sendEmail({ to, subject: "Hello", body: "Hi" }, { playName: "cold" });
    expect(getLedger().getSenderAssignment(to)).toBe(api.id);
  } finally {
    pending.resolve(Response.json([account]));
    await poll;
  }
});

it("excludes missing SMTP senders from rotation and cap without changing their pins", async () => {
  await syncSmartleadMailboxes(true);
  const to = "p@example.org";
  getLedger().assignSender(to, smtp.id);
  expect(senderCredentialIssue(to)).toContain(smtp.address);
  expect(senderCredentialIssue(null, smtp.id)).toContain(smtp.address);
  expect(hasAnySendCapacity()).toBe(false);
  expect(identityCapacities().get(smtp.id)?.remaining).toBe(0);
  expect(() => resolveSenderSlot("new@example.org")).toThrow(SendDeferredError);
  const api = { ...smtp, id: "other", address: "other@example.com", sendVia: "provider" as const };
  saveConfig({ ...loadConfig(), emailIdentities: [smtp, api] });
  expect(poolSendCapacity().capToday).toBe(50);
  expect(resolveSenderSlot("new@example.org").identity.id).toBe(api.id);
  expect(() => resolveSenderSlot(to)).toThrow(/me@example.com/);
  expect(getLedger().getSenderAssignment(to)).toBe(smtp.id);
});

it("checks the current pin even when the thread mailbox is also missing and later reconnects", async () => {
  await syncSmartleadMailboxes(true);
  const current = { ...smtp, id: "current", address: "current@example.com" };
  saveConfig({ ...loadConfig(), emailIdentities: [smtp, current] });
  const to = "reassigned@example.org";
  const ledger = getLedger();
  ledger.assignSender(to, current.id);
  expect(senderCredentialIssue(to, smtp.id)).toBeNull();
  const missing = mailboxHealth()[0]!;
  ledger.mailboxes.setState(`health:${current.id}`, {
    ...missing,
    identityId: current.id,
    address: current.address,
  });
  expect(senderCredentialIssue(to, smtp.id)).toContain(current.address);
  ledger.mailboxes.setState(`health:${smtp.id}`, { ...missing, status: "connected" });
  expect(senderCredentialIssue(to, smtp.id)).toContain(current.address);
});

it("keeps provider sending available when the same mailbox lacks direct credentials", async () => {
  await syncSmartleadMailboxes(true);
  saveConfig({ ...loadConfig(), emailIdentities: [{ ...smtp, sendVia: "provider" }] });
  expect(hasAnySendCapacity()).toBe(true);
  await syncSmartleadMailboxes(true);
  expect(mailboxHealth()[0]?.status).toBe("error");
  expect(poolSendCapacity().capToday).toBe(50);
});

it("restores capacity when a saved override resolves, even if IMAP is down", async () => {
  const identity = { ...smtp, id: "overridden" };
  saveConfig({ ...loadConfig(), emailIdentities: [identity] });
  await syncSmartleadMailboxes(true);
  expect(poolSendCapacity().capToday).toBe(0);
  const auth = { user: smtp.address, pass: "local", secure: true };
  saveMailboxConnection(identity.id, {
    address: smtp.address,
    imap: { ...auth, host: account.imap_host, port: 993 },
    smtp: { ...auth, host: account.smtp_host, port: 465 },
  });
  await syncSmartleadMailboxes(true);
  expect(mailboxHealth()[0]?.status).toBe("error");
  expect(poolSendCapacity().capToday).toBe(50);
  expect(lookup).toHaveBeenCalledTimes(1);
});

it("a forced sync ignores accounts returned by a pre-reset lookup", async () => {
  saveConfig({ ...loadConfig(), emailIdentities: [{ ...smtp, id: "refreshing" }] });
  const pending = Promise.withResolvers<Response>();
  lookup
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(Response.json([{ ...account, password: btoa("local") }]));
  const poll = syncSmartleadMailboxes();
  const refresh = syncSmartleadMailboxes(true);
  pending.resolve(Response.json([account]));
  await Promise.all([poll, refresh]);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(poolSendCapacity().capToday).toBe(50);
});

it("a forced sync after saving waits out an older lookup and applies the override", async () => {
  const identity = { ...smtp, id: "connecting" };
  saveConfig({ ...loadConfig(), emailIdentities: [identity] });
  const pending = Promise.withResolvers<Response>();
  lookup.mockReturnValueOnce(pending.promise);
  const poll = syncSmartleadMailboxes();
  expect(lookup).toHaveBeenCalledOnce();
  const auth = { user: smtp.address, pass: "local", secure: true };
  saveMailboxConnection(identity.id, {
    address: smtp.address,
    imap: { ...auth, host: account.imap_host, port: 993 },
    smtp: { ...auth, host: account.smtp_host, port: 465 },
  });
  const refresh = syncSmartleadMailboxes(true);
  pending.resolve(Response.json([account]));
  await Promise.all([poll, refresh]);
  expect(mailboxHealth()[0]?.status).toBe("error");
  expect(poolSendCapacity().capToday).toBe(50);
});
