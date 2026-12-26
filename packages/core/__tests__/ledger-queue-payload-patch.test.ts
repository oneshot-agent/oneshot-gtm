import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger.ts";

// Issue #592: the backfill writes through a guarded primitive, not a bare
// UPDATE. A row that got sent (or started sending) between listing and
// writing must be left alone, and the caller must be told.

let ledger: Ledger;
let dbPath: string;

beforeEach(() => {
  dbPath = join(
    tmpdir(),
    `oneshot-gtm-payload-patch-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  ledger = new Ledger(dbPath);
});
afterEach(() => {
  ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
});

function enqueue(payload: Record<string, unknown>, status?: "pending" | "approved" | "rejected") {
  const id = ledger.enqueueTarget({
    playName: "show-hn",
    payload,
    dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
    source: "find:show-hn",
    ...(status ? { initialStatus: status } : {}),
  })!;
  if (status === "approved") ledger.setQueueStatus({ id, status: "approved" });
  return id;
}

function payloadOf(id: number): Record<string, unknown> {
  return JSON.parse(ledger.getQueueRow(id)!.payload_json) as Record<string, unknown>;
}

describe("Ledger.patchLiveQueuePayload", () => {
  it("merges the patch into a pending or approved row and keeps the other keys", () => {
    const id = enqueue({ name: "A", postTitle: "Show HN: X" });
    expect(
      ledger.patchLiveQueuePayload({ id, patch: { fitReason: "fits", fitReasonSource: "notes" } }),
    ).toBe(true);
    expect(payloadOf(id)).toEqual({
      name: "A",
      postTitle: "Show HN: X",
      fitReason: "fits",
      fitReasonSource: "notes",
    });
    const approved = enqueue({ name: "B" }, "approved");
    expect(ledger.patchLiveQueuePayload({ id: approved, patch: { fitReason: "ok" } })).toBe(true);
    expect(payloadOf(approved)["fitReason"]).toBe("ok");
  });

  it("refuses a sent row, an in-flight row, a rejected row, and an unknown id", () => {
    const sent = enqueue({ name: "S" }, "approved");
    ledger.setQueueStatus({ id: sent, status: "sent" });
    expect(ledger.patchLiveQueuePayload({ id: sent, patch: { fitReason: "x" } })).toBe(false);
    expect(payloadOf(sent)["fitReason"]).toBeUndefined();

    const inflight = enqueue({ name: "I" }, "approved");
    expect(
      ledger.claimQueueSendingMarker({ id: inflight, startedAtIso: new Date().toISOString() }),
    ).toBe(true);
    expect(ledger.patchLiveQueuePayload({ id: inflight, patch: { fitReason: "x" } })).toBe(false);

    const rejected = enqueue({ name: "R" }, "rejected");
    expect(ledger.patchLiveQueuePayload({ id: rejected, patch: { fitReason: "x" } })).toBe(false);

    expect(ledger.patchLiveQueuePayload({ id: 999_999, patch: { fitReason: "x" } })).toBe(false);
  });
});

describe("Ledger.patchLiveQueuePayload compare-and-set", () => {
  it("writes only while every expected path still holds its value", () => {
    const id = enqueue({ name: "A", offer: { offer: "first", relevance: "weak" } });
    const expectFirst = [
      { path: "$.offer.offer", value: "first" },
      { path: "$.offer.editedBy", value: null },
    ];
    expect(
      ledger.patchLiveQueuePayload({
        id,
        patch: { offer: { weakApprovedAt: "t1" } },
        expect: expectFirst,
      }),
    ).toBe(true);
    expect(payloadOf(id)["offer"]).toEqual({
      offer: "first",
      relevance: "weak",
      weakApprovedAt: "t1",
    });

    ledger.patchLiveQueuePayload({
      id,
      patch: { offer: { offer: "second", weakApprovedAt: null } },
    });
    expect(
      ledger.patchLiveQueuePayload({
        id,
        patch: { offer: { weakApprovedAt: "t2" } },
        expect: expectFirst,
      }),
    ).toBe(false);
    expect(payloadOf(id)["offer"]).toEqual({ offer: "second", relevance: "weak" });
  });
});

describe("Ledger.patchLiveQueuePayload expectReview", () => {
  it("writes only while the row is still in the review state the caller read", () => {
    const id = enqueue({ name: "A", offer: { offer: "reviewed" } });
    const refit = { offer: { offer: "written meanwhile" } };
    // Read while pending, approved before the write: nothing lands on the approval.
    ledger.setQueueStatus({ id, status: "approved" });
    expect(
      ledger.patchLiveQueuePayload({ id, patch: refit, expectReview: { status: "pending" } }),
    ).toBe(false);
    expect(payloadOf(id)).toEqual({ name: "A", offer: { offer: "reviewed" } });
    expect(ledger.getQueueRow(id)!.status).toBe("approved");
    // The state unchanged: an approved row is still refreshed, as a pending one is.
    expect(
      ledger.patchLiveQueuePayload({ id, patch: refit, expectReview: { status: "approved" } }),
    ).toBe(true);
    expect(payloadOf(id)["offer"]).toEqual({ offer: "written meanwhile" });
    const pending = enqueue({ name: "B" });
    expect(
      ledger.patchLiveQueuePayload({
        id: pending,
        patch: refit,
        expectReview: { status: "approved" },
      }),
    ).toBe(false);
    expect(
      ledger.patchLiveQueuePayload({
        id: pending,
        patch: refit,
        expectReview: { status: "pending" },
      }),
    ).toBe(true);
  });
});

describe("Ledger.patchLiveQueuePayload expectReview, by count of decisions", () => {
  it("refuses a row sent back and approved again since the read, though it reads approved both times", () => {
    const id = enqueue({ name: "A", offer: { offer: "reviewed" } }, "approved");
    const read = ledger.getQueueRow(id)!;
    const refit = { offer: { offer: "written meanwhile" } };
    ledger.setQueueStatus({ id, status: "pending" });
    ledger.setQueueStatus({ id, status: "approved" });
    const now = ledger.getQueueRow(id)!;
    expect(now.status).toBe("approved");
    expect(now.approval_write).toBeGreaterThan(read.approval_write!);
    const asRead = { status: "approved" as const, approvalWrite: read.approval_write! };
    expect(ledger.patchLiveQueuePayload({ id, patch: refit, expectReview: asRead })).toBe(false);
    expect(payloadOf(id)).toEqual({ name: "A", offer: { offer: "reviewed" } });
    // The review as it stands now: the write lands.
    const current = { status: "approved" as const, approvalWrite: now.approval_write! };
    expect(ledger.patchLiveQueuePayload({ id, patch: refit, expectReview: current })).toBe(true);
    expect(payloadOf(id)["offer"]).toEqual({ offer: "written meanwhile" });
  });
});

describe("Ledger.patchLiveQueuePayload expectReview, across a decision that leaves the status as read", () => {
  const refit = { offer: { offer: "written meanwhile" } };
  /** The review as a caller reads it off the row. */
  const reviewOf = (id: number) => {
    const row = ledger.getQueueRow(id)!;
    return {
      status: row.status as "pending" | "approved",
      approvalWrite: row.approval_write!,
      decidedAt: row.decided_at,
    };
  };

  it("refuses a pending row that was rejected and returned to review, or approved and sent back", () => {
    for (const decided of ["rejected", "approved"] as const) {
      const id = enqueue({ name: "A", offer: { offer: "reviewed" } });
      const read = reviewOf(id);
      ledger.setQueueStatus({ id, status: decided });
      ledger.setQueueStatus({ id, status: "pending" });
      expect(ledger.getQueueRow(id)!.status).toBe("pending");
      expect(ledger.patchLiveQueuePayload({ id, patch: refit, expectReview: read }), decided).toBe(
        false,
      );
      expect(payloadOf(id)).toEqual({ name: "A", offer: { offer: "reviewed" } });
      // Read again after the decision, the same write lands.
      expect(ledger.patchLiveQueuePayload({ id, patch: refit, expectReview: reviewOf(id) })).toBe(
        true,
      );
    }
  });

  it("a rejection leaves the count of approvals alone: the time of the decision is what moved", () => {
    const id = enqueue({ name: "A" });
    const read = reviewOf(id);
    ledger.setQueueStatus({ id, status: "rejected" });
    ledger.setQueueStatus({ id, status: "pending" });
    const now = reviewOf(id);
    expect(now.approvalWrite).toBe(read.approvalWrite);
    expect(now.decidedAt).not.toBe(read.decidedAt);
  });
});

describe("Ledger.patchLiveQueuePayload discardDraftOnOfferChange", () => {
  const draft = { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true };
  const first = { offer: "first", steps: "a, b", return: "r", relevance: "weak" };
  const drafted = (status?: "approved") => {
    const id = enqueue({ name: "A", offer: first }, status);
    ledger.setQueueDraft({ id, draft });
    return id;
  };
  const patch = (id: number, offer: Record<string, unknown>) =>
    ledger.patchLiveQueuePayload({ id, patch: { offer }, discardDraftOnOfferChange: true });

  it("leaves the draft of a row on another channel alone, pending or approved", () => {
    for (const channel of ["linkedin", "x"] as const) {
      for (const status of ["pending", "approved"] as const) {
        const id = ledger.enqueueTarget({
          playName: "show-hn",
          channel,
          payload: { name: "A", handle: "a_b", offer: first },
          dedupeKey: `other-${channel}-${status}`,
          source: "find:show-hn",
        })!;
        if (status === "approved") ledger.setQueueStatus({ id, status });
        ledger.setQueueDraft({ id, draft });
        const before = ledger.getQueueRow(id)!.last_draft_json;
        expect(patch(id, { offer: "second" })).toBe(true);
        expect(ledger.getQueueRow(id)).toMatchObject({ channel, status, last_draft_json: before });
        expect(ledger.draftVersionsFor({ queueId: id }).map((v) => v.outcome)).toEqual(["open"]);
      }
    }
  });

  it("drops the copy and keeps what the drain reads off the draft to pace itself", () => {
    const leftBy = (extra: Record<string, unknown>) => {
      const id = enqueue({ name: "A", offer: first }, "approved");
      ledger.setQueueDraft({ id, draft: { ...draft, configKey: "cfg", ...extra } });
      expect(patch(id, { offer: "second" })).toBe(true);
      const row = ledger.getQueueRow(id)!;
      expect(row.last_drafted_at).toBeNull();
      expect(ledger.draftVersionsFor({ queueId: id }).map((v) => v.outcome)).toEqual(["discarded"]);
      return row.last_draft_json;
    };
    // Waiting out another workspace's contact, and a live drain's one redraft already spent.
    expect(leftBy({ flags: ["contacted-elsewhere", "ai-vocab"], drainHeld: true })).toBe(
      '{"flags":["contacted-elsewhere"],"sent":false,"drainHeld":true}',
    );
    expect(leftBy({ flags: ["contacted-elsewhere"] })).toBe(
      '{"flags":["contacted-elsewhere"],"sent":false}',
    );
    expect(leftBy({ flags: ["ai-vocab"], drainHeld: true })).toBe(
      '{"flags":[],"sent":false,"drainHeld":true}',
    );
    // Its angle, for the next draft to be written from or rotated away from.
    const angle = { text: "first", origin: "configured", index: 0, count: 3 };
    expect(leftBy({ angle })).toBe(`{"flags":[],"sent":false,"angle":${JSON.stringify(angle)}}`);
    // None of the three: nothing is left.
    expect(leftBy({ flags: ["ai-vocab"] })).toBeNull();
  });

  it("records a draft that never had a version before discarding it", () => {
    const id = enqueue({ name: "A", offer: first });
    // Stored before drafts were versioned: on the row, with nothing in the history.
    const db = (
      ledger as unknown as {
        db: { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): unknown } };
      }
    ).db;
    db.exec("UPDATE queue_revision SET seq = seq + 1 WHERE id = 1");
    db.prepare(
      `UPDATE target_queue SET last_draft_json = ?,
         revision = (SELECT seq FROM queue_revision WHERE id = 1) WHERE id = ?`,
    ).run(JSON.stringify({ ...draft, body: "written before versions" }), id);
    expect(ledger.draftVersionsFor({ queueId: id })).toEqual([]);
    expect(patch(id, { offer: "second" })).toBe(true);
    expect(ledger.getQueueRow(id)!.last_draft_json).toBeNull();
    expect(ledger.draftVersionsFor({ queueId: id })).toMatchObject([
      { body: "written before versions", outcome: "discarded", discard_reason: "redraft" },
    ]);
  });

  it("keeps the draft when the write leaves the offer's text, steps and return alone", () => {
    const id = drafted();
    expect(patch(id, { weakApprovedAt: "t1", relevance: "relevant" })).toBe(true);
    expect(patch(id, { offer: "first" })).toBe(true);
    expect(ledger.getQueueRow(id)!.last_draft_json).not.toBeNull();
    expect(ledger.draftVersionsFor({ queueId: id }).map((v) => v.outcome)).toEqual(["open"]);
  });

  it("drops the draft when the text, the steps or the return changes", () => {
    for (const change of [{ offer: "second" }, { steps: "c" }, { return: null }]) {
      const id = drafted();
      expect(patch(id, change)).toBe(true);
      const row = ledger.getQueueRow(id)!;
      expect(row.last_draft_json).toBeNull();
      expect(row.last_drafted_at).toBeNull();
      expect(ledger.draftVersionsFor({ queueId: id })).toMatchObject([
        { outcome: "discarded", discard_reason: "redraft" },
      ]);
    }
  });

  it("drops it when the offer is removed, and for a row with no offer that gets one", () => {
    const removed = drafted();
    expect(
      ledger.patchLiveQueuePayload({
        id: removed,
        patch: { offer: null },
        discardDraftOnOfferChange: true,
      }),
    ).toBe(true);
    expect(ledger.getQueueRow(removed)!.last_draft_json).toBeNull();
    const bare = enqueue({ name: "B" });
    ledger.setQueueDraft({ id: bare, draft });
    expect(patch(bare, { offer: "new", steps: "" })).toBe(true);
    expect(ledger.getQueueRow(bare)!.last_draft_json).toBeNull();
  });

  it("leaves an approved row approved with no draft to send", () => {
    const id = drafted("approved");
    const before = ledger.getQueueRow(id)!;
    expect(patch(id, { offer: "second" })).toBe(true);
    const row = ledger.getQueueRow(id)!;
    expect(row.status).toBe("approved");
    expect(row.last_draft_json).toBeNull();
    expect(row.revision).toBeGreaterThan(before.revision!);
  });

  it("without the option an offer change keeps the draft, and a refused write drops nothing", () => {
    const id = drafted();
    expect(ledger.patchLiveQueuePayload({ id, patch: { offer: { offer: "second" } } })).toBe(true);
    expect(ledger.getQueueRow(id)!.last_draft_json).not.toBeNull();
    ledger.setQueueStatus({ id, status: "sent" });
    expect(patch(id, { offer: "third" })).toBe(false);
    expect(ledger.getQueueRow(id)!.last_draft_json).not.toBeNull();
  });
});

describe("atomic queue draft generation", () => {
  const draft = {
    subject: "s",
    body: "b",
    flags: [],
    sent: false,
    receiptIds: [],
    dryRun: true,
    angle: {
      text: "new argument",
      origin: "generated",
      fingerprint: "v1",
      history: ["new argument"],
    },
  };
  it("persists angle metadata and rejects a stale competing writer", () => {
    const id = enqueue({ name: "A" });
    const row = ledger.getQueueRow(id)!;
    const input = { id, previousDraft: null, previousPayload: row.payload_json, draft };
    expect(ledger.setQueueDraftIfCurrent(input)).toBe(true);
    expect(JSON.parse(ledger.getQueueRow(id)!.last_draft_json!).angle).toEqual(draft.angle);
    expect(ledger.setQueueDraftIfCurrent(input)).toBe(false);
    expect(ledger.getQueueRow(id)!.payload_json).toBe(row.payload_json);
  });
  it("does not overwrite after payload changes or a send", () => {
    const id = enqueue({ name: "A" });
    const row = ledger.getQueueRow(id)!;
    const input = { id, previousDraft: null, previousPayload: row.payload_json, draft };
    ledger.updateQueuePayload({ id, payload: { name: "B" } });
    expect(ledger.setQueueDraftIfCurrent(input)).toBe(false);
    ledger.setQueueStatus({ id, status: "sent" });
    expect(
      ledger.setQueueDraftIfCurrent({
        ...input,
        previousPayload: ledger.getQueueRow(id)!.payload_json,
      }),
    ).toBe(false);
  });
  it("does not save a draft written for a channel the row has since left", () => {
    const id = enqueue({
      name: "A",
      email: "a@x.dev",
      linkedinUrl: "https://www.linkedin.com/in/a",
    });
    const row = ledger.getQueueRow(id)!;
    expect(ledger.setQueueChannel(id, "linkedin")).toBe("changed");
    const input = {
      id,
      previousDraft: null,
      previousPayload: row.payload_json,
      previousChannel: row.channel,
      draft,
    };
    expect(ledger.setQueueDraftIfCurrent(input)).toBe(false);
    expect(ledger.setQueueDraftIfCurrent({ ...input, previousChannel: "linkedin" })).toBe(true);
  });
});

describe("setQueueChannel", () => {
  it("keeps the draft when asked for the channel the row is already on", () => {
    const id = enqueue({ name: "A", email: "a@x.dev" });
    ledger.setQueueDraft({
      id,
      draft: { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true },
    });
    expect(ledger.setQueueChannel(id, "email")).toBe("changed");
    expect(ledger.getQueueRow(id)!.last_draft_json).not.toBeNull();
  });

  it("refuses while a send or a live drain lease holds the row", () => {
    const sending = enqueue({ name: "A" }, "approved");
    expect(
      ledger.claimQueueSendingMarker({ id: sending, startedAtIso: new Date().toISOString() }),
    ).toBe(true);
    expect(ledger.setQueueChannel(sending, "linkedin")).toBe("busy");

    const leased = enqueue({ name: "B" }, "approved");
    expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).toContain(leased);
    expect(ledger.setQueueChannel(leased, "linkedin")).toBe("busy");
    expect(ledger.getQueueRow(leased)!.channel).toBe("email");

    ledger.setQueueStatus({ id: leased, status: "sent" });
    expect(ledger.setQueueChannel(leased, "linkedin")).toBe("sent");
  });
});

describe("isLinkedInProfileKnown", () => {
  it("matches a live queue row in any play, or a prospect, on the canonical profile", () => {
    expect(ledger.isLinkedInProfileKnown("https://www.linkedin.com/in/dana-lee")).toBe(false);
    enqueue({ name: "Dana", linkedinUrl: "https://linkedin.com/in/Dana-Lee/" });
    expect(ledger.isLinkedInProfileKnown("https://www.linkedin.com/in/dana-lee")).toBe(true);

    ledger.upsertProspect({
      name: "Sam",
      email: null,
      linkedin_url: "https://www.linkedin.com/in/sam-k",
      source: "t",
    });
    expect(ledger.isLinkedInProfileKnown("https://linkedin.com/in/sam-k?trk=x")).toBe(true);
  });

  it("ignores rejected and sent rows", () => {
    enqueue({ name: "R", linkedinUrl: "https://www.linkedin.com/in/rej" }, "rejected");
    expect(ledger.isLinkedInProfileKnown("https://www.linkedin.com/in/rej")).toBe(false);
  });
});

describe("Ledger.latestSentQueueRow", () => {
  it("names the row's id", () => {
    const id = enqueue({ name: "A", email: "a@x.dev" });
    ledger.setQueueStatus({ id, status: "sent" });
    expect(ledger.latestSentQueueRow("show-hn", "A@x.dev ")).toMatchObject({ id });
  });
});
