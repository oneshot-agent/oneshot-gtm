import { describe, expect, it, vi, beforeEach } from "vitest";
import type { NavSummary } from "@oneshot-gtm/shared-types";

const state = {
  callsEnabled: false,
  calendarIdentityId: null as string | null,
  pending: 0,
  mailboxes: [] as { address: string; status: string }[],
  noOffer: 0,
  pendingMeetings: [] as unknown[],
  emailThreads: [] as Array<Record<string, unknown>>,
  linkedinThreads: [] as Array<Record<string, unknown>>,
  linkedinAccounts: [] as Array<{ key: string }>,
};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    demoMode: () => false,
    currentWorkspaceName: () => "default",
    mailboxHealth: () => state.mailboxes,
    loadConfig: () => ({
      calls: { enabled: state.callsEnabled },
      calendarIdentityId: state.calendarIdentityId,
    }),
    callsOf: () => ({ enabled: state.callsEnabled }),
    getLedger: () => ({
      countQueue: () => state.pending,
      countPendingOfferSkips: () => state.noOffer,
      listPendingOutcomeMeetings: () => state.pendingMeetings,
    }),
    getReplyReviewStore: () => ({
      list: (scope: string) => (scope === "linkedin" ? state.linkedinThreads : state.emailThreads),
    }),
    getLinkedInInboxStore: () => ({
      accounts: () => state.linkedinAccounts,
    }),
  };
});

vi.mock("../src/members.ts", () => ({
  linkedInViewer: () => ({ email: "owner@example.com", installOwner: true }),
}));

const { navSummaryRoute } = await import("../src/api/nav-summary.ts");

describe("GET /api/nav-summary", () => {
  beforeEach(() => {
    state.callsEnabled = false;
    state.calendarIdentityId = null;
    state.pending = 0;
    state.mailboxes = [];
    state.noOffer = 0;
    state.pendingMeetings = [];
    state.emailThreads = [];
    state.linkedinThreads = [];
    state.linkedinAccounts = [];
  });

  it("returns zero counts and disabled calls for an empty workspace", async () => {
    const res = navSummaryRoute(new Request("http://127.0.0.1/api/nav-summary"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as NavSummary;
    expect(body).toEqual({
      queuePendingReview: 0,
      inboxNeedsAttention: false,
      meetingsAwaitingOutcome: 0,
      callsEnabled: false,
    });
  });

  it("counts only mailboxes needing credentials for the status bar", async () => {
    state.mailboxes = [
      { address: "me@example.com", status: "credentials_missing" },
      { address: "other@example.com", status: "error" },
    ];
    const res = navSummaryRoute(new Request("http://127.0.0.1/api/nav-summary"));
    expect((await res.json()).missingMailboxCredentials).toBe(1);
  });

  it("subtracts no-strong-offer rows from pending review and reports attention flags", async () => {
    state.pending = 7;
    state.noOffer = 2;
    state.callsEnabled = true;
    state.calendarIdentityId = "cal-1";
    state.pendingMeetings = [{ id: 1 }, { id: 2 }];
    state.emailThreads = [{ archivedAt: null, snoozedUntil: null, needsReply: true, drafts: null }];

    const res = navSummaryRoute(new Request("http://127.0.0.1/api/nav-summary"));
    const body = (await res.json()) as NavSummary;
    expect(body).toEqual({
      queuePendingReview: 5,
      inboxNeedsAttention: true,
      meetingsAwaitingOutcome: 2,
      callsEnabled: true,
    });
  });

  it("ignores archived or snoozed threads and checks visible LinkedIn accounts", async () => {
    state.emailThreads = [
      { archivedAt: "2026-12-01T00:00:00Z", snoozedUntil: null, needsReply: true, drafts: null },
      { archivedAt: null, snoozedUntil: "2099-01-01T00:00:00Z", needsReply: true, drafts: null },
    ];
    state.linkedinAccounts = [{ key: "acc-1" }];
    state.linkedinThreads = [
      {
        workspace: "default",
        accountKey: "acc-1",
        archivedAt: null,
        snoozedUntil: null,
        needsReply: true,
        drafts: null,
      },
    ];

    const res = navSummaryRoute(new Request("http://127.0.0.1/api/nav-summary"));
    const body = (await res.json()) as NavSummary;
    expect(body.inboxNeedsAttention).toBe(true);
  });
});
