import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { describeDecision } from "@oneshot-gtm/shared-types";
import { buildProspectTimeline } from "../src/api/_prospect-timeline.ts";
import { memberDecision } from "../../web/src/lib/queueCase.ts";
import {
  configDir,
  currentWorkspaceName,
  getLedger,
  getSharedDb,
  loadConfig,
  saveConfig,
  type QueueRow,
} from "@oneshot-gtm/core";

// Real request identity and workspace stores; only providers/background work are stubbed.
vi.mock("@oneshot-gtm/find", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/find")>("@oneshot-gtm/find")),
  scheduleNewsfeedOnApproval: () => {},
  ensureQueueRowOffer: async (row: QueueRow) => row,
}));
vi.mock("../src/api/queue-phone.ts", async () => ({
  ...(await vi.importActual<typeof import("../src/api/queue-phone.ts")>(
    "../src/api/queue-phone.ts",
  )),
  schedulePhoneOnApproval: () => {},
}));
vi.mock("@oneshot-gtm/plays", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays")),
  sendDraftedEmail: async () => ({ sent: true, receiptIds: [] }),
  withOfferAngles: async (offer: unknown) => offer,
}));
vi.mock("../src/api/_play-dispatch.ts", () => ({
  dispatchPlay: async () => [
    { subject: "Reply", body: "Useful reply", flags: [], sent: false, receiptIds: [] },
  ],
}));
vi.mock("../src/api/workspace.ts", async () => ({
  ...(await vi.importActual<typeof import("../src/api/workspace.ts")>("../src/api/workspace.ts")),
  resolveOtherWorkspace: () => ({ ok: true, entry: { port: 3999 } }),
  ensureWorkspaceRunning: async () => ({ ok: true, port: 3999 }),
}));
const queue = await import("../src/api/queue.ts");
const { setup } = await import("../src/api/setup.ts");
const { setCadenceRoute } = await import("../src/api/plays.ts");
const { saveDraftRoute } = await import("../src/api/inbox.ts");
const answers = await import("../src/api/code-answers.ts");
const { queueOfferRoute } = await import("../src/api/queue-offer.ts");
const { cadenceOfferRoute } = await import("../src/api/cadence-offer.ts");
const { defaultSequence, offerIsCurrent, offerHoldsSend } = await import("@oneshot-gtm/plays");
const member = "mia@example.com";
const owner = "owner@example.com";
const host = "gtm.example.ts.net";
let serial = 0;
const req = (body: unknown = {}, path = "/api/queue", who = member) =>
  new Request(`https://${host}${path}`, {
    method: "POST",
    headers: { host, "tailscale-user-login": who, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const params = (id: number) => ({ id: String(id) });
const ledger = getLedger();
/** The destination workspace's answer to a source asking how a move ended; null: no answer. */
let moveOutcome: "imported" | "refused" | "unknown" | null = null;
/** The destination server's open ledger handle, as its answer names it. */
let moveSession = "other-session";
/** What each source asked the destination about a move. */
let moveAsks: unknown[] = [];
/**
 * The destination's server: a build that reports a move's outcome, answering
 * imports with `answer`.
 */
const destination = (answer: () => Response | Promise<Response>) =>
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/api/health"))
      return Response.json({
        queueMoveReports: true,
        ledger: "other-ledger",
        ledgerSession: "other-session",
      });
    if (url.endsWith("/api/queue/import/outcome")) moveAsks.push(JSON.parse(String(init?.body)));
    if (url.endsWith("/api/queue/import/outcome"))
      return moveOutcome
        ? Response.json({
            outcome: moveOutcome,
            queueId: null,
            ledger: "other-ledger",
            session: moveSession,
          })
        : Response.json({ error: "busy" }, { status: 503 });
    return answer();
  });
/** The revision a page that read the row now would send with its approval. */
const seen = (id: number) => ledger.getQueueRow(id)!.revision;
function read(sql: string, ...args: Array<string | number>) {
  const db = new Database(join(configDir(), "ledger.sqlite"), { readonly: true });
  try {
    return db.query(sql).all(...args) as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}
function row(community = false) {
  return ledger.enqueueTarget({
    playName: community ? "community-reply" : "show-hn",
    channel: community ? "hacker-news" : "email",
    dedupeKey: `member-${++serial}`,
    source: "manual",
    payload: community
      ? {
          platform: "hacker-news",
          threadId: String(serial),
          postUrl: `https://news.ycombinator.com/item?id=${serial}`,
          postTitle: "Which CRM?",
          handle: "buyer",
          publishedAt: "2026-11-18",
          supportingText: "Which CRM supports CSV?",
          retrievedAt: "2026-11-18",
        }
      : { name: "Ada", email: `ada${serial}@example.com` },
  })!;
}
function draft(id: number) {
  ledger.setQueueDraft({
    id,
    draft: {
      subject: "Reply",
      body: "Useful reply",
      flags: [],
      sent: false,
      receiptIds: [],
      dryRun: true,
    },
  });
}
beforeEach(() => {
  getSharedDb().addMember({ email: owner, role: "owner" });
  getSharedDb().addMember({ email: member, role: "member" });
  getSharedDb().allowHost(host);
  saveConfig({ ...loadConfig(), productBrief: "Tools for planning work." });
});
afterEach(() => {
  moveOutcome = null;
  moveSession = "other-session";
  moveAsks = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("approve and reject store the requester, ignoring a body-supplied member", async () => {
  const id = row();
  expect(
    (await queue.approveQueueRoute(req({ member: owner, revision: seen(id) }), params(id))).status,
  ).toBe(200);
  expect(ledger.getQueueRow(id)).toMatchObject({ decided_by: "human", decided_by_member: member });
  expect((await queue.rejectQueueRoute(req({}, "/api/queue", owner), params(id))).status).toBe(200);
  expect(ledger.getQueueRow(id)).toMatchObject({ decision: "reject", decided_by_member: owner });
  expect(queue.toView(ledger.getQueueRow(id)!)).toMatchObject({ decidedByMember: owner });
});
it("approve all stamps only the matching pending rows", async () => {
  const id = row();
  const other = row(true);
  expect(
    (await queue.approveAllRoute(req({ play: "show-hn", queueRevision: ledger.queueRevision() })))
      .status,
  ).toBe(200);
  expect(ledger.getQueueRow(id)).toMatchObject({
    decided_by: "human_bulk",
    decided_by_member: member,
  });
  expect(ledger.getQueueRow(other)?.decided_by_member).toBeNull();
});
it("move records the requester", async () => {
  const id = row();
  vi.stubGlobal(
    "fetch",
    destination(() => Response.json({ queueId: 7 })),
  );
  expect((await queue.moveQueueRowRoute(req({ workspace: "other" }), params(id))).status).toBe(200);
  expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", decided_by_member: member });
});
it("failed moves restore the prior member, including pending and legacy rows", async () => {
  vi.stubGlobal(
    "fetch",
    destination(() => Response.json({ error: "refused" }, { status: 409 })),
  );
  for (const status of ["approved", "rejected", "pending"] as const) {
    for (const priorMember of [owner, null]) {
      const id = row();
      ledger.setQueueStatus({ id, status: "approved", member: priorMember });
      ledger.setQueueStatus({ id, status, decidedBy: "human", member: priorMember });
      const before = ledger.getQueueRow(id)!;
      expect((await queue.moveQueueRowRoute(req({ workspace: "other" }), params(id))).status).toBe(
        409,
      );
      const restored = ledger.getQueueRow(id)!;
      expect(restored).toMatchObject({
        status,
        decision: before.decision,
        decided_by: before.decided_by,
        decided_by_member: priorMember,
      });
      expect(memberDecision(queue.toView(restored))).toBe(memberDecision(queue.toView(before)));
      expect(describeDecision(queue.toView(restored))).toBe(describeDecision(queue.toView(before)));
    }
  }
});

it("failed pending moves restore the decision history, including undecided, bulk and machine rows", async () => {
  vi.stubGlobal(
    "fetch",
    destination(() => Response.json({ error: "refused" }, { status: 409 })),
  );
  for (const history of ["undecided", "human", "human_bulk", "machine"] as const) {
    const id = row();
    if (history === "human_bulk") {
      ledger.approveAllPending({ ids: [id], member: owner });
    } else if (history !== "undecided") {
      ledger.setQueueStatus({
        id,
        status: "rejected",
        decidedBy: history,
        member: owner,
        decisionReason: "wrong_person",
      });
    }
    ledger.setQueueStatus({ id, status: "pending" });
    const before = ledger.getQueueRow(id)!;
    expect((await queue.moveQueueRowRoute(req({ workspace: "other" }), params(id))).status).toBe(
      409,
    );
    const restored = ledger.getQueueRow(id)!;
    expect(restored).toMatchObject({
      status: "pending",
      reviewed_at: null,
      decision: before.decision,
      decided_at: before.decided_at,
      decided_by: before.decided_by,
      decided_by_member: before.decided_by_member,
      decision_reason: before.decision_reason,
    });
    expect(memberDecision(queue.toView(restored))).toBe(memberDecision(queue.toView(before)));
    expect(describeDecision(queue.toView(restored))).toBe(describeDecision(queue.toView(before)));
  }
});

it("failed expired moves restore the decision history, including undecided, bulk and machine rows", async () => {
  vi.stubGlobal(
    "fetch",
    destination(() => Response.json({ error: "refused" }, { status: 409 })),
  );
  for (const history of ["undecided", "human", "human_bulk", "machine"] as const) {
    const id = row();
    if (history === "human") {
      ledger.setQueueStatus({
        id,
        status: "approved",
        decidedBy: "human",
        member: owner,
        decisionReason: "fit",
      });
    } else if (history === "human_bulk") {
      ledger.approveAllPending({ ids: [id], member: owner });
    } else if (history === "machine") {
      ledger.setQueueStatus({
        id,
        status: "rejected",
        decidedBy: "machine",
        decisionReason: "wrong_person",
      });
    }
    ledger.setQueueStatus({ id, status: "expired" });
    const before = ledger.getQueueRow(id)!;
    expect((await queue.moveQueueRowRoute(req({ workspace: "other" }), params(id))).status).toBe(
      409,
    );
    const restored = ledger.getQueueRow(id)!;
    expect(restored).toMatchObject({
      status: "expired",
      decision: before.decision,
      decided_at: before.decided_at,
      decided_by: before.decided_by,
      decided_by_member: before.decided_by_member,
      decision_reason: before.decision_reason,
    });
    expect(memberDecision(queue.toView(restored))).toBe(memberDecision(queue.toView(before)));
    expect(describeDecision(queue.toView(restored))).toBe(describeDecision(queue.toView(before)));
  }
});

it.each(["approved", "rejected", "expired"] as const)(
  "a failed move restores the full %s decision history",
  async (status) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-18T10:00:00Z"));
    vi.stubGlobal(
      "fetch",
      destination(() => Response.json({ error: "refused" }, { status: 409 })),
    );
    const id = row();
    if (status === "approved") {
      ledger.approveAllPending({ ids: [id], member: owner });
    } else if (status === "rejected") {
      ledger.setQueueStatus({
        id,
        status,
        decidedBy: "human",
        member: owner,
        decisionReason: "wrong_person",
      });
    } else {
      // Expired without ever being reviewed: the rollback must not stamp it reviewed.
      ledger.setQueueStatus({ id, status });
    }
    const before = ledger.getQueueRow(id)!;
    expect(before.reviewed_at).toBe(status === "expired" ? null : "2026-11-18T10:00:00.000Z");
    vi.setSystemTime(new Date("2026-11-18T11:00:00Z"));
    expect((await queue.moveQueueRowRoute(req({ workspace: "other" }), params(id))).status).toBe(
      409,
    );
    expect(ledger.getQueueRow(id)).toMatchObject({
      status,
      reviewed_at: before.reviewed_at,
      decision: before.decision,
      decided_at: before.decided_at,
      decided_by: before.decided_by,
      decided_by_member: before.decided_by_member,
      decision_reason: before.decision_reason,
    });
  },
);

it("refuses approval and a second move while a move is in flight; the refused move restores the row", async () => {
  const id = row();
  const before = ledger.getQueueRow(id)!;
  let release!: (response: Response) => void;
  const paused = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const imports = vi
    .fn()
    .mockImplementationOnce(() => {
      reached();
      return paused;
    })
    .mockResolvedValueOnce(Response.json({ error: "refused" }, { status: 409 }));
  vi.stubGlobal("fetch", destination(imports));
  const staleRevision = seen(id);
  const first = queue.moveQueueRowRoute(req({ workspace: "other" }), params(id));
  // A failed assertion must not leave the move in flight for the next test.
  try {
    await waiting;
    const reservation = ledger.getQueueRow(id)!;
    const reviewed = { revision: reservation.revision, reviewedReservation: reservation.notes };
    for (const body of [
      { reason: "fit", revision: staleRevision },
      { reason: "fit", ...reviewed },
    ]) {
      const refused = await queue.approveQueueRoute(req(body, "/api/queue", owner), params(id));
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: string }).error).toMatch(/has not heard back/);
    }
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: reservation.notes });
    expect((await queue.moveQueueRowRoute(req({ workspace: "other" }), params(id))).status).toBe(
      409,
    );
  } finally {
    release(Response.json({ error: "refused" }, { status: 409 }));
  }
  expect((await first).status).toBe(409);
  expect(ledger.getQueueRow(id)).toMatchObject({
    status: "pending",
    notes: before.notes,
    decision: before.decision,
    decided_by_member: before.decided_by_member,
  });
});
it("a move whose answer was lost holds the row until the destination says how it ended", async () => {
  const id = row();
  vi.stubGlobal(
    "fetch",
    destination(() => Response.json({}, { status: 500 })),
  );
  expect((await queue.moveQueueRowRoute(req({ workspace: "other" }), params(id))).status).toBe(500);
  const held = ledger.getQueueRow(id)!;
  expect(held.status).toBe("rejected");
  const reviewed = { revision: held.revision, reviewedReservation: held.notes };
  const approve = (body: unknown) =>
    queue.approveQueueRoute(req(body, "/api/queue", owner), params(id));
  const check = async () =>
    (await (await queue.checkQueueMoveRoute(req({}, "/api/queue", owner), params(id))).json()) as {
      unreported: number;
    };

  const refused = await approve(reviewed);
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { error: string }).error).toMatch(/has not heard back/);
  expect(await check()).toMatchObject({ unreported: 1 });
  expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).not.toContain(id);

  // The destination answers: the import never landed, and now never will.
  moveOutcome = "refused";
  // Asked later, when the move is past its mover's own wait.
  const raw = new Database(join(configDir(), "ledger.sqlite"));
  try {
    raw
      .query("UPDATE queue_moves SET started_at = ? WHERE queue_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), id);
  } finally {
    raw.close();
  }
  expect(await check()).toMatchObject({ unreported: 0 });
  const restored = ledger.getQueueRow(id)!;
  expect(restored.status).toBe("pending");
  expect((await approve({ revision: restored.revision })).status).toBe(200);
  expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", decided_by_member: owner });
});
it("a destination that cannot say how a move ended, as a ledger put back from a backup, settles nothing", async () => {
  const id = row();
  moveOutcome = "unknown";
  vi.stubGlobal(
    "fetch",
    destination(() => Response.json({}, { status: 500 })),
  );
  expect((await queue.moveQueueRowRoute(req({ workspace: "other" }), params(id))).status).toBe(500);
  const [move] = read("SELECT move_id, started_at FROM queue_moves WHERE queue_id = ?", id);
  // The destination is told when the move began: it answers only for moves it could not have lost.
  expect(moveAsks).toEqual([
    {
      moveId: move!["move_id"],
      toWorkspace: "other",
      startedAt: move!["started_at"],
      session: "other-session",
    },
  ]);
  const raw = new Database(join(configDir(), "ledger.sqlite"));
  try {
    raw
      .query("UPDATE queue_moves SET started_at = ? WHERE queue_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), id);
  } finally {
    raw.close();
  }
  const held = ledger.getQueueRow(id)!;
  const checked = await queue.checkQueueMoveRoute(req({}, "/api/queue", owner), params(id));
  expect(await checked.json()).toMatchObject({ unreported: 1 });
  expect(read("SELECT state FROM queue_moves WHERE queue_id = ?", id)).toEqual([
    { state: "pending" },
  ]);
  const approval = await queue.approveQueueRoute(
    req({ revision: held.revision, reviewedReservation: held.notes }, "/api/queue", owner),
    params(id),
  );
  expect(approval.status).toBe(409);
  expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: held.notes });
});
it.each([
  ["restarted since, as on a ledger put back from a backup with every file beside it", "restarted"],
  ["on a build that names no session", undefined],
] as const)(
  "a destination server %s cannot tell the source that a move never landed",
  async (_what, session) => {
    const id = row();
    vi.stubGlobal(
      "fetch",
      destination(() => Response.json({}, { status: 500 })),
    );
    // The same ledger answers refused, from another open handle than the move was sent to.
    moveOutcome = "refused";
    moveSession = session as string;
    expect((await queue.moveQueueRowRoute(req({ workspace: "other" }), params(id))).status).toBe(
      500,
    );
    expect(
      read("SELECT state, destination_session FROM queue_moves WHERE queue_id = ?", id),
    ).toEqual([{ state: "pending", destination_session: "other-session" }]);
    const raw = new Database(join(configDir(), "ledger.sqlite"));
    try {
      raw
        .query("UPDATE queue_moves SET started_at = ? WHERE queue_id = ?")
        .run(new Date(Date.now() - 60_000).toISOString(), id);
    } finally {
      raw.close();
    }
    const held = ledger.getQueueRow(id)!;
    const checked = await queue.checkQueueMoveRoute(req({}, "/api/queue", owner), params(id));
    expect(await checked.json()).toMatchObject({ unreported: 1 });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: held.notes });
    const approval = await queue.approveQueueRoute(
      req({ revision: held.revision, reviewedReservation: held.notes }, "/api/queue", owner),
      params(id),
    );
    expect(approval.status).toBe(409);

    // That it landed is on the ledger itself: any session of it is believed.
    moveOutcome = "imported";
    expect(
      await (await queue.checkQueueMoveRoute(req({}, "/api/queue", owner), params(id))).json(),
    ).toMatchObject({ unreported: 0 });
    expect(read("SELECT state FROM queue_moves WHERE queue_id = ?", id)).toEqual([
      { state: "imported" },
    ]);
  },
);
it.each([
  ["refused", "failed", "pending"],
  ["imported", "imported", "rejected"],
  ["unknown", "pending", "rejected"],
] as const)(
  "an older build's move whose answer was lost is settled by asking its destination about the row: %s",
  async (word, state, status) => {
    const id = row();
    const before = ledger.getQueueRow(id)!;
    const note = "moved to other #0a0b0c0d";
    const startedAt = new Date(Date.now() - 86_400_000).toISOString();
    // That build's reservation: no destination, no destination ledger, and no id sent with the import.
    ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human", notes: note });
    const raw = new Database(join(configDir(), "ledger.sqlite"));
    try {
      raw
        .query(
          "INSERT INTO queue_moves (move_id, queue_id, state, started_at, restore_json, reserved_note) VALUES (?, ?, 'pending', ?, ?, ?)",
        )
        .run(
          `legacy-lost-${id}`,
          id,
          startedAt,
          JSON.stringify({ status: "pending", notes: before.notes, revision: before.revision }),
          note,
        );
    } finally {
      raw.close();
    }
    moveOutcome = word;
    vi.stubGlobal(
      "fetch",
      destination(() => Response.json({}, { status: 500 })),
    );
    const checked = await queue.checkQueueMoveRoute(req({}, "/api/queue", owner), params(id));
    expect(await checked.json()).toMatchObject({ unreported: word === "unknown" ? 1 : 0 });
    expect(moveAsks).toEqual([
      {
        legacy: {
          workspace: currentWorkspaceName(),
          queueId: id,
          playName: "show-hn",
          dedupeKey: before.dedupe_key,
        },
        toWorkspace: "other",
        startedAt,
      },
    ]);
    expect(read("SELECT state FROM queue_moves WHERE queue_id = ?", id)).toEqual([{ state }]);
    const after = ledger.getQueueRow(id)!;
    expect(after.status).toBe(status);
    const approval = await queue.approveQueueRoute(
      req({ revision: after.revision, reviewedReservation: after.notes }, "/api/queue", owner),
      params(id),
    );
    // Restored, it is reviewed like any row; unanswered, it stays held; imported, a person may take it back.
    expect(approval.status).toBe(word === "unknown" ? 409 : 200);
  },
);
it.each(["imports", "refuses"] as const)(
  "an older build's move, which names no destination, holds the row until that build records that its destination %s",
  async (outcome) => {
    const id = row();
    const before = ledger.getQueueRow(id)!;
    const note = "moved to other #0a0b0c0d";
    // The merge-base build's reservation: its record names no destination to ask.
    ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human", notes: note });
    const raw = new Database(join(configDir(), "ledger.sqlite"));
    try {
      raw
        .query(
          "INSERT INTO queue_moves (move_id, queue_id, state, started_at, restore_json, reserved_note) VALUES (?, ?, 'pending', ?, ?, ?)",
        )
        .run(
          `legacy-${id}`,
          id,
          new Date(Date.now() - 86_400_000).toISOString(),
          JSON.stringify({ status: "pending", notes: before.notes, revision: before.revision }),
          note,
        );
      // As a page that reads the row now would send its approval.
      const approve = () =>
        queue.approveQueueRoute(
          req({ revision: seen(id), reviewedReservation: note }, "/api/queue", owner),
          params(id),
        );
      expect((await approve()).status).toBe(409);
      expect(
        (await (
          await queue.checkQueueMoveRoute(req({}, "/api/queue", owner), params(id))
        ).json()) as { unreported: number },
      ).toMatchObject({ unreported: 1 });

      // That build's settlement: it records an outcome on a pending move only.
      raw
        .query(
          "UPDATE queue_moves SET state = ? WHERE move_id = ? AND queue_id = ? AND state = 'pending'",
        )
        .run(outcome === "imports" ? "imported" : "failed", `legacy-${id}`, id);
      if (outcome === "refuses") {
        expect(
          ledger.restoreQueueMoveIf({ ...before, id, reservedNotes: note, status: "pending" }),
        ).toBe(true);
        expect(ledger.getQueueRow(id)!.status).toBe("pending");
        return;
      }
      // Imported: the source stays rejected until a person reads the reservation and takes it
      // back; an approval read before the import refuses.
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: note });
      expect(
        (
          await queue.approveQueueRoute(
            req({ revision: before.revision, reviewedReservation: note }, "/api/queue", owner),
            params(id),
          )
        ).status,
      ).toBe(409);
      expect((await approve()).status).toBe(200);
    } finally {
      raw.close();
    }
  },
);
it("refuses to reject a row while it is being sent, and takes a stopped sender's leftover", async () => {
  const id = row();
  ledger.setQueueStatus({ id, status: "approved", member: owner });
  ledger.claimQueueSendingMarker({ id, startedAtIso: new Date().toISOString() });
  const reject = () => queue.rejectQueueRoute(req({}, "/api/queue", owner), params(id));
  const refused = await reject();
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { error: string }).error).toMatch(/being sent right now/);
  expect(ledger.getQueueRow(id)!.status).toBe("approved");
  const raw = new Database(join(configDir(), "ledger.sqlite"));
  try {
    raw
      .query("UPDATE target_queue SET send_started_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 16 * 60_000).toISOString(), id);
  } finally {
    raw.close();
  }
  expect((await reject()).status).toBe(200);
  expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", send_started_at: null });
});
it("does not ask a destination about a move younger than its mover's own wait", async () => {
  const id = row();
  const answer = vi.fn(() => Response.json({}, { status: 500 }));
  vi.stubGlobal("fetch", destination(answer));
  // Reserved by another server whose import is still on its way.
  ledger.reserveQueueMove({
    moveId: `young-${id}`,
    destination: "other",
    destinationLedger: "other-ledger",
    id,
    notes: "moved to other #0a0b0c0d",
  });
  moveOutcome = "refused";
  const checked = (await (
    await queue.checkQueueMoveRoute(req({}, "/api/queue", owner), params(id))
  ).json()) as { unreported: number };
  expect(checked).toMatchObject({ unreported: 1 });
  expect(ledger.getQueueRow(id)!.status).toBe("rejected");
});
it("an approval refused for an unreported move never asks its destination", async () => {
  const id = row();
  const asked = destination(() => Response.json({}, { status: 500 }));
  vi.stubGlobal("fetch", asked);
  ledger.reserveQueueMove({
    moveId: `unasked-${id}`,
    destination: "other",
    destinationLedger: "other-ledger",
    id,
    notes: "moved to other #0a0b0c0d",
  });
  // Past its mover's wait, and the destination would answer refused: asking would end the move.
  const raw = new Database(join(configDir(), "ledger.sqlite"));
  try {
    raw
      .query("UPDATE queue_moves SET started_at = ? WHERE queue_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), id);
  } finally {
    raw.close();
  }
  moveOutcome = "refused";
  const held = ledger.getQueueRow(id)!;
  const refused = await queue.approveQueueRoute(
    req({ revision: held.revision, reviewedReservation: held.notes }, "/api/queue", owner),
    params(id),
  );
  expect(refused.status).toBe(409);
  expect(asked).not.toHaveBeenCalled();
  expect(ledger.hasPendingMove(id)).toBe(true);
  expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: held.notes });
});
it("a Send click and a rejection leave a marker inside the drain's 15-minute window alone", async () => {
  const id = row();
  draft(id);
  ledger.setQueueStatus({ id, status: "approved", member: owner });
  // A drain's claim from ten minutes ago: its send may still be running.
  const marker = new Date(Date.now() - 10 * 60_000).toISOString();
  expect(ledger.claimQueueSendingMarker({ id, startedAtIso: marker })).toBe(true);
  const send = await queue.sendDraftRoute(req({ confirmStale: true }), params(id));
  expect(send.status).toBe(409);
  expect(((await send.json()) as { error: string }).error).toMatch(/already sending/);
  expect((await queue.rejectQueueRoute(req({}, "/api/queue", owner), params(id))).status).toBe(409);
  expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", send_started_at: marker });
});
it("a cold boot leaves the marker of a drain still running in another process, and no Send click sends beside it", async () => {
  const id = row();
  draft(id);
  ledger.setQueueStatus({ id, status: "approved", member: owner });
  const marker = new Date().toISOString();
  // A CLI drain on this ledger: it claimed the row, and its provider request has not answered.
  const drain = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { getLedger } from "@oneshot-gtm/core";
       const [id, startedAtIso] = process.argv.slice(1);
       console.log(getLedger().claimQueueSendingMarker({ id: Number(id), startedAtIso }));
       setInterval(() => {}, 1000);`,
      String(id),
      marker,
    ],
    { env: process.env, stdout: "pipe", stderr: "inherit" },
  );
  // The dashboard's cold boot, as bin.ts runs it.
  const boot = () =>
    ledger.sweepStaleQueueSends({ now: new Date(), maxAgeMs: 0 }).filter((s) => s.id === id);
  try {
    const claimed = await drain.stdout.getReader().read();
    expect(new TextDecoder().decode(claimed.value).trim()).toBe("true");
    expect(boot()).toEqual([]);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", send_started_at: marker });
    const send = await queue.sendDraftRoute(req({ confirmStale: true }), params(id));
    expect(send.status).toBe(409);
    expect(((await send.json()) as { error: string }).error).toMatch(/already sending/);
  } finally {
    drain.kill("SIGKILL");
    await drain.exited;
  }
  // Its process is gone: the marker is a stopped sender's, and the next boot clears it.
  expect(boot()).toMatchObject([{ id, startedAt: marker, actuallySent: false }]);
  expect(ledger.getQueueRow(id)!.send_started_at).toBeNull();
}, 60_000);
it("an imported move leaves the source to an explicit reviewed approval", async () => {
  const id = row();
  const staleRevision = seen(id);
  vi.stubGlobal(
    "fetch",
    destination(() => Response.json({ queueId: 7 })),
  );
  expect((await queue.moveQueueRowRoute(req({ workspace: "other" }), params(id))).status).toBe(200);
  const held = ledger.getQueueRow(id)!;
  expect((await queue.approveQueueRoute(req({ revision: staleRevision }), params(id))).status).toBe(
    409,
  );
  expect(ledger.getQueueRow(id)!.status).toBe("rejected");
  expect(
    (
      await queue.approveQueueRoute(
        req({ revision: held.revision, reviewedReservation: held.notes }),
        params(id),
      )
    ).status,
  ).toBe(200);
  expect(ledger.getQueueRow(id)!.status).toBe("approved");
});
it("send draft preserves another member's approval and draft editor", async () => {
  const id = row();
  ledger.setQueueStatus({ id, status: "approved", member: owner });
  expect((await queue.regenerateDraftRoute(req({}, "/api/queue", owner), params(id))).status).toBe(
    200,
  );
  expect(queue.toView(ledger.getQueueRow(id)!).lastDraft?.editedBy).toBe(owner);
  expect(ledger.getQueueRow(id)!.status).toBe("pending");
  expect((await queue.sendDraftRoute(req({ confirmStale: true }), params(id))).status).toBe(409);
  expect(
    (await queue.approveQueueRoute(req({ revision: seen(id) }, "/api/queue", owner), params(id)))
      .status,
  ).toBe(200);
  expect((await queue.sendDraftRoute(req({ confirmStale: true }), params(id))).status).toBe(200);
  expect(ledger.getQueueRow(id)).toMatchObject({
    status: "sent",
    decided_by: "human",
    decided_by_member: owner,
    sent_by_member: member,
  });
  const saved = ledger.getQueueRow(id)!;
  const view = queue.toView(saved);
  expect(view.lastDraft?.editedBy).toBe(owner);
  expect(memberDecision(view)).toBe(`Sent by ${member}`);
  expect(describeDecision(view)).toBe(`approved by ${owner}`);
  expect(
    buildProspectTimeline({
      rows: [saved],
      sequenceEvents: [],
      replies: [],
      channelEvents: [],
      outcomes: [],
    }).find((event) => event.kind === "decided")?.label,
  ).toBe(`approved by ${owner}`);
  expect((await queue.approveQueueRoute(req(), params(id))).status).toBe(409);
  expect(ledger.getQueueRow(id)).toMatchObject({
    decided_by_member: owner,
    sent_by_member: member,
  });
});
it("an unattended send shows no sender while retaining the approval member", () => {
  const id = row();
  ledger.approveAllPending({ member: owner });
  ledger.setQueueStatus({ id, status: "sent" });
  const view = queue.toView(ledger.getQueueRow(id)!);
  expect(view).toMatchObject({ decidedByMember: owner, sentByMember: null });
  expect(memberDecision(view)).toBeNull();
  expect(describeDecision(view)).toBe(`approved by ${owner} (bulk)`);
});
it("mark sent records the member once; a retry cannot replace the sender", async () => {
  const id = row(true);
  ledger.setQueueStatus({ id, status: "approved", member: owner });
  draft(id);
  expect((await queue.markSentRoute(req(), params(id))).status).toBe(200);
  expect((await queue.markSentRoute(req({}, "/api/queue", owner), params(id))).status).toBe(200);
  expect(ledger.getQueueRow(id)).toMatchObject({
    status: "sent",
    decided_by_member: owner,
    sent_by_member: member,
  });
  expect(ledger.listSequenceEventsForProspect(ledger.getQueueRow(id)!.prospect_id!)).toHaveLength(
    1,
  );
});
it("regenerate stamps the saved draft without changing its approver", async () => {
  const id = row(true);
  ledger.setQueueStatus({ id, status: "approved", member: owner });
  expect((await queue.regenerateDraftRoute(req(), params(id))).status).toBe(200);
  const saved = ledger.getQueueRow(id)!;
  expect(JSON.parse(saved.last_draft_json!)).toMatchObject({ editedBy: member });
  expect(saved.decided_by_member).toBe(owner);
});
it("queue and cadence offer edits retain the member and remain protected from machine rewriting", async () => {
  const id = row();
  expect((await queueOfferRoute(req({ offer: "Plan tomorrow's work." }), params(id))).status).toBe(
    200,
  );
  const offer = JSON.parse(ledger.getQueueRow(id)!.payload_json).offer;
  expect(offer.editedBy).toBe(member);
  expect(offerIsCurrent(offer, "changed-input")).toBe(true);
  expect(offerHoldsSend({ ...offer, relevance: "weak" })).toBe(false);
  const prospectId = ledger.upsertProspect({ email: `cadence${serial}@example.com`, name: "Ada" });
  ledger.enrollCadence({ prospectId, playName: "show-hn", nextDueAt: new Date().toISOString() });
  expect(
    (
      await cadenceOfferRoute(
        req({ offer: "Plan next week's work." }, "/api/cadence?play=show-hn"),
        params(prospectId),
      )
    ).status,
  ).toBe(200);
  expect(JSON.parse(ledger.getCadence(prospectId, "show-hn")!.offer_json!).offer.editedBy).toBe(
    member,
  );
});
it("code answer approval and dismissal store the requesting member", async () => {
  for (const action of ["approve", "dismiss"] as const) {
    const id = ledger.codeAnswers.capture({
      question: `${action}: how does the queue work?`,
      threadKey: action,
    })!.record.id;
    ledger.codeAnswers.recordDerive(id, {
      status: "pending",
      answer: "It holds drafts for review.",
      files: [],
      commit: "test-commit",
      promptVersion: "test",
      digest: "test",
    });
    const response =
      action === "approve"
        ? await answers.approveCodeAnswerRoute(req(), { id })
        : answers.dismissCodeAnswerRoute(req(), { id });
    expect(response.status).toBe(200);
    expect(read("SELECT decided_by FROM code_answers WHERE id = ?", id)).toEqual([
      { decided_by: member },
    ]);
  }
});
it("inbox autosave records the most recent editor", async () => {
  const body = {
    threadKey: "member-thread",
    inboundEmailId: "message",
    toEmail: "ada@example.com",
    subject: "Hi",
    body: "Thanks for asking.",
  };
  expect((await saveDraftRoute(req(body))).status).toBe(200);
  expect(read("SELECT edited_by FROM inbox_drafts WHERE thread_key = ?", body.threadKey)).toEqual([
    { edited_by: member },
  ]);
  expect((await saveDraftRoute(req(body, "/api/inbox", owner))).status).toBe(200);
  expect(read("SELECT edited_by FROM inbox_drafts WHERE thread_key = ?", body.threadKey)).toEqual([
    { edited_by: owner },
  ]);
});
it("setup and each play config save append member, section and time; invalid saves append nothing", async () => {
  const start = new Date().toISOString();
  expect((await setup(req({ founderName: "Mia" }))).status).toBe(200);
  const play = "new-business";
  const days = defaultSequence(play)!.steps.map((_, i) => i + 1);
  for (const body of [{ directMail: null }, { days }, { days: null }]) {
    expect((await setCadenceRoute(req(body), { name: play })).status).toBe(200);
  }
  const audit = read("SELECT member, section, changed_at FROM config_changes ORDER BY id");
  expect(audit.map((r) => [r.member, r.section])).toEqual([
    [member, "setup"],
    [member, "plays.new-business.directMail"],
    [member, "plays.new-business.cadence"],
    [member, "plays.new-business.cadence"],
  ]);
  expect(
    audit.every(
      (r) => String(r.changed_at) >= start && String(r.changed_at) <= new Date().toISOString(),
    ),
  ).toBe(true);
  expect((await setCadenceRoute(req({ days: [-1] }), { name: play })).status).toBe(400);
  expect(read("SELECT id FROM config_changes")).toHaveLength(4);
});
