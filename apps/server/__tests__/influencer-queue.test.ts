import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "@oneshot-gtm/core";

// An influencer row's channel follows what the row carries (#1110): email when
// it has one, else X, where the draft is a DM the founder sends by hand. Real
// ledger, the production enqueue, drain and routes; only the model is stubbed.

const GOAL = "We carry one goal for your own project, and you post only if you like the result.";
const DM =
  "your no-show thread was right. i'd carry one goal for your project; post only if you like it. open to that?";

let ledger: Ledger;
const send = vi.fn();
const resolveContact = vi.fn();
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  getLedger: () => ledger,
  loadConfig: () => ({
    founderName: "Founder",
    productOneLiner: "a scheduling tool for clinics",
    influencerAsks: { goal: GOAL },
  }),
  sendEmail: (...args: unknown[]) => send(...args),
  isDraining: () => false,
}));
vi.mock("@oneshot-gtm/intel", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel")),
  complete: async () => ({ content: DM, provider: "t", model: "t" }),
}));
vi.mock("@oneshot-gtm/find", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/find")>("@oneshot-gtm/find")),
  // The import's background research: nothing this test reads.
  rederiveQueueRow: async () => ({ ok: false, reason: "not run" }),
  ensureQueueRowOffer: async (row: unknown) => row,
  resolveQueueContact: (...args: unknown[]) => resolveContact(...args),
}));

const { drainQueue } = await import("@oneshot-gtm/find");
const { resolveQueueContactRoute } = await import("../src/api/queue-contact.ts");
const {
  approveAllRoute,
  approveQueueRoute,
  importQueueRowRoute,
  importRederiveSettled,
  listQueueRoute,
  markSentRoute,
  regenerateDraftRoute,
  sendDraftRoute,
  setQueueChannelRoute,
  toView,
} = await import("../src/api/queue.ts");

const post = (path: string, body?: unknown) =>
  new Request(`http://127.0.0.1:4031/api/queue/${path}`, {
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const draft = { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true };

beforeEach(() => {
  ledger = new Ledger(":memory:");
  send.mockClear();
  resolveContact.mockReset();
});
afterEach(() => ledger.close());

describe("an influencer queue row", () => {
  it("resolving an approved clean X draft to email requires approval before the next drain", async () => {
    const id = ledger.enqueueTarget({
      playName: "influencer",
      dedupeKey: "github-stars:clinic/tools:dana-lee",
      source: "find:github-stars:clinic/tools",
      payload: {
        name: "Dana Lee",
        handle: "dana_lee",
        recentPosts: [`${new Date().toISOString().slice(0, 10)}: Text reminders cut no-shows.`],
      },
    })!;
    ledger.setQueueStatus({ id, status: "approved" });
    await drainQueue({ playName: "influencer", dryRun: false });
    const approved = ledger.getQueueRow(id)!;
    expect(approved).toMatchObject({ channel: "x", status: "approved" });
    expect(JSON.parse(approved.last_draft_json!)).toMatchObject({ body: DM, flags: [] });
    resolveContact.mockResolvedValue({ email: "dana@clinicnotes.example" });

    vi.useFakeTimers({ now: Date.now() + 16 * 60_000, toFake: ["Date"] });
    try {
      const response = await resolveQueueContactRoute(post(`${id}/resolve-contact`), {
        id: String(id),
      });
      expect(response.status).toBe(200);
      expect(resolveContact).toHaveBeenCalledTimes(1);
      const resolved = ledger.getQueueRow(id)!;
      expect(resolved).toMatchObject({
        channel: "email",
        status: "pending",
        reviewed_at: null,
        last_draft_json: null,
      });
      expect(JSON.parse(resolved.payload_json)).toMatchObject({
        email: "dana@clinicnotes.example",
      });
      expect(await drainQueue({ playName: "influencer", dryRun: false })).toMatchObject({
        drained: 0,
        sent: 0,
        errors: [],
      });
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an X DM of a play that makes an offer names the offer it was written from, through an offer edit to Mark sent", async () => {
    const first = {
      offer: "Audit your renewals",
      steps: "a list in a week",
      evidence: [],
      stage: "startup",
      level: "role",
    };
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      channel: "x",
      dedupeKey: "x:dana_lee",
      source: "find:show-hn",
      payload: { name: "Dana Lee", handle: "dana_lee", offer: first },
    })!;
    ledger.setQueueStatus({ id, status: "approved" });
    const key = ledger.offerVersionKey(first);
    const stored = () =>
      JSON.parse(ledger.getQueueRow(id)!.last_draft_json!) as Record<string, unknown>;
    // Drafted by the drain, then again by Regenerate: both name the offer given to the writer.
    expect(await drainQueue({ playName: "show-hn", dryRun: false })).toMatchObject({ errors: [] });
    expect(stored()).toMatchObject({ body: DM, offerKey: key });
    const again = await regenerateDraftRoute(post(`${id}/regenerate`), { id: String(id) });
    expect(again.status).toBe(200);
    expect(stored()).toMatchObject({ body: DM, offerKey: key });
    // The founder sends it by hand; the offer is edited before Mark sent.
    ledger.setQueueStatus({ id, status: "approved" });
    const edit = { id, patch: { offer: { offer: "Clean your pipeline" } } };
    // Past the drain's lease on the row, as an edit made later is.
    vi.useFakeTimers({ now: Date.now() + 16 * 60_000, toFake: ["Date"] });
    try {
      expect(ledger.patchLiveQueuePayload({ ...edit, discardDraftOnOfferChange: true })).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(stored()).toMatchObject({ body: DM, offerChanged: { offerKey: key } });
    expect((await markSentRoute(post(`${id}/mark-sent`), { id: String(id) })).status).toBe(200);
    const sent = ledger.getQueueRow(id)!;
    const [event] = ledger.listSequenceEventsForProspect(sent.prospect_id!);
    expect(JSON.parse(event!.metadata_json!)).toMatchObject({
      body: DM,
      offerKey: key,
      manual: true,
    });
  });

  it("with no email lands on X, is drafted as a DM, and leaves the queue only by Mark sent", async () => {
    const imported = await importQueueRowRoute(
      post("import", {
        playName: "influencer",
        dedupeKey: "x:dana_lee",
        source: "manual",
        payload: {
          name: "Dana Lee",
          handle: "dana_lee",
          recentPosts: [`${new Date().toISOString().slice(0, 10)}: Text reminders cut no-shows.`],
        },
        movedFrom: { workspace: "beta", queueId: 9 },
      }),
    );
    expect(imported.status).toBe(201);
    const { queueId: id } = (await imported.json()) as { queueId: number };
    await importRederiveSettled();
    expect(ledger.getQueueRow(id)!.channel).toBe("x");
    expect(toView(ledger.getQueueRow(id)!)).toMatchObject({ channel: "x", sender: "manual" });

    ledger.setQueueStatus({ id, status: "approved" });
    const drained = await drainQueue({ playName: "influencer", dryRun: false });
    expect(drained).toMatchObject({ drained: 1, sent: 0, errors: [] });
    const row = ledger.getQueueRow(id)!;
    const stored = JSON.parse(row.last_draft_json!) as Record<string, unknown>;
    expect(stored).toMatchObject({ subject: "X DM → @dana_lee", body: DM, askKey: "goal" });
    expect(stored["sent"]).toBe(false);
    // The play makes no offer: the draft names none.
    expect(stored).not.toHaveProperty("offerKey");
    expect(DM.length).toBeLessThanOrEqual(280);
    expect(row).toMatchObject({ channel: "x", status: "approved" });

    // The app has no sender for it: only the founder's own send is recorded.
    expect((await sendDraftRoute(post(`${id}/send-draft`), { id: String(id) })).status).toBe(400);
    expect(ledger.getQueueRow(id)!.status).toBe("approved");
    expect((await markSentRoute(post(`${id}/mark-sent`), { id: String(id) })).status).toBe(200);
    const sent = ledger.getQueueRow(id)!;
    expect(sent.status).toBe("sent");
    const events = ledger.listSequenceEventsForProspect(sent.prospect_id!);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ step_index: 0, channel: "x", play_name: "influencer" });
    expect(JSON.parse(events[0]!.metadata_json!)).toMatchObject({
      body: DM,
      influencerAsk: "goal",
      manual: true,
    });
    // The one follow-up is an email in the first email's thread: a DM has none.
    expect(ledger.getCadence(sent.prospect_id!, "influencer")).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("a flagged X draft is persisted as pending review in the real ledger", async () => {
    const id = ledger.enqueueTarget({
      playName: "influencer",
      dedupeKey: "x:dana_lee",
      source: "manual",
      payload: { name: "Dana Lee", handle: "dana_lee" },
    })!;
    ledger.setQueueStatus({ id, status: "approved" });
    expect(await drainQueue({ playName: "influencer", dryRun: false })).toMatchObject({
      drained: 1,
      sent: 0,
      errors: [],
    });
    const held = ledger.getQueueRow(id)!;
    expect(held).toMatchObject({ channel: "x", status: "pending", reviewed_at: null });
    expect(JSON.parse(held.last_draft_json!)).toMatchObject({
      body: DM,
      flags: ["influencer:no-recent-post"],
      sent: false,
    });
    expect(await drainQueue({ playName: "influencer", dryRun: false })).toMatchObject({
      drained: 0,
      sent: 0,
      errors: [],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("an email imported while the drain's lease holds the X row is refused, then moves the row once the lease is over", async () => {
    const payload = { name: "Dana Lee", handle: "dana_lee" };
    const id = ledger.enqueueTarget({
      playName: "influencer",
      dedupeKey: "x:dana_lee",
      source: "manual",
      payload,
    })!;
    ledger.setQueueStatus({ id, status: "approved" });
    await drainQueue({ playName: "influencer", dryRun: false });
    const drafted = ledger.getQueueRow(id)!;
    expect(drafted.drain_claimed_at).not.toBeNull();
    expect(drafted.last_draft_json).not.toBeNull();

    const reimport = () =>
      importQueueRowRoute(
        post("import", {
          playName: "influencer",
          dedupeKey: "x:dana_lee",
          source: "manual",
          payload: { ...payload, email: "dana@clinicnotes.example" },
          movedFrom: { workspace: "beta", queueId: 9 },
        }),
      );
    const refused = await reimport();
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toContain("being drafted");
    // Nothing moved: the row is as the drain left it, DM draft included.
    expect(ledger.getQueueRow(id)).toEqual(drafted);

    vi.useFakeTimers({ now: Date.now() + 16 * 60_000, toFake: ["Date"] });
    try {
      const setStatus = ledger.setQueueStatus.bind(ledger);
      vi.spyOn(ledger, "setQueueStatus").mockImplementation((input) => {
        // Even interruption before the route's status write leaves reapproval required.
        expect(ledger.getQueueRow(id)).toMatchObject({ channel: "email", status: "pending" });
        setStatus(input);
      });
      expect((await reimport()).status).toBe(200);
      await importRederiveSettled();
      const moved = ledger.getQueueRow(id)!;
      expect(moved).toMatchObject({ channel: "email", status: "pending", last_draft_json: null });
      expect(JSON.parse(moved.payload_json)).toMatchObject({ email: "dana@clinicnotes.example" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("an import refused because a drain claimed the row keeps the row's draft", async () => {
    const payload = { name: "Dana Lee", handle: "dana_lee" };
    const id = ledger.enqueueTarget({
      playName: "influencer",
      dedupeKey: "x:dana_lee",
      source: "manual",
      payload,
    })!;
    ledger.setQueueStatus({ id, status: "approved" });
    ledger.setQueueDraft({ id, draft });
    // A drain claimed the row; the import reads it under the same write lock it writes with.
    expect(ledger.dequeueApproved({ playName: "influencer" })).toHaveLength(1);
    const claimed = () => ledger.getQueueRow(id)!;

    const refused = await importQueueRowRoute(
      post("import", {
        playName: "influencer",
        dedupeKey: "x:dana_lee",
        source: "manual",
        payload: { ...payload, email: "dana@clinicnotes.example" },
        movedFrom: { workspace: "beta", queueId: 9 },
      }),
    );
    expect(refused.status).toBe(409);
    expect(claimed().drain_claimed_at).not.toBeNull();
    expect(claimed()).toMatchObject({ channel: "x", status: "approved" });
    expect(JSON.parse(claimed().last_draft_json!)).toMatchObject({ subject: "s", body: "b" });
    expect(JSON.parse(claimed().payload_json)).toEqual(payload);
  });

  it("with an email lands on email even when queued as X, and is never marked sent by hand", async () => {
    const id = ledger.enqueueTarget({
      playName: "influencer",
      channel: "x",
      dedupeKey: "email:sam@clinicnotes.example",
      source: "manual",
      payload: { name: "Sam Roe", email: "sam@clinicnotes.example", handle: "sam_roe" },
    })!;
    expect(ledger.getQueueRow(id)!.channel).toBe("email");
    expect(toView(ledger.getQueueRow(id)!)).toMatchObject({ channel: "email", sender: "api" });
    ledger.setQueueStatus({ id, status: "approved" });
    ledger.setQueueDraft({ id, draft });
    const marked = await markSentRoute(post(`${id}/mark-sent`), { id: String(id) });
    expect(marked.status).toBe(400);
    expect(ledger.getQueueRow(id)!.status).toBe("approved");

    // The row has an X handle too, but its channel is not the founder's to pick.
    const switched = await setQueueChannelRoute(post(`${id}/channel`, { channel: "x" }), {
      id: String(id),
    });
    expect(switched.status).toBe(400);
    expect(ledger.getQueueRow(id)).toMatchObject({ channel: "email" });
    expect(ledger.getQueueRow(id)!.last_draft_json).not.toBeNull();
  });
});

// An approval names the revision of the row the reviewer's page carried. The
// ledger checks it with the write, so a decision made on one state of a row
// never approves another.
describe("an approval is bound to the row the reviewer saw", () => {
  let n = 0;
  const xRow = (): number =>
    ledger.enqueueTarget({
      playName: "influencer",
      dedupeKey: `github-stars:clinic/tools:dana-lee-${++n}`,
      source: "find:github-stars:clinic/tools",
      payload: { name: "Dana Lee", handle: `dana_lee_${n}` },
    })!;
  /** What a page that read the row now would send with its approval. */
  const seen = (id: number): unknown => toView(ledger.getQueueRow(id)!).revision;
  const approve = (id: number, body?: unknown) =>
    approveQueueRoute(post(`${id}/approve`, body), { id: String(id) });
  const withEmail = (id: number, email: string | null): void => {
    const { email: _old, ...rest } = JSON.parse(ledger.getQueueRow(id)!.payload_json) as Record<
      string,
      unknown
    >;
    ledger.updateQueuePayload({ id, payload: email ? { ...rest, email } : rest });
  };
  const stillPending = (id: number): void =>
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", reviewed_at: null });

  it("a page opened before the row moved from X to email cannot approve the email, with or without a revision", async () => {
    const id = xRow();
    const onX = seen(id);
    withEmail(id, "dana@clinicnotes.example");
    expect(ledger.getQueueRow(id)).toMatchObject({ channel: "email", status: "pending" });
    // An old page sends the id alone; a newer one the revision it read.
    for (const body of [undefined, {}, { reason: "fit" }, { channel: "x" }, { revision: onX }]) {
      const res = await approve(id, body);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toMatch(/reload/);
      stillPending(id);
    }
    expect((await approve(id, { revision: "latest" })).status).toBe(400);
    stillPending(id);
    // The reviewer who reloaded approves the email row.
    expect((await approve(id, { revision: seen(id) })).status).toBe(200);
    expect(ledger.getQueueRow(id)).toMatchObject({ channel: "email", status: "approved" });
  });

  it("a row that went from X to email and back to X is not the row that was reviewed", async () => {
    const id = xRow();
    const before = ledger.getQueueRow(id)!;
    const onX = seen(id);
    withEmail(id, "dana@clinicnotes.example");
    withEmail(id, null);
    // Channel, payload and draft are what they were; the row was still an email row in between.
    const { channel, payload_json, last_draft_json } = before;
    expect(ledger.getQueueRow(id)).toMatchObject({ channel, payload_json, last_draft_json });
    expect((await approve(id, { revision: onX })).status).toBe(409);
    stillPending(id);
    expect((await approve(id, { revision: seen(id) })).status).toBe(200);
  });

  it("a draft or an address replaced on the same channel is not what was reviewed", async () => {
    const id = xRow();
    withEmail(id, "dana@clinicnotes.example");
    ledger.setQueueDraft({ id, draft: { ...draft, body: "the draft the reviewer read" } });
    const first = seen(id);
    ledger.setQueueDraft({ id, draft: { ...draft, body: "a draft written since" } });
    expect((await approve(id, { revision: first })).status).toBe(409);
    const second = seen(id);
    withEmail(id, "someone.else@clinicnotes.example");
    expect(ledger.getQueueRow(id)!.channel).toBe("email");
    expect((await approve(id, { revision: second })).status).toBe(409);
    stillPending(id);
    expect((await approve(id, { revision: seen(id) })).status).toBe(200);
  });

  const approvedEmailRow = (): { id: number; payload: Record<string, unknown> } => {
    const payload = {
      name: "Dana Lee",
      email: `dana${++n}@clinicnotes.example`,
      handle: "dana_lee",
    };
    const id = ledger.enqueueTarget({
      playName: "influencer",
      dedupeKey: `email:${payload.email}`,
      source: "manual",
      payload,
    })!;
    ledger.setQueueDraft({ id, draft });
    ledger.setQueueStatus({ id, status: "approved" });
    expect(ledger.getQueueRow(id)).toMatchObject({ channel: "email", status: "approved" });
    return { id, payload };
  };
  const notDrainable = (id: number): void => {
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "pending",
      reviewed_at: null,
      approved_revision: null,
    });
    expect(ledger.dequeueApproved({ playName: "influencer" })).toEqual([]);
  };

  it("an approved row whose address a contact lookup replaces on the same channel is not drained under the old approval", async () => {
    const { id } = approvedEmailRow();
    resolveContact.mockResolvedValue({ email: "dana.lee@clinicnotes.example" });
    const res = await resolveQueueContactRoute(post(`${id}/resolve-contact`), { id: String(id) });
    expect(res.status).toBe(200);
    expect(ledger.getQueueRow(id)!.channel).toBe("email");
    expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).toMatchObject({
      email: "dana.lee@clinicnotes.example",
    });
    notDrainable(id);
  });

  it("a payload rewrite that changes only the phone lookup keeps the approval", () => {
    const { id, payload } = approvedEmailRow();
    const lookup = { status: "none", at: new Date().toISOString() };
    expect(ledger.updateQueuePayload({ id, payload: { ...payload, phoneLookup: lookup } })).toBe(
      "written",
    );
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved" });
    expect(ledger.getQueueRow(id)!.reviewed_at).not.toBeNull();
  });

  it("an import that replaces an approved row's payload on the same channel withdraws the approval", async () => {
    const { id, payload } = approvedEmailRow();
    const res = await importQueueRowRoute(
      post("import", {
        playName: "influencer",
        dedupeKey: `email:${payload.email}`,
        source: "manual",
        payload: { ...payload, name: "Dana R. Lee" },
        movedFrom: { workspace: "beta", queueId: 9 },
      }),
    );
    expect(res.status).toBe(200);
    expect(ledger.getQueueRow(id)).toMatchObject({ channel: "email", last_draft_json: null });
    expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).toMatchObject({ name: "Dana R. Lee" });
    notDrainable(id);
  });

  it("an import stopped before its status write leaves the approved row as it was, payload and all", async () => {
    const { id, payload } = approvedEmailRow();
    const before = ledger.getQueueRow(id)!;
    // The server stops after the payload write, before the route's status write.
    vi.spyOn(ledger, "setQueueStatus").mockImplementation(() => {
      throw new Error("server stopped");
    });
    await expect(
      importQueueRowRoute(
        post("import", {
          playName: "influencer",
          dedupeKey: `email:${payload.email}`,
          source: "manual",
          payload: { ...payload, name: "Dana R. Lee" },
          movedFrom: { workspace: "beta", queueId: 9 },
        }),
      ),
    ).rejects.toThrow("server stopped");
    vi.mocked(ledger.setQueueStatus).mockRestore();
    expect(ledger.getQueueRow(id)).toEqual(before);
  });

  it("approve-all leaves rows changed or found after the page was read, and refuses a page that names no revision", async () => {
    const [moved, kept] = [xRow(), xRow()];
    const list = async (): Promise<unknown> =>
      (
        (await listQueueRoute(
          new Request("http://127.0.0.1:4031/api/queue?status=pending&play=influencer"),
        ).json()) as { queueRevision?: number }
      ).queueRevision;
    const approveAll = (body: Record<string, unknown>) =>
      approveAllRoute(post("approve-all", { play: "influencer", ...body }));
    const page = await list();
    withEmail(moved, "dana@clinicnotes.example");
    const found = xRow();

    const unbound = await approveAll({});
    expect(unbound.status).toBe(409);
    expect(((await unbound.json()) as { error: string }).error).toMatch(/reload/);
    for (const id of [moved, kept, found]) stillPending(id);

    const stale = await approveAll({ queueRevision: page });
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ approved: 1, changed: 2 });
    expect(ledger.getQueueRow(kept)).toMatchObject({
      status: "approved",
      decided_by: "human_bulk",
    });
    for (const id of [moved, found]) stillPending(id);

    const fresh = await approveAll({ queueRevision: await list() });
    expect(await fresh.json()).toEqual({ approved: 2, changed: 0 });
  });
});
