import type { QueueRowView } from "@oneshot-gtm/shared-types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { QueueRow } from "../routes/queue.tsx";
import {
  bulkApprovalIds,
  reviewedQueueSelection,
  drainButtonState,
  drainSelectionState,
  isQueueFilterActive,
  pendingSplit,
  filteredBulkState,
  loadedBulkTotal,
  queueCountLine,
  queuePlayList,
  queueRequest,
  queueSelectionState,
  selectVisibleQueueRows,
  sendSuccessMessage,
  toggleQueueSelection,
} from "./queue-helpers.ts";

const runnable = (playName: string): boolean => playName !== "not-runnable";

describe("queue filtering", () => {
  it("omits empty filter sentinels from the API request", () => {
    expect(queueRequest({ statusFilter: "all", playFilter: "all", orderOverride: null })).toEqual({
      limit: 200,
    });
    expect(isQueueFilterActive("pending", "all")).toBe(false);
  });

  it("retains explicit filters and combines visible and approved plays", () => {
    expect(
      queueRequest({ statusFilter: "approved", playFilter: "alpha", orderOverride: "ranked" }),
    ).toEqual({ status: "approved", play: "alpha", order: "ranked", limit: 200 });
    expect(queuePlayList([{ playName: "beta" }, { playName: "alpha" }], { gamma: 2 })).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
    expect(isQueueFilterActive("pending", "alpha")).toBe(true);
  });
});

const format = (n: number): string => n.toLocaleString("en-US");

describe("sort, show and channel", () => {
  it("sends the filters and the page offset, and leaves defaults out", () => {
    expect(
      queueRequest({
        statusFilter: "approved",
        playFilter: "alpha",
        orderOverride: "oldest",
        show: "offer-ready",
        channel: "linkedin",
        limit: 50,
        offset: 100,
      }),
    ).toEqual({
      status: "approved",
      play: "alpha",
      order: "oldest",
      show: "offer-ready",
      channel: "linkedin",
      limit: 50,
      offset: 100,
    });
    expect(
      queueRequest({
        statusFilter: "pending",
        playFilter: "all",
        orderOverride: null,
        show: null,
        channel: null,
        limit: 50,
        offset: 0,
      }),
    ).toEqual({ status: "pending", offerSkip: "exclude", limit: 50 });
  });

  it("raises a floored bulk total to the rows found on later pages", () => {
    expect(loadedBulkTotal(0, true, 7)).toEqual({ total: 7, lowerBound: true });
    expect(loadedBulkTotal(40, false, 40)).toEqual({ total: 40, lowerBound: false });
    expect(loadedBulkTotal(40, false, 50)).toEqual({ total: 50, lowerBound: true });
    expect(loadedBulkTotal(undefined, false, 5)).toEqual({ total: undefined, lowerBound: false });
  });

  it("sends the role and size filters", () => {
    expect(
      queueRequest({
        statusFilter: "pending",
        playFilter: "all",
        orderOverride: null,
        role: "operations",
        size: "staff:51-200",
        limit: 50,
      }),
    ).toEqual({
      status: "pending",
      offerSkip: "exclude",
      role: "operations",
      size: "staff:51-200",
      limit: 50,
    });
  });

  it("lists every play under the status, not only the page's", () => {
    expect(queuePlayList([{ playName: "beta" }], {}, { alpha: 3, beta: 1 })).toEqual([
      "alpha",
      "beta",
    ]);
  });

  it("states the page against the filtered total", () => {
    expect(queueCountLine({ shown: 50, total: 312, format })).toBe("50 of 312 shown");
    expect(queueCountLine({ shown: 12, total: 12, format })).toBe("12 shown");
    expect(queueCountLine({ shown: 50, total: 2000, lowerBound: true, format })).toBe(
      "50 of 2,000+ shown",
    );
    expect(queueCountLine({ shown: 7, total: undefined, format })).toBe("7 shown");
  });

  it("points the bulk actions at the filtered rows, on the tab they act on", () => {
    expect(
      filteredBulkState({ filtered: false, statusFilter: "approved", acts: "pending", total: 9 }),
    ).toEqual({ count: null, label: null, blocked: null });
    expect(
      filteredBulkState({ filtered: true, statusFilter: "pending", acts: "pending", total: 12 }),
    ).toEqual({ count: 12, label: "12", blocked: null });
    expect(
      filteredBulkState({
        filtered: true,
        statusFilter: "approved",
        acts: "approved",
        total: 2000,
        lowerBound: true,
      }).label,
    ).toBe("2000+");
    expect(
      filteredBulkState({ filtered: true, statusFilter: "approved", acts: "pending", total: 4 })
        .blocked,
    ).toBe("open Pending to act on the filtered rows");
  });
});

describe("pending rows with no strong offer", () => {
  it("leaves them out of the pending request and lists them on their own", () => {
    expect(
      queueRequest({ statusFilter: "pending", playFilter: "all", orderOverride: null }),
    ).toEqual({ status: "pending", offerSkip: "exclude", limit: 200 });
    expect(
      queueRequest({ statusFilter: "no-offer", playFilter: "alpha", orderOverride: null }),
    ).toEqual({ status: "pending", offerSkip: "only", play: "alpha", limit: 200 });
    expect(isQueueFilterActive("no-offer", "all")).toBe(true);
  });

  it("splits the pending count into review and no strong offer", () => {
    const counts = { pending: 12, approved: 0, rejected: 0, sent: 0, expired: 0 };
    expect(pendingSplit({ counts, noStrongOffer: 5 })).toEqual({ review: 7, noOffer: 5 });
    // An older server sends no count: every pending row is in review.
    expect(pendingSplit({ counts })).toEqual({ review: 12, noOffer: 0 });
    expect(pendingSplit(undefined)).toEqual({ review: 0, noOffer: 0 });
  });
});

describe("queue selection and bulk approval", () => {
  it("handles an empty queue", () => {
    expect(queueSelectionState([], new Set())).toEqual({
      count: 0,
      someSelected: false,
      allSelected: false,
    });
    expect(selectVisibleQueueRows([], true)).toEqual(new Set());
    expect(bulkApprovalIds(new Set())).toEqual([]);
  });

  it("selects visible rows only and toggles without mutating its input", () => {
    const selected = new Set([9]);
    expect(selectVisibleQueueRows([{ id: 1 }, { id: 2 }], true)).toEqual(new Set([1, 2]));
    expect(toggleQueueSelection(selected, 2)).toEqual(new Set([9, 2]));
    expect(selected).toEqual(new Set([9]));
  });

  it("select-all covers only the CAPPED rows, never the ones held back", () => {
    // The page renders `rows.slice(0, ROW_CAP)` behind a "show all" disclosure,
    // so "visible" and "fetched" diverge. Handing the full set to these two is
    // how one click on the header checkbox silently selects rows the reader
    // cannot see, and the bulk approve/reject bar then acts on them.
    const fetched = Array.from({ length: 200 }, (_, i) => ({ id: i + 1 }));
    const visible = fetched.slice(0, 50);

    const picked = selectVisibleQueueRows(visible, true);
    expect(picked.size).toBe(50);
    expect(picked.has(50)).toBe(true);
    expect(picked.has(51)).toBe(false);

    // And the header checkbox must read "all" once every visible row is ticked,
    // rather than sitting indeterminate against a count it never shows.
    expect(queueSelectionState(visible, picked).allSelected).toBe(true);
    expect(queueSelectionState(fetched, picked).allSelected).toBe(false);
  });

  it("bulk-approves selected ids only, including locked or sent selections", () => {
    // Status and send-lock validation remains server-owned; preserving every
    // selected id keeps the extraction from changing the requests made today.
    const selected = new Set([2, 4]);
    const mixedRows = [
      { id: 1, status: "pending", isSending: false },
      { id: 2, status: "pending", isSending: true },
      { id: 3, status: "approved", isSending: false },
      { id: 4, status: "sent", isSending: false },
    ];
    const selectedRows = mixedRows.filter((row) => selected.has(row.id));
    expect(bulkApprovalIds(new Set(selectedRows.map((row) => row.id)))).toEqual([2, 4]);
  });
});

describe("queue drain eligibility", () => {
  it.each([
    {
      name: "empty selection",
      rows: [],
      expected: { enabled: false, ids: [], label: "drain selected · none approved" },
    },
    {
      name: "mixed-status selection",
      rows: [
        { id: 1, playName: "alpha", status: "pending" },
        { id: 2, playName: "alpha", status: "approved" },
        { id: 3, playName: "alpha", status: "sent" },
      ],
      expected: { enabled: true, ids: [2], label: "drain 1 selected" },
    },
    {
      name: "drain-ineligible play",
      rows: [{ id: 7, playName: "not-runnable", status: "approved" }],
      expected: {
        enabled: false,
        ids: [7],
        label: "drain selected · not runnable here",
      },
    },
  ])("handles $name", ({ rows, expected }) => {
    expect(drainSelectionState({ selected: rows, isRunnable: runnable })).toMatchObject(expected);
  });

  it("rejects approved rows spanning multiple plays", () => {
    expect(
      drainSelectionState({
        selected: [
          { id: 1, playName: "alpha", status: "approved" },
          { id: 2, playName: "beta", status: "approved" },
        ],
        isRunnable: runnable,
      }),
    ).toMatchObject({ enabled: false, ids: [], label: "drain selected · spans 2 plays" });
  });

  it("keeps whole-queue drain disabled when no play is selected or eligible", () => {
    expect(
      drainButtonState({ playFilter: "all", approvedByPlay: {}, isRunnable: runnable }),
    ).toEqual({
      playName: null,
      approvedCount: 0,
      enabled: false,
      label: "drain — pick a play above",
    });
    expect(
      drainButtonState({
        playFilter: "not-runnable",
        approvedByPlay: { "not-runnable": 2 },
        isRunnable: runnable,
      }),
    ).toMatchObject({ enabled: false, label: "drain not-runnable · not runnable here" });
  });
});

describe("queue.tsx fixed-props render fixture", () => {
  it("keeps the queue row markup byte-identical", () => {
    const row: QueueRowView = {
      id: 431,
      playName: "repo-interest",
      channel: "email",
      sender: "api",
      payload: { name: "Ada Lovelace", email: "ada@example.com", company: "Analytical" },
      dedupeKey: "fixture-431",
      source: "github:oneshot-agent/oneshot-gtm",
      status: "pending",
      // An empty timestamp deliberately renders the stable `—` fallback,
      // keeping this byte fixture independent of wall-clock time.
      foundAt: "",
      reviewedAt: null,
      sentAt: null,
      notes: null,
      prospectId: 431,
      lastDraft: null,
      lastDraftedAt: null,
      isSending: false,
      priority: null,
      decision: null,
      decidedBy: null,
      decidedAt: null,
    };

    const html = renderToStaticMarkup(
      createElement(QueueRow, {
        row,
        ranked: false,
        zebra: false,
        expanded: false,
        selected: true,
        anySelected: true,
        onToggleSelect: () => undefined,
        onToggle: () => undefined,
        generating: false,
        onApprove: () => undefined,
        onReject: () => undefined,
        onMove: () => undefined,
        onCheckMove: () => undefined,
        moveTargets: [],
        busy: false,
      }),
    );

    expect(html).toMatchSnapshot();

    const renderStatus = (status: QueueRowView["status"], importing = false) =>
      renderToStaticMarkup(
        createElement(QueueRow, {
          row: {
            ...row,
            status,
            ...(importing
              ? { source: "find:csv-import", notes: "CSV import: ICP classification in progress" }
              : {}),
          },
          ranked: false,
          zebra: false,
          expanded: false,
          selected: false,
          anySelected: false,
          onToggleSelect: () => undefined,
          onToggle: () => undefined,
          generating: false,
          onApprove: () => undefined,
          onReject: () => undefined,
          onMove: () => undefined,
          onCheckMove: () => undefined,
          moveTargets: [],
          busy: false,
        }),
      );
    for (const status of ["pending", "rejected", "expired"] as const) {
      expect(renderStatus(status)).toMatch(/<button[^>]*>[\s\S]*?approve<\/button>/);
    }

    // Staff and locations follow the signal; locations drop out when the signal names them.
    const renderPayload = (payload: Record<string, unknown>) =>
      renderToStaticMarkup(
        createElement(QueueRow, {
          row: {
            ...row,
            playName: "design-partner-loi",
            payload: {
              ...(row.payload as Record<string, unknown>),
              buyerType: "enterprise",
              ...payload,
            },
          },
          ranked: false,
          zebra: false,
          expanded: false,
          selected: false,
          anySelected: false,
          onToggleSelect: () => undefined,
          onToggle: () => undefined,
          generating: false,
          onApprove: () => undefined,
          onReject: () => undefined,
          onMove: () => undefined,
          onCheckMove: () => undefined,
          moveTargets: [],
          busy: false,
        }),
      );
    const sized = renderPayload({
      siteCount: 3,
      personResearch: { company: { employeeCount: 131 } },
    });
    expect(sized).toContain("131 staff · 3 locations");
    const named = renderPayload({
      siteCount: 3,
      signal: "3 locations (Main St, Elm St, Oak St)",
      personResearch: { company: { employeeCount: 131 } },
    });
    expect(named).toContain(" · 131 staff");
    expect(named).not.toContain("131 staff · 3 locations");
    for (const status of ["sent", "approved"] as const) {
      expect(renderStatus(status)).not.toMatch(/approve<\/button>/);
    }
    expect(renderStatus("expired", true)).not.toMatch(/approve<\/button>/);

    // A row a move has not heard back about offers to ask its destination.
    const held = renderToStaticMarkup(
      createElement(QueueRow, {
        row: { ...row, status: "rejected", moveUnreported: true },
        ranked: false,
        zebra: false,
        expanded: false,
        selected: false,
        anySelected: false,
        onToggleSelect: () => undefined,
        onToggle: () => undefined,
        generating: false,
        onApprove: () => undefined,
        onReject: () => undefined,
        onMove: () => undefined,
        onCheckMove: () => undefined,
        moveTargets: [],
        busy: false,
      }),
    );
    expect(held).toMatch(/check move<\/button>/);
    expect(renderStatus("rejected")).not.toContain("check move");
  });
});

it("retains the selected revision across filters and refetches until reselected", () => {
  const first = reviewedQueueSelection(new Map(), new Set([1]), [{ id: 1, revision: 7 }]);
  const hidden = reviewedQueueSelection(first, new Set([1, 2]), [
    { id: 2, revision: 9, status: "rejected", notes: "moved to alpha #abcd" },
  ]);
  expect([...hidden]).toEqual([
    [1, { revision: 7 }],
    [2, { revision: 9, reviewedReservation: "moved to alpha #abcd" }],
  ]);
  const refreshed = reviewedQueueSelection(hidden, new Set([1, 2]), [{ id: 1, revision: 10 }]);
  expect(refreshed.get(1)?.revision).toBe(7);
  const deselected = reviewedQueueSelection(refreshed, new Set([2]), []);
  expect(
    reviewedQueueSelection(deselected, new Set([1, 2]), [{ id: 1, revision: 10 }]).get(1)?.revision,
  ).toBe(10);
});

describe("sendSuccessMessage", () => {
  it("says the reviewed draft went out only when the server did not say otherwise", () => {
    expect(sendSuccessMessage({ sent: true, receiptIds: [7] } as never)).toBe(
      "sent · the reviewed draft went out as-is",
    );
  });

  it("names the earlier email a resent answer went out with, and the held follow-ups", () => {
    const message = sendSuccessMessage({ resent: { subject: "Intro" } });
    expect(message).toContain("an earlier attempt's email went out (“Intro”), not this draft");
    expect(message).toContain("follow-ups are held for review");
    expect(message).not.toContain("as-is");
  });

  it("keeps the known-connection answer of a LinkedIn row", () => {
    expect(sendSuccessMessage({ status: "already_connected" })).toContain("already connected");
  });
});
