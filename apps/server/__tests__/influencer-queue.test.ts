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
  approveQueueRoute,
  importQueueRowRoute,
  importRederiveSettled,
  markSentRoute,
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

  it("an approval made from the X view of a row that has since moved to email is refused", async () => {
    const id = ledger.enqueueTarget({
      playName: "influencer",
      dedupeKey: "github-stars:clinic/tools:dana-lee",
      source: "find:github-stars:clinic/tools",
      payload: { name: "Dana Lee", handle: "dana_lee" },
    })!;
    expect(ledger.getQueueRow(id)).toMatchObject({ channel: "x", status: "pending" });
    resolveContact.mockResolvedValue({ email: "dana@clinicnotes.example" });
    ledger.setQueueStatus({ id, status: "approved" });
    await resolveQueueContactRoute(post(`${id}/resolve-contact`), { id: String(id) });
    expect(ledger.getQueueRow(id)).toMatchObject({ channel: "email", status: "pending" });

    const approve = (channel: string) =>
      approveQueueRoute(post(`${id}/approve`, { channel }), { id: String(id) });
    const stale = await approve("x");
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: string }).error).toMatch(/moved from x to email/);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", reviewed_at: null });
    expect((await approve("sms")).status).toBe(400);
    // The reviewer who reloaded approves the email row.
    expect((await approve("email")).status).toBe(200);
    expect(ledger.getQueueRow(id)).toMatchObject({ channel: "email", status: "approved" });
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

  it("an import refused because a drain claimed the row after the import read it keeps the row's draft", async () => {
    const payload = { name: "Dana Lee", handle: "dana_lee" };
    const id = ledger.enqueueTarget({
      playName: "influencer",
      dedupeKey: "x:dana_lee",
      source: "manual",
      payload,
    })!;
    ledger.setQueueStatus({ id, status: "approved" });
    ledger.setQueueDraft({ id, draft });
    // Another process's drain claims the row between the import's read and its write.
    const read = ledger.getQueueRowByDedupe.bind(ledger);
    vi.spyOn(ledger, "getQueueRowByDedupe").mockImplementationOnce((play, key) => {
      const row = read(play, key);
      expect(ledger.dequeueApproved({ playName: "influencer" })).toHaveLength(1);
      return row;
    });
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
