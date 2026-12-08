import { beforeEach, describe, expect, it, vi } from "vitest";

// The suppression backstop in sendEmail. A OneShot send is BILLED BEFORE
// dispatch, so a send to a known-dead address costs money and sending
// reputation for a message that cannot possibly arrive. This asserts the gate
// fires before any routing, billing or network work happens.

const getSenderAssignment = vi.fn(() => null);
const assignSender = vi.fn((_email: string, id: string) => id);
const recordReceipt = vi.fn().mockReturnValue(1);
/** Set per test: what suppressionFor returns for the recipient. */
let suppression: { status_code: string | null; bounced_at: string } | null = null;
/** Set per test: what contactSuppressionFor returns (unsubscribe / dead mailbox). */
let contactSuppression: { kind: string; received_at: string } | null = null;
/** Set per test: the workspace's do-not-contact list, and the recipient's stored company. */
let doNotContact = { domains: [] as string[], companies: [] as string[] };
let storedCompany: string | null = null;

vi.mock("../src/config.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/config.ts")>("../src/config.ts");
  return {
    ...actual,
    currentDoNotContact: () => doNotContact,
    loadConfig: () => ({
      ...actual.loadConfig(),
      emailProvider: "oneshot",
      emailIdentities: null,
      sendingDomain: "corp.example",
      founderName: "Jane Doe",
    }),
  };
});

vi.mock("../src/ledger.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/ledger.ts")>("../src/ledger.ts");
  return {
    ...actual,
    getLedger: () => ({
      suppressionFor: () => suppression,
      contactSuppressionFor: () => contactSuppression,
      contactIdentityFor: ({ email }: { email: string }) => ({ email, company: storedCompany }),
      getSenderAssignment,
      assignSender,
      recordReceipt,
      hasPriorEmailSend: () => false,
      countEmailSendsSince: () => 0,
      firstEmailSendAt: () => null,
    }),
  };
});

const { sendEmail } = await import("../src/oneshot.ts");
const { SendClaimLostError, withSendFence } = await import("../src/send-fence.ts");
const { isSuppressedRecipient } = await import("../src/send-routing.ts");

const CTX = { playName: "post-funding", memo: "test" };
const INPUT = { to: "jane@dead.example", subject: "s", body: "b" };

beforeEach(() => {
  suppression = null;
  contactSuppression = null;
  doNotContact = { domains: [], companies: [] };
  storedCompany = null;
  getSenderAssignment.mockClear();
  assignSender.mockClear();
  recordReceipt.mockClear();
});

describe("sendEmail suppression backstop", () => {
  it("refuses a recipient that previously hard-bounced", async () => {
    suppression = { status_code: "5.1.1", bounced_at: "2026-08-01T10:00:00.000Z" };
    await expect(sendEmail(INPUT, CTX)).rejects.toThrow(/hard-bounced/);
  });

  it("throws a SuppressedRecipientError, not a deferral", async () => {
    // Callers distinguish the two: a deferral leaves work queued for tomorrow,
    // a suppression is permanent and must not be retried.
    suppression = { status_code: "5.1.1", bounced_at: "2026-08-01T10:00:00.000Z" };
    const err = await sendEmail(INPUT, CTX).catch((e: unknown) => e);
    expect(isSuppressedRecipient(err)).toBe(true);
  });

  it("names the address, the code and the date so the refusal is diagnosable", async () => {
    suppression = { status_code: "5.1.1", bounced_at: "2026-08-01T10:00:00.000Z" };
    const err = (await sendEmail(INPUT, CTX).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("jane@dead.example");
    expect(err.message).toContain("5.1.1");
    expect(err.message).toContain("2026-08-01");
  });

  it("gates BEFORE sender routing, so no identity is pinned and nothing is billed", async () => {
    suppression = { status_code: "5.1.1", bounced_at: "2026-08-01T10:00:00.000Z" };
    await sendEmail(INPUT, CTX).catch(() => undefined);
    expect(getSenderAssignment).not.toHaveBeenCalled();
    expect(assignSender).not.toHaveBeenCalled();
    expect(recordReceipt).not.toHaveBeenCalled();
  });

  it("still tolerates a missing status code", async () => {
    suppression = { status_code: null, bounced_at: "2026-08-01T10:00:00.000Z" };
    await expect(sendEmail(INPUT, CTX)).rejects.toThrow(/not sending/);
  });

  it("refuses a recipient who unsubscribed — durable across plays and cadences", async () => {
    contactSuppression = { kind: "unsubscribe", received_at: "2026-08-27T16:00:00.000Z" };
    const err = (await sendEmail(INPUT, CTX).catch((e: unknown) => e)) as Error;
    expect(isSuppressedRecipient(err)).toBe(true);
    expect(err.message).toContain("asked not to be contacted");
    expect(err.message).toContain("2026-08-27");
    expect(getSenderAssignment).not.toHaveBeenCalled();
    expect(recordReceipt).not.toHaveBeenCalled();
  });

  it("refuses a recipient whose autoresponder reported the mailbox dead", async () => {
    contactSuppression = { kind: "auto_permanent", received_at: "2026-08-27T16:00:00.000Z" };
    const err = (await sendEmail(INPUT, CTX).catch((e: unknown) => e)) as Error;
    expect(isSuppressedRecipient(err)).toBe(true);
    expect(err.message).toContain("mailbox reported dead");
  });

  it("lets an address with no bounce history through to routing", async () => {
    suppression = null;
    // Routing runs (and then the real SDK call fails, which is fine). The
    // point is that the pre-flight didn't short-circuit it.
    await sendEmail(INPUT, CTX).catch(() => undefined);
    expect(getSenderAssignment).toHaveBeenCalled();
  });
});

describe("sendEmail do-not-contact backstop", () => {
  it("refuses an address at a listed domain before any routing", async () => {
    doNotContact = { domains: ["dead.example"], companies: [] };
    const err = (await sendEmail(INPUT, CTX).catch((e: unknown) => e)) as Error;
    expect(isSuppressedRecipient(err)).toBe(true);
    expect(err.message).toContain("dead.example is on the do-not-contact list");
    expect(getSenderAssignment).not.toHaveBeenCalled();
    expect(recordReceipt).not.toHaveBeenCalled();
  });

  it("refuses a prospect whose stored company is listed", async () => {
    doNotContact = { domains: [], companies: ["Example Dental"] };
    storedCompany = "Example Dental, PLLC";
    await expect(sendEmail(INPUT, CTX)).rejects.toThrow(/do-not-contact/);
    expect(assignSender).not.toHaveBeenCalled();
  });
});

const TICKET = { ledger: "unused", queueId: 1, marker: "m" };

describe("sendEmail ownership fence", () => {
  it("sends nothing for a sender whose claim was taken over, before any routing", async () => {
    const err = await withSendFence(
      TICKET,
      () => sendEmail(INPUT, CTX),
      () => false,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SendClaimLostError);
    expect(getSenderAssignment).not.toHaveBeenCalled();
    expect(assignSender).not.toHaveBeenCalled();
    expect(recordReceipt).not.toHaveBeenCalled();
  });

  it("asks the fence at the send itself, not when the fence was set up", async () => {
    let owned = true;
    const sending = withSendFence(
      TICKET,
      async () => {
        // The sender stalls (drafting) and loses its claim before it reaches the provider.
        await new Promise((r) => setTimeout(r, 5));
        return sendEmail(INPUT, CTX);
      },
      () => owned,
    );
    owned = false;
    await expect(sending).rejects.toBeInstanceOf(SendClaimLostError);
    expect(assignSender).not.toHaveBeenCalled();
  });
});
