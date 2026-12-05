import { beforeEach, describe, expect, it, vi } from "vitest";

// GET /api/queue/:id feeds the /prospects drawer. The contracts: a row with no
// prospect_id still finds its prospect by payload email, the response never
// carries a reply body, and approve refuses a sent row (drain would re-send).

const queueRows = new Map<number, Record<string, unknown>>();
const prospectsByEmail = new Map<string, { id: number }>();
const prospectsById = new Map<number, Record<string, unknown>>();
const statusCalls: Array<Record<string, unknown>> = [];
/** Every delivery read, in order: `events:<sequenceEventIds>`. */
const deliveryCalls: string[] = [];
let eventDeliveries = new Map<number, Record<string, unknown>>();
/** Every reply probe the approve guard made, by prospect id. */
const repliedProbes: number[] = [];
const sameStepEvents = [
  {
    id: 7,
    prospect_id: 45,
    play_name: "show-hn",
    step_index: 0,
    channel: "email",
    status: "sent",
    metadata_json: null,
    created_at: "2026-09-02 09:00:00",
  },
  {
    id: 8,
    prospect_id: 45,
    play_name: "show-hn",
    step_index: 0,
    channel: "email",
    status: "sent",
    metadata_json: null,
    created_at: "2026-09-09 09:00:00",
  },
];

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ({
      getQueueRow: (id: number) => queueRows.get(id) ?? null,
      findProspectByEmail: (email: string) => prospectsByEmail.get(email.toLowerCase()) ?? null,
      getProspectById: (id: number) => prospectsById.get(id) ?? null,
      listCadencesForProspect: () => [],
      // viewsForRows' bulk prior-step fetch, reached with an empty pair list.
      listSequenceEventsForCadences: () => new Map(),
      // The conversation view's filtered getter; the approve guard reads it.
      listSequenceEventsForProspect: () => [],
      // The history reads every status, including the bounced step.
      sendDelivery: {
        forSequenceEvents: (ids: number[]) => {
          deliveryCalls.push(`events:${ids.join(",")}`);
          return new Map(
            ids.flatMap((id) => (eventDeliveries.has(id) ? [[id, eventDeliveries.get(id)]] : [])),
          );
        },
      },
      // The approve guard's one-read probe (#929); prospect 44 has the human reply below.
      prospectHasReplied: (id: number) => {
        repliedProbes.push(id);
        return id === 44;
      },
      listAllSequenceEventsForProspect: (id: number) =>
        id === 45
          ? sameStepEvents
          : id === 44
            ? [
                {
                  id: 2,
                  prospect_id: 44,
                  play_name: "show-hn",
                  step_index: 1,
                  channel: "email",
                  status: "bounced",
                  metadata_json: JSON.stringify({ subject: "following up" }),
                  created_at: "2026-09-04 09:00:00",
                },
                {
                  id: 1,
                  prospect_id: 44,
                  play_name: "show-hn",
                  step_index: 0,
                  channel: "email",
                  status: "sent",
                  metadata_json: JSON.stringify({ subject: "quick one", label: "intro" }),
                  created_at: "2026-09-02 09:00:00",
                },
              ]
            : [],
      listInboxRepliesForProspect: (id: number) =>
        id === 44
          ? [
              {
                id: "m1",
                thread_key: "t",
                prospect_id: 44,
                play_name: "show-hn",
                from_email: "grace@x.example",
                subject: "Re: quick one",
                body: "SECRET BODY TEXT",
                received_at: "2026-09-03T12:00:00.000Z",
                source_identity_id: null,
                thread_id: null,
                message_id: null,
                kind: "human",
                intent: "interested",
                intent_reason: null,
                created_at: "2026-09-03T12:00:00.000Z",
              },
            ]
          : [],
      listChannelEventsForProspect: () => [],
      listDealOutcomesForProspect: () => [],
      suppressionFor: (email: string) => (email === "bounced@x.example" ? { kind: "hard" } : null),
      contactSuppressionFor: (email: string) =>
        email === "grace@x.example" ? { kind: "unsubscribe", received_at: "x" } : null,
      breakupReviveHoldFor: () => null,
      setQueueStatus: (input: Record<string, unknown>) => {
        statusCalls.push(input);
      },
      // As the ledger does: the approval lands only on the revision it names.
      approveQueueRowAsReviewed: ({ revision, ...decision }: Record<string, unknown>) => {
        const current = queueRows.get(decision["id"] as number) as
          | { revision?: number }
          | undefined;
        if (!current || (current.revision ?? 0) !== revision) return "changed";
        statusCalls.push({ ...decision, status: "approved", decidedBy: "human" });
        return "approved";
      },
    }),
  };
});

const { approveQueueRoute, queueRowDetailRoute } = await import("../src/api/queue.ts");

const row = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  id: 9,
  play_name: "show-hn",
  payload_json: JSON.stringify({ founderName: "grace_h", founderEmail: "Grace@X.example" }),
  dedupe_key: "k",
  source: "find:show-hn",
  status: "sent",
  found_at: "2026-09-01 10:00:00",
  reviewed_at: null,
  sent_at: "2026-09-02T09:00:00.000Z",
  notes: null,
  prospect_id: null,
  last_draft_json: null,
  last_drafted_at: null,
  drain_claimed_at: null,
  send_started_at: null,
  priority_json: null,
  decision: "approve",
  decided_at: "2026-09-01T11:00:00.000Z",
  decided_by: "human",
  ...overrides,
});

async function detail(id: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = queueRowDetailRoute(new Request(`http://x/api/queue/${id}`), { id });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("queueRowDetailRoute", () => {
  it("rejects a bad id and reports a missing row", async () => {
    expect((await detail("abc")).status).toBe(400);
    expect((await detail("404")).status).toBe(404);
  });

  it("resolves the prospect by payload email when prospect_id is null", async () => {
    queueRows.set(9, row({}));
    prospectsByEmail.set("grace@x.example", { id: 44 });
    prospectsById.set(44, {
      id: 44,
      name: "Grace H",
      email: "grace@x.example",
      company: "Navy",
      title: "CTO",
      linkedin_url: null,
      dossier_json: '{"person":{}}',
      icp_verdict: "reject",
      icp_verdict_reason: "not a builder",
      created_at: "2026-08-01 00:00:00",
    });
    const { status, body } = await detail("9");
    expect(status).toBe(200);
    expect(body["row"]).toMatchObject({
      id: 9,
      decision: "approve",
      decidedBy: "human",
      prospect: { id: 44, linkedBy: "email", hasDossier: true, icpVerdict: "reject" },
    });
    expect(body["prospect"]).toMatchObject({ id: 44, email: "grace@x.example", company: "Navy" });
    expect(body["flags"]).toEqual({
      replied: true,
      bounced: false,
      contactSuppressed: "unsubscribe",
      breakupHold: false,
      icpReject: true,
    });
    const timeline = body["timeline"] as Array<Record<string, unknown>>;
    expect(timeline.map((e) => e["kind"])).toEqual([
      "sequence", // 2026-09-04. The bounced step, visible in history
      "reply", // 2026-09-03
      "sequence", // 2026-09-02 09:00 (SQLite format, normalised)
      "sent", // 2026-09-02 09:00 ISO: same instant, later insertion first
      "decided",
      "surfaced",
    ]);
    expect(timeline[0]).toMatchObject({ label: "email step 2 · bounced" });
    expect(timeline[1]).toMatchObject({ label: "reply · interested", detail: "Re: quick one" });
    expect((body["flags"] as Record<string, unknown>)["replied"]).toBe(true);
    expect(JSON.stringify(body)).not.toContain("SECRET BODY TEXT");
  });

  it("reads the delivery checks of every sequence event in one read, not one per event (#929)", async () => {
    queueRows.set(9, row({}));
    prospectsByEmail.set("grace@x.example", { id: 44 });
    prospectsById.set(44, { id: 44, name: "Grace H", email: "grace@x.example" });
    const duplicate = {
      status: "duplicate",
      expected: 1,
      observed: 2,
      deliveredAt: ["2026-09-02T09:00:05.000Z", "2026-09-02T09:00:09.000Z"],
      sentAt: "2026-09-02T09:00:00.000Z",
      checkedAt: "2026-09-02T09:10:00.000Z",
      transport: "gmail",
      identity: "me@x.example",
      error: null,
      keyed: true,
    };
    eventDeliveries = new Map([[1, duplicate]]);
    deliveryCalls.length = 0;
    try {
      const { body } = await detail("9");
      // Both of prospect 44's events (ids 2 and 1, newest first), one read.
      expect(deliveryCalls).toEqual(["events:2,1"]);
      const timeline = body["timeline"] as Array<Record<string, unknown>>;
      const notes = timeline.filter((e) => e["label"] === "delivered 2× by the mail provider");
      // Attributed to step 1 (event 1): the one check, dated by its last delivery.
      expect(notes).toEqual([
        {
          at: "2026-09-02T09:00:09.000Z",
          kind: "sequence",
          label: "delivered 2× by the mail provider",
          detail: "09:00:05, 09:00:09 UTC",
          playName: "show-hn",
          channel: "email",
        },
      ]);
    } finally {
      eventDeliveries = new Map();
    }
  });

  it("keeps each event's own check when two of the prospect's events share a play|step (#929)", async () => {
    queueRows.set(13, row({ id: 13, payload_json: JSON.stringify({ email: "two@x.example" }) }));
    prospectsByEmail.set("two@x.example", { id: 45 });
    prospectsById.set(45, { id: 45, name: "Two Steps", email: "two@x.example" });
    const duplicate = {
      status: "duplicate",
      expected: 1,
      observed: 2,
      deliveredAt: ["2026-09-09T09:00:05.000Z"],
      sentAt: "2026-09-09T09:00:00.000Z",
      checkedAt: "2026-09-09T09:10:00.000Z",
      transport: "gmail",
      identity: "me@x.example",
      error: null,
      keyed: true,
    };
    // A play|step-keyed map would hand event 8's check to event 7 as well;
    // the read is keyed by event id, so the duplicate is the re-run's alone.
    eventDeliveries = new Map([[8, duplicate]]);
    deliveryCalls.length = 0;
    try {
      const { body } = await detail("13");
      expect(deliveryCalls).toEqual(["events:7,8"]);
      const timeline = body["timeline"] as Array<Record<string, unknown>>;
      expect(
        timeline.filter((e) => e["label"] === "delivered 2× by the mail provider"),
      ).toHaveLength(1);
    } finally {
      eventDeliveries = new Map();
    }
  });

  it("reads the ICP verdict off the payload when the row never became a prospect", async () => {
    queueRows.set(
      12,
      row({
        id: 12,
        status: "rejected",
        sent_at: null,
        payload_json: JSON.stringify({ name: "N", icpVerdict: "reject", icpVerdictReason: "host" }),
      }),
    );
    const { body } = await detail("12");
    expect(body["prospect"]).toBeNull();
    expect((body["flags"] as Record<string, unknown>)["icpReject"]).toBe(true);
  });

  it("returns a detached row (no prospect) with empty history and clean flags", async () => {
    queueRows.set(10, row({ id: 10, payload_json: JSON.stringify({ postUrl: "https://a.b/c" }) }));
    const { body } = await detail("10");
    expect(body["prospect"]).toBeNull();
    expect((body["row"] as Record<string, unknown>)["prospect"]).toBeNull();
    expect((body["timeline"] as unknown[]).map((e) => (e as { kind: string }).kind)).toEqual([
      "sent",
      "decided",
      "surfaced",
    ]);
    expect(body["flags"]).toEqual({
      replied: false,
      bounced: false,
      contactSuppressed: null,
      breakupHold: false,
      icpReject: false,
    });
  });
});

/** An approve click from a page that read the row at the revision the fakes carry. */
const approvePost = (id: number, body: Record<string, unknown> = {}): Request =>
  new Request(`http://x/api/queue/${id}/approve`, {
    method: "POST",
    body: JSON.stringify({ revision: 0, ...body }),
  });

describe("approveQueueRoute status transitions", () => {
  beforeEach(() => {
    repliedProbes.length = 0;
    statusCalls.length = 0;
  });
  it("records a fit judgment when the body carries one, none otherwise, and refuses an unknown reason (#813)", async () => {
    queueRows.set(21, row({ id: 21, status: "pending", sent_at: null, decision: null }));
    let res = await approveQueueRoute(approvePost(21, { reason: "fit" }), { id: "21" });
    expect(res.status).toBe(200);
    expect(statusCalls.at(-1)).toMatchObject({ status: "approved", decisionReason: "fit" });
    res = await approveQueueRoute(approvePost(21), { id: "21" });
    expect(res.status).toBe(200);
    expect(statusCalls.at(-1)).toMatchObject({ status: "approved" });
    expect(statusCalls.at(-1)).not.toHaveProperty("decisionReason");
    res = await approveQueueRoute(approvePost(21, { reason: "bogus" }), { id: "21" });
    expect(res.status).toBe(400);
    // A negative fit label on an approval would poison the ICP evidence.
    res = await approveQueueRoute(approvePost(21, { reason: "wrong_audience" }), { id: "21" });
    expect(res.status).toBe(400);
    expect(statusCalls.filter((c) => c["decisionReason"] === "wrong_audience")).toEqual([]);
    // A body that cannot be read is refused rather than treated as reasonless.
    const before = statusCalls.length;
    res = await approveQueueRoute(
      new Request("http://x/api/queue/21/approve", { method: "POST", body: "{not json" }),
      { id: "21" },
    );
    expect(res.status).toBe(400);
    expect(statusCalls.length).toBe(before);
  });
  it("refuses with 409 so drain cannot re-send", async () => {
    queueRows.set(9, row({ status: "sent" }));
    const res = await approveQueueRoute(approvePost(9), {
      id: "9",
    });
    expect(res.status).toBe(409);
    expect(statusCalls).toEqual([]);
  });

  it("refuses to re-approve a rejected or expired row whose prospect has replied", async () => {
    // Row 13 resolves to prospect 44 by email, and 44 has a human reply on file.
    queueRows.set(13, row({ id: 13, status: "expired", sent_at: null }));
    const res = await approveQueueRoute(approvePost(13), { id: "13" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/replied/);
    expect(statusCalls).toEqual([]);
    // One probe of the ledger (#929), not three collections read in full.
    expect(repliedProbes).toEqual([44]);
  });

  it("approves an expired row when the prospect has not replied", async () => {
    queueRows.set(
      11,
      row({
        id: 11,
        status: "expired",
        sent_at: null,
        payload_json: JSON.stringify({ name: "New Prospect", email: "new@x.example" }),
      }),
    );
    const res = await approveQueueRoute(approvePost(11), { id: "11" });
    expect(res.status).toBe(200);
    expect(statusCalls).toEqual([{ id: 11, status: "approved", decidedBy: "human", member: null }]);
  });

  it("does not approve a CSV reservation while classification is in progress", async () => {
    queueRows.set(
      11,
      row({
        id: 11,
        status: "expired",
        source: "find:csv-import",
        notes: "CSV import: ICP classification in progress",
        sent_at: null,
      }),
    );
    const res = await approveQueueRoute(approvePost(11), { id: "11" });
    expect(res.status).toBe(409);
    expect(statusCalls).toEqual([]);
  });

  it("still approves a rejected row (the override path)", async () => {
    queueRows.set(
      11,
      row({
        id: 11,
        status: "rejected",
        sent_at: null,
        payload_json: JSON.stringify({ name: "Nobody Yet", email: "new@x.example" }),
      }),
    );
    const res = await approveQueueRoute(approvePost(11), {
      id: "11",
    });
    expect(res.status).toBe(200);
    expect(statusCalls).toEqual([{ id: 11, status: "approved", decidedBy: "human", member: null }]);
  });
});
