import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallListRow, CallRecordView, ProspectTimelineEvent } from "@oneshot-gtm/shared-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEMO_CALLS } from "../../cli/src/demo/calls.ts";
import { captureBody, guard, NO_FIXTURE, phoneLeaks } from "../scripts/capture-fixtures.ts";

// The site capture publishes only the call data the demo seed wrote: what a
// reused demo home picked up since (real numbers, notes, briefs) is dropped.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const HOME = "/home/founder/demo";
const seeded = (id: number) => DEMO_CALLS.find((c) => c.prospectId === id)!;
const SAM = seeded(2); // a brief, no logged call
const JORDAN = seeded(4); // a logged voicemail
const NILS = seeded(14); // a logged call that went well

function row(prospectId: number, phone: string, section: "due" | "list" = "list"): CallListRow {
  return {
    prospectId,
    name: `Person ${prospectId}`,
    title: null,
    company: null,
    roleGroup: "other",
    phone,
    queueId: null,
    local: { zones: [], localTime: null, inWindow: true, opensAt: null },
    playName: null,
    currentStep: null,
    enrolledAt: null,
    section,
    reason: "has a number",
    lastTouchAt: null,
    lastCall: null,
  } as CallListRow;
}

function call(prospectId: number, extra: Partial<CallRecordView> = {}): CallRecordView {
  const c = seeded(prospectId)?.call;
  return {
    id: 1,
    prospectId,
    playName: null,
    member: null,
    startedAt: "2026-08-15T17:10:00.000Z",
    durationSec: c?.durationSec ?? null,
    outcome: c?.outcome ?? "interested",
    note: c?.note ?? "a real note",
    provider: "tel",
    transcriptStatus: "none",
    transcript: null,
    suggestion: null,
    ...extra,
  };
}

/** A logged call as the person pane lists it. */
const touch = (c: CallRecordView): ProspectTimelineEvent => ({
  at: c.startedAt,
  kind: "call",
  label: "call",
  detail: null,
  playName: null,
  channel: "call",
  call: {
    id: c.id,
    outcome: c.outcome,
    durationSec: c.durationSec,
    note: c.note,
    member: c.member,
  },
});

/** The demo server, by path; anything else is a test bug. */
function serve(routes: Record<string, unknown>) {
  const fetch = vi.fn(async (input: string | URL) => {
    const path = String(input).replace(/^http:\/\/127\.0\.0\.1:\d+\/api/, "");
    if (!(path in routes)) throw new Error(`unexpected fetch ${path}`);
    return Response.json(routes[path]);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("call provenance", () => {
  it("lists only seeded people on their seeded numbers, with no other calls behind them", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    serve({
      "/calls": {
        enabled: true,
        dialMode: "tel",
        window: { start: "09:00", end: "17:00", weekdays: true },
        due: [row(77, "+15127771234", "due")],
        list: [
          row(SAM.prospectId, SAM.phone),
          row(JORDAN.prospectId, JORDAN.phone),
          // A seeded person on a number the seed did not give them.
          row(9, "+15127771234"),
          // Someone the seed never called.
          row(88, "+14155550150"),
          // A seeded person who also has a bridged call from a real session.
          row(NILS.prospectId, NILS.phone),
        ],
      },
      [`/prospects/${SAM.prospectId}/calls`]: { calls: [] },
      [`/prospects/${JORDAN.prospectId}/calls`]: { calls: [call(JORDAN.prospectId)] },
      [`/prospects/${NILS.prospectId}/calls`]: {
        calls: [call(NILS.prospectId), call(NILS.prospectId, { id: 2, provider: "bridge" })],
      },
    });
    const body = (await captureBody("/calls", HOME)) as { due: CallListRow[]; list: CallListRow[] };
    expect(body.due).toEqual([]);
    expect(body.list.map((r) => r.prospectId)).toEqual([SAM.prospectId, JORDAN.prospectId]);
  });

  it("publishes a brief only when it is the seeded one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // Key order is not content.
    const reordered = Object.fromEntries(Object.entries(SAM.brief).toReversed());
    serve({ "/calls/brief": { brief: reordered } });
    expect(await captureBody(`/calls/brief?prospectId=${SAM.prospectId}`, HOME)).toEqual({
      brief: reordered,
    });

    serve({ "/calls/brief": { brief: { ...SAM.brief, opener: "Quoting a real reply" } } });
    expect(await captureBody(`/calls/brief?prospectId=${SAM.prospectId}`, HOME)).toBe(NO_FIXTURE);

    serve({ "/calls/brief": { brief: SAM.brief } });
    expect(await captureBody("/calls/brief?prospectId=88", HOME)).toBe(NO_FIXTURE);
  });

  it("keeps only the seeded calls in a call history", async () => {
    const mine = call(JORDAN.prospectId);
    serve({
      [`/prospects/${JORDAN.prospectId}/calls`]: {
        calls: [
          call(JORDAN.prospectId, { id: 3, note: "Real conversation" }),
          call(JORDAN.prospectId, {
            id: 4,
            transcriptStatus: "ready",
            transcript: [{ speaker: "prospect", text: "hello", startSec: 0 }],
          }),
          call(JORDAN.prospectId, { id: 5, member: "operator@example.com" }),
          call(JORDAN.prospectId, { id: 6, commitments: ["send the pricing sheet"] }),
          mine,
        ],
      },
      "/prospects/88/calls": { calls: [call(88)] },
    });
    expect(await captureBody(`/prospects/${JORDAN.prospectId}/calls`, HOME)).toEqual({
      calls: [mine],
    });
    expect(await captureBody("/prospects/88/calls", HOME)).toEqual({ calls: [] });
  });

  it("drops call entries from a person's timeline unless the seed logged them", async () => {
    const email: ProspectTimelineEvent = {
      at: "2026-08-13T09:00:00.000Z",
      kind: "sequence",
      label: "email step 1",
      detail: "Acme Data + background job traces",
      playName: "job-change",
      channel: "email",
    };
    const mine = touch(call(JORDAN.prospectId));
    const theirs = touch(call(JORDAN.prospectId, { id: 9, note: "Real conversation" }));
    const bare: ProspectTimelineEvent = {
      ...email,
      kind: "channel",
      label: "call interested",
      channel: "call",
    };
    serve({
      [`/person?prospect=${JORDAN.prospectId}`]: {
        prospect: { id: JORDAN.prospectId },
        touches: [theirs, mine, bare, email],
      },
      "/person?queue=5": { prospect: null, touches: [mine, email] },
      "/queue/5": { prospect: { id: JORDAN.prospectId }, timeline: [bare, email] },
    });
    expect(await captureBody(`/person?prospect=${JORDAN.prospectId}`, HOME)).toMatchObject({
      touches: [mine, email],
    });
    expect(await captureBody("/person?queue=5", HOME)).toMatchObject({ touches: [email] });
    expect(await captureBody("/queue/5", HOME)).toMatchObject({ timeline: [email] });
  });
});

describe("phone guard", () => {
  it("allows the fiction range and flags any other number, however it is written", () => {
    expect(phoneLeaks(JSON.stringify(DEMO_CALLS))).toEqual([]);
    expect(phoneLeaks('"+1 (415) 555-0142" "415-555-0199" "415.555.0100"')).toEqual([]);
    expect(phoneLeaks('"+14155551234"')).toEqual(["+14155551234"]);
    expect(phoneLeaks('"+1 415 555 0200"')).toEqual(["+1 415 555 0200"]);
    expect(phoneLeaks('{"note":"call back on 4155551234 after 3"}')).toEqual(["4155551234"]);
    expect(phoneLeaks('{"phone":"14155551234"}')).toEqual(["14155551234"]);
    expect(phoneLeaks('{"detail":"left a message\\n4155551234"}')).toEqual(["4155551234"]);
    expect(phoneLeaks('{"phone":"4155550142","id":4155551234}')).toEqual([]);
    expect(phoneLeaks('{"hash":"ab4155551234cd","key":"x_4155551234"}')).toEqual([]);
    expect(phoneLeaks('"(512) 777-1234"')).toEqual(["(512) 777-1234"]);
    expect(phoneLeaks('"+44 20 7946 0958"')).toEqual(["+44 20 7946 0958"]);
    expect(phoneLeaks('"+442079460958"')).toEqual(["+442079460958"]);
    // Ids, prices and timestamps are not numbers to call.
    expect(
      phoneLeaks('{"id":12345678901,"at":"2026-08-17T09:00:00.000Z","usd":"997.73","n":"+12"}'),
    ).toEqual([]);
  });

  it("refuses a captured tree that holds a real number", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "capture-guard-"));
    try {
      writeFileSync(join(dir, "calls.json"), JSON.stringify({ list: [{ phone: SAM.phone }] }));
      expect(await guard(dir)).toBe(true);
      writeFileSync(join(dir, "person.json"), JSON.stringify({ note: "call me on +15127771234" }));
      expect(await guard(dir)).toBe(false);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("+15127771234"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("publishes a cadence's upcoming steps without text saved in this home", async () => {
  serve({
    "/cadences/4/sequence?play=show-hn": {
      linkedInSent: [],
      invite: null,
      upcoming: [
        {
          stepIndex: 2,
          label: "LinkedIn message",
          channel: "linkedin",
          isBreakup: false,
          dayOffset: 3,
          awaitsAcceptance: true,
          text: "A preview written in this home",
        },
      ],
    },
  });
  const view = (await captureBody("/cadences/4/sequence?play=show-hn", HOME)) as {
    upcoming: Array<{ text: string | null; label: string }>;
  };
  expect(view.upcoming).toEqual([
    expect.objectContaining({ label: "LinkedIn message", text: null }),
  ]);
});

it("publishes no draft history, since the seed writes none", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await captureBody("/queue/12/drafts", "/home/founder/demo")).toEqual({ versions: [] });
  expect(await captureBody("/cadences/4/drafts?play=show-hn", "/home/founder/demo")).toEqual({
    versions: [],
  });
  expect(fetch).not.toHaveBeenCalled();
});
