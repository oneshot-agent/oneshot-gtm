import { beforeEach, describe, expect, it, vi } from "vitest";

// A row whose title names another employer than its company is held from
// sending until the founder fixes either or confirms the pair.

const state = vi.hoisted(() => ({
  payload: {} as Record<string, unknown>,
  cleared: 0,
  /** What another writer does right after the route first reads the row. */
  afterRead: null as (() => void) | null,
  titleConflict: [] as Array<boolean | undefined>,
  patches: [] as Array<{ id: number; patch: Record<string, unknown>; expectPayloadJson?: string }>,
  patchOk: true,
  draft: {
    subject: "Hello",
    body: "A reviewed draft",
    flags: [],
    sent: false,
    receiptIds: [],
    dryRun: true,
  },
}));
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  isDraining: () => false,
  getLedger: () => ({
    getQueueRow: () => {
      const read = row();
      state.afterRead?.();
      state.afterRead = null;
      return read;
    },
    findProspectByEmail: () => null,
    getProspectById: () => null,
    claimQueueSendingMarker: () => true,
    ledgerFile: () => ":memory:",
    inTransaction: <T>(fn: () => T): T => fn(),
    clearQueueSendingMarker: () => state.cleared++,
    patchLiveQueuePayload: (input: {
      id: number;
      patch: Record<string, unknown>;
      expectPayloadJson?: string;
    }) => {
      state.patches.push(input);
      return state.patchOk;
    },
  }),
}));
vi.mock("@oneshot-gtm/plays", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays")),
  // The real gate's contract: an ICP reject first, then the title.
  sendDraftedEmail: async (opts: {
    flags: string[];
    titleConflict?: boolean;
    icp?: { verdict: string };
  }) => {
    state.titleConflict.push(opts.titleConflict);
    if (opts.icp?.verdict === "reject") opts.flags.push("off-icp");
    else if (opts.titleConflict) opts.flags.push("title-company-conflict");
    return { sent: false, receiptIds: [] };
  },
}));
vi.mock("../src/telemetry.ts", () => ({ reportServerExecution: () => {} }));
const { toView, sendDraftRoute } = await import("../src/api/queue.ts");
const { queueDraftConfigKey } = await import("@oneshot-gtm/plays");
const { approveTitleCompanyRoute } = await import("../src/api/queue-title-company.ts");

function row(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    play_name: "show-hn",
    channel: "email",
    status: "approved",
    payload_json: JSON.stringify(state.payload),
    // Written under today's setup, so only the hold under test stands in the way.
    last_draft_json: JSON.stringify({
      ...state.draft,
      configKey: queueDraftConfigKey("show-hn", "email"),
    }),
    found_at: "2026-10-19 00:00:00",
    ...over,
  } as Parameters<typeof toView>[0];
}
const KEY = "controller at cedar craft @ lumo";
const send = () =>
  sendDraftRoute(new Request("http://localhost/api/queue/1/send-draft", { method: "POST" }), {
    id: "1",
  });
const approve = (body: unknown = { approve: true, key: KEY }) =>
  approveTitleCompanyRoute(
    new Request("http://localhost/api/queue/1/title-company", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { id: "1" },
  );

beforeEach(() => {
  state.draft = { ...state.draft, flags: [] };
  state.payload = { email: "jo@lumo.example", title: "Controller at Cedar Craft", company: "Lumo" };
  state.cleared = 0;
  state.titleConflict = [];
  state.patches = [];
  state.patchOk = true;
});

describe("title-company-conflict send hold", () => {
  it("holds an email or LinkedIn row, naming both employers", () => {
    const hold = {
      code: "title-company-conflict",
      reason:
        "Their title names Cedar Craft, but the company is Lumo. Fix the title or the company, or confirm they work at Lumo.",
      key: KEY,
    };
    expect(toView(row()).sendHold).toEqual(hold);
    expect(toView(row({ channel: "linkedin" })).sendHold).toEqual(hold);
    expect(toView(row({ status: "sent" })).sendHold).toBeNull();
    expect(toView(row({ channel: "x" })).sendHold).toBeNull();
  });

  it("releases it for an approval of this pair, and holds again when the title changes", () => {
    state.payload = { ...state.payload, titleCompanyApproved: KEY };
    expect(toView(row()).sendHold).toBeNull();
    state.payload = { ...state.payload, title: "Controller at Birch Mills" };
    expect(toView(row()).sendHold?.code).toBe("title-company-conflict");
  });

  it("refuses the manual send, and lets it through once approved", async () => {
    const res = await send();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      held: true,
      reason: "title-company-conflict",
      error: expect.stringContaining("Their title names Cedar Craft"),
    });
    expect(state.cleared).toBe(1);
    state.draft = { ...state.draft, flags: ["title-company-conflict"] } as typeof state.draft;
    state.payload = { ...state.payload, titleCompanyApproved: KEY };
    // Not refused for the draft's flags: the send gate ran, without the hold.
    expect((await send()).status).not.toBe(400);
    expect(state.titleConflict).toEqual([true, undefined]);
  });

  it("approves the pair, guarded against a change underneath", async () => {
    expect((await approve()).status).toBe(200);
    expect(state.patches).toEqual([
      {
        id: 1,
        patch: { titleCompanyApproved: KEY },
        expectPayloadJson: JSON.stringify(state.payload),
      },
    ]);
    state.patchOk = false;
    expect((await approve()).status).toBe(409);
  });

  it("refuses an approval of another pair than the row's", async () => {
    state.payload = { ...state.payload, title: "Controller at Birch Mills" };
    expect((await approve()).status).toBe(409);
    expect(state.patches).toEqual([]);
  });

  it("refuses to send a row that changed between the read and the claim", async () => {
    state.payload = { ...state.payload, title: "Controller" };
    state.afterRead = () => {
      state.payload = { ...state.payload, title: "Controller at Cedar Craft" };
    };
    const res = await send();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "row changed while sending; refresh and retry" });
    expect(state.titleConflict).toEqual([]);
    expect(state.cleared).toBe(1);
  });

  it("refuses a malformed body or a row that is not held", async () => {
    expect((await approve({ approve: true })).status).toBe(400);
    state.payload = { email: "jo@lumo.example", title: "Controller", company: "Lumo" };
    expect((await approve()).status).toBe(409);
    expect(state.patches).toEqual([]);
  });
});
