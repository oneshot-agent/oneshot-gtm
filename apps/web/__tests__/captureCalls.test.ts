import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SequenceEventRecord } from "@oneshot-gtm/core";
import type {
  CallListResponse,
  CallListRow,
  CallRecordView,
  OnboardingStatus,
  PersonView,
  ProspectTimelineEvent,
} from "@oneshot-gtm/shared-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEMO_CALLS, demoCallStartedAt } from "../../cli/src/demo/calls.ts";
import { buildDemoDataset } from "../../cli/src/demo/dataset.ts";
import { buildProspectTimeline } from "../../server/src/api/_prospect-timeline.ts";
import {
  captureBody,
  guard,
  NO_FIXTURE,
  phoneLeaks,
  readSeedAnchor,
  servesSeed,
} from "../scripts/capture-fixtures.ts";

// The site capture builds the demo's call fixtures from the seed's own data:
// what a reused demo home picked up since (numbers, notes, briefs, sent text)
// never reaches the public tree.

// One LinkedIn touch the seed "sent", so a matching sent text has something to match.
const SEEDED_NOTE = "Saw the platform role. Happy to compare notes on job tracing.";
vi.mock("../../cli/src/demo/dataset.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../cli/src/demo/dataset.ts")>();
  return {
    ...actual,
    buildDemoDataset: (anchor: Date) => {
      const data = actual.buildDemoDataset(anchor);
      data.sequenceEvents.push({
        prospectId: 4,
        playName: "job-change",
        stepIndex: 2,
        channel: "linkedin",
        status: "sent",
        metadataJson: JSON.stringify({ note: SEEDED_NOTE }),
        receiptId: 1,
        createdAt: "2026-08-14 10:00:00",
      });
      return data;
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ANCHOR = new Date("2026-08-17T09:00:00.000Z");
const DEMO = { home: "/home/founder/demo", anchor: ANCHOR };
const seeded = (id: number) => DEMO_CALLS.find((c) => c.prospectId === id)!;
const SAM = seeded(2); // a brief, no logged call
const JORDAN = seeded(4); // a logged voicemail

function row(prospectId: number, phone: string, extra: Partial<CallListRow> = {}): CallListRow {
  return {
    prospectId,
    name: `Person ${prospectId}`,
    title: "CTO",
    company: "Somewhere",
    roleGroup: "engineering",
    staff: 40,
    phone,
    queueId: 99,
    local: { zones: ["America/Los_Angeles"], localTime: "10:00", inWindow: true, opensAt: null },
    playName: null,
    currentStep: null,
    enrolledAt: null,
    section: "list",
    reason: "in cadence: show-hn",
    lastTouchAt: "2026-12-01T00:00:00Z",
    lastCall: { outcome: "interested", at: "2026-12-01T00:00:00.000Z" },
    ...extra,
  } as CallListRow;
}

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

/** Jordan's seeded call as every call view publishes it. */
function jordanCall(): CallRecordView {
  return {
    id: DEMO_CALLS.filter((c) => c.call).indexOf(JORDAN) + 1,
    prospectId: JORDAN.prospectId,
    playName: JORDAN.playName,
    member: null,
    startedAt: demoCallStartedAt(ANCHOR, JORDAN.call!),
    durationSec: JORDAN.call!.durationSec,
    outcome: JORDAN.call!.outcome,
    note: JORDAN.call!.note,
    provider: "tel",
    transcriptStatus: "none",
    transcript: null,
    suggestion: null,
  };
}

/** An email step on a person's timeline. */
const email = (at: string): ProspectTimelineEvent => ({
  at,
  kind: "sequence",
  label: "email step 1",
  detail: "Acme Data + background job traces",
  playName: "job-change",
  channel: "email",
});

/** A LinkedIn touch the cadence sheet lists as sent. */
const sent = (stepIndex: number, text: string) => ({
  stepIndex,
  label: "connection request",
  text,
  sentAt: "2026-08-14T10:00:00.000Z",
});

describe("call fixtures from the seed", () => {
  it("keeps seeded people on their seeded numbers and takes every call fact from the seed", async () => {
    serve({
      "/calls": {
        enabled: true,
        dialMode: "bridge",
        window: { start: "09:00", end: "17:00", weekdays: true },
        due: [row(77, "+15127771234", { section: "due", playName: "show-hn" })],
        list: [
          row(SAM.prospectId, SAM.phone, { playName: "show-hn", currentStep: 2 }),
          row(JORDAN.prospectId, JORDAN.phone),
          // A seeded person on a number the seed did not give them.
          row(9, "+15127771234"),
          // Someone the seed never called.
          row(88, "+14155550150"),
        ],
      } satisfies CallListResponse,
    });
    const body = (await captureBody("/calls", DEMO)) as CallListResponse;
    expect(body).toMatchObject({ dialMode: "tel", readOnly: true, due: [] });
    expect(body.list.map((r) => r.prospectId)).toEqual([SAM.prospectId, JORDAN.prospectId]);
    const [sam, jordan] = body.list;
    // Display fields from the live row; the play, step and last call are the seed's.
    expect(sam).toMatchObject({
      name: "Person 2",
      staff: 40,
      reason: "in cadence: show-hn",
      phone: SAM.phone,
      playName: null,
      currentStep: null,
      queueId: null,
      lastCall: null,
    });
    expect(jordan!.lastCall).toEqual({
      outcome: "voicemail",
      at: demoCallStartedAt(ANCHOR, JORDAN.call!),
    });
    // Jordan's last touch is the seeded call, newer than any email the seed sent.
    expect(jordan!.lastTouchAt).toBe(`${demoCallStartedAt(ANCHOR, JORDAN.call!).slice(0, 19)}Z`);
    // Sam has no call: the last touch is still the seed's, never the live value.
    expect(sam!.lastTouchAt).not.toBe("2026-12-01T00:00:00Z");
    expect(Date.parse(sam!.lastTouchAt!)).toBeLessThan(ANCHOR.getTime());
  });

  it("takes a row's last touch from the seed's LinkedIn messages as well", async () => {
    serve({
      "/calls": {
        enabled: true,
        dialMode: "bridge",
        window: { start: "09:00", end: "17:00", weekdays: true },
        due: [],
        list: [row(SAM.prospectId, SAM.phone), row(JORDAN.prospectId, JORDAN.phone)],
      } satisfies CallListResponse,
    });
    const [sam, jordan] = ((await captureBody("/calls", DEMO)) as CallListResponse).list;
    const data = buildDemoDataset(ANCHOR);
    const thread = data.fixtures["linkedin-replies.json"].threads.find(
      (t) => t.prospectId === SAM.prospectId,
    )!;
    const sentAt = thread.messages.find((m) => m.direction === "outbound")!.at;
    const emails = data.sequenceEvents.filter((e) => e.prospectId === SAM.prospectId);
    expect(emails.length).toBeGreaterThan(0);
    for (const e of emails)
      expect(Date.parse(`${e.createdAt.replace(" ", "T")}Z`)).toBeLessThan(Date.parse(sentAt));
    // The message Mira sent, newer than every seeded email; Sam's later answer is not a touch.
    expect(sam!.lastTouchAt).toBe(`${sentAt.slice(0, 19)}Z`);
    expect(Date.parse(thread.lastActivityAt)).toBeGreaterThan(Date.parse(sentAt));
    // Jordan has no LinkedIn thread: the seeded call is still the last touch.
    expect(jordan!.lastTouchAt).toBe(`${demoCallStartedAt(ANCHOR, JORDAN.call!).slice(0, 19)}Z`);
  });

  it("writes a brief from the seed without asking the server", async () => {
    const fetch = serve({});
    expect(await captureBody(`/calls/brief?prospectId=${SAM.prospectId}`, DEMO)).toEqual({
      brief: SAM.brief,
    });
    expect(
      await captureBody(`/calls/brief?prospectId=${SAM.prospectId}&playName=show-hn`, DEMO),
    ).toEqual({ brief: SAM.brief });
    expect(
      await captureBody(`/calls/brief?prospectId=${SAM.prospectId}&playName=job-change`, DEMO),
    ).toBe(NO_FIXTURE);
    expect(await captureBody("/calls/brief?prospectId=88", DEMO)).toBe(NO_FIXTURE);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("writes a call history from the seed without asking the server", async () => {
    const fetch = serve({});
    expect(await captureBody(`/prospects/${JORDAN.prospectId}/calls`, DEMO)).toEqual({
      calls: [jordanCall()],
    });
    expect(await captureBody(`/prospects/${SAM.prospectId}/calls`, DEMO)).toEqual({ calls: [] });
    expect(await captureBody("/prospects/88/calls", DEMO)).toEqual({ calls: [] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("swaps a person's live call entries for the seeded ones, in time order", async () => {
    const live: ProspectTimelineEvent = {
      at: "2026-08-16T09:00:00.000Z",
      kind: "call",
      label: "call · interested",
      detail: null,
      playName: "other-play",
      channel: "call",
      call: { id: 41, outcome: "interested", durationSec: 60, note: "Real call", member: null },
    };
    const bare: ProspectTimelineEvent = { ...live, kind: "channel", call: undefined };
    const newer = email("2026-08-16T12:00:00.000Z");
    const older = email("2026-08-13T09:00:00.000Z");
    serve({
      [`/person?prospect=${JORDAN.prospectId}`]: {
        prospect: { id: JORDAN.prospectId },
        touches: [newer, live, bare, older],
      },
      "/person?queue=5": { prospect: null, touches: [live, older] },
      "/queue/5": { prospect: { id: JORDAN.prospectId }, timeline: [bare, older] },
    });
    const person = (await captureBody(`/person?prospect=${JORDAN.prospectId}`, DEMO)) as PersonView;
    const call = jordanCall();
    expect(person.touches).toEqual([
      newer,
      {
        at: call.startedAt,
        kind: "call",
        label: "call · left voicemail",
        detail: null,
        playName: "job-change",
        channel: "call",
        call: { id: call.id, outcome: "voicemail", durationSec: 34, note: call.note, member: null },
      },
      older,
    ]);
    expect(await captureBody("/person?queue=5", DEMO)).toMatchObject({ touches: [older] });
    // The drawer's timeline never lists calls, so none is added there.
    expect(await captureBody("/queue/5", DEMO)).toMatchObject({ timeline: [older] });
  });
});

const emptied = (events: ProspectTimelineEvent[]) => events.map((e) => ({ ...e, body: "" }));
// A person's pane is ordered newest first, as the server sends it.
const newestFirst = (events: ProspectTimelineEvent[]) =>
  events.toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at));

describe("timeline bodies from the seed", () => {
  const data = buildDemoDataset(ANCHOR);
  const inbox = data.fixtures["inbox.json"] as { emails: Array<{ from: string; body: string }> };
  const stepsOf = (id: number) => data.sequenceEvents.filter((e) => e.prospectId === id);
  const mailFrom = (email: string) => inbox.emails.find((m) => m.from.endsWith(`<${email}>`));
  // Someone the seed wrote two steps to and holds a reply from, with no seeded call.
  const replier = data.prospects.find(
    (p) =>
      stepsOf(p.id).length > 1 &&
      mailFrom(p.email) &&
      !DEMO_CALLS.some((c) => c.prospectId === p.id),
  )!;
  const steps = stepsOf(replier.id);
  const play = steps[0]!.playName;
  // Built by the server's own timeline code, so the capture reads real labels and indexes.
  const served = (events: typeof steps) =>
    buildProspectTimeline({
      rows: [],
      replies: [],
      channelEvents: [],
      outcomes: [],
      sequenceEvents: events.map(
        (e, i) =>
          ({
            id: i + 1,
            prospect_id: e.prospectId,
            play_name: e.playName,
            step_index: e.stepIndex,
            channel: e.channel,
            status: e.status,
            metadata_json: e.metadataJson,
            created_at: e.createdAt,
          }) as SequenceEventRecord,
      ),
      withBodies: true,
    });
  const seededSteps = served(steps);
  const reply = (body: string): ProspectTimelineEvent => ({
    at: "2026-08-15T12:00:00.000Z",
    kind: "reply",
    label: "reply",
    detail: "Re: background job traces",
    playName: play,
    channel: "email",
    body,
  });
  const seededReply = reply(mailFrom(replier.email)!.body);

  it("keeps the bodies the seed wrote for that person, play and step", async () => {
    expect(seededSteps.length).toBeGreaterThan(1);
    expect(seededSteps.every((e) => e.body)).toBe(true);
    // Milestones carry no body, and gain none.
    const surfaced: ProspectTimelineEvent = {
      at: "2026-08-01T09:00:00.000Z",
      kind: "surfaced",
      label: "surfaced",
      detail: null,
      playName: play,
      channel: null,
    };
    const touches = [seededReply, ...seededSteps, surfaced];
    serve({
      [`/person?prospect=${replier.id}`]: { prospect: { id: replier.id }, touches },
      "/queue/5": { prospect: { id: replier.id }, timeline: touches },
    });
    const person = (await captureBody(`/person?prospect=${replier.id}`, DEMO)) as PersonView;
    expect(person.touches).toEqual(newestFirst(touches));
    expect(await captureBody("/queue/5", DEMO)).toMatchObject({ timeline: touches });
  });

  it("empties a body this home wrote, and leaves the rest of the event as it was", async () => {
    const [first, second] = seededSteps.toReversed() as [
      ProspectTimelineEvent,
      ProspectTimelineEvent,
    ];
    const live = [
      // A step sent from this home, and an answer to it.
      { ...first, label: "email step 9", body: "Written in this home" },
      reply("An answer the seed never received"),
      // The seed's words, but for another step and for another play.
      { ...first, body: second.body },
      { ...first, playName: "other-play" },
      { ...seededReply, playName: "other-play" },
    ];
    serve({
      [`/person?prospect=${replier.id}`]: { prospect: { id: replier.id }, touches: live },
      // The seed's words for one person, on someone else's timeline and on nobody's.
      [`/person?prospect=${SAM.prospectId}`]: {
        prospect: { id: SAM.prospectId },
        touches: [seededReply, ...seededSteps],
      },
      "/person?queue=5": { prospect: null, touches: seededSteps },
      "/queue/5": { prospect: { id: replier.id }, timeline: live },
    });
    const person = (await captureBody(`/person?prospect=${replier.id}`, DEMO)) as PersonView;
    expect(person.touches).toEqual(newestFirst(emptied(live)));
    const other = (await captureBody(`/person?prospect=${SAM.prospectId}`, DEMO)) as PersonView;
    expect(other.touches).toEqual(newestFirst(emptied([seededReply, ...seededSteps])));
    expect(await captureBody("/person?queue=5", DEMO)).toMatchObject({
      touches: emptied(seededSteps),
    });
    expect(await captureBody("/queue/5", DEMO)).toMatchObject({ timeline: emptied(live) });
  });

  it("empties the seed's words on another step that shows the same label", async () => {
    const first = steps.find((e) => e.stepIndex === 0)!;
    const [seededFirst] = served([first]) as [ProspectTimelineEvent];
    // A play labels its own steps: this home's ninth reads "step 1", as the seed's first does.
    const metadataJson = JSON.stringify({ ...JSON.parse(first.metadataJson), label: "step 1" });
    const [copied] = served([{ ...first, stepIndex: 8, metadataJson }]) as [ProspectTimelineEvent];
    expect(seededFirst.body).toBeTruthy();
    expect(copied).toEqual({ ...seededFirst, stepIndex: 8 });
    // A response with no index at all names no step, so nothing vouches for its body.
    const { stepIndex: _, ...unindexed } = seededFirst;
    const touches = [copied, seededFirst, unindexed];
    const kept = [{ ...copied, body: "" }, seededFirst, { ...unindexed, body: "" }];
    serve({
      [`/person?prospect=${replier.id}`]: { prospect: { id: replier.id }, touches },
      "/queue/5": { prospect: { id: replier.id }, timeline: touches },
    });
    const person = (await captureBody(`/person?prospect=${replier.id}`, DEMO)) as PersonView;
    expect(person.touches).toEqual(kept);
    expect(await captureBody("/queue/5", DEMO)).toMatchObject({ timeline: kept });
  });
});

describe("other seed-built fixtures", () => {
  it("answers onboarding from the seed's config, never the live one", async () => {
    const fetch = serve({});
    const body = (await captureBody("/onboarding", DEMO)) as OnboardingStatus;
    expect(body).toMatchObject({
      demo: true,
      autoOpen: false,
      aiVerified: false,
      verifiedAt: null,
      missing: ["Verified AI connection"],
      nextStep: 3,
      provider: "openrouter",
      context: { founderName: "Mira Vance", productDomain: "tracepoint.dev" },
      credentials: { openrouter: true, openai: false, anthropic: false, proxy: false },
    });
    expect(body.model).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("publishes only the LinkedIn touches the seed sent, with no live invite or upcoming steps", async () => {
    serve({
      "/cadences/4/sequence?play=job-change": {
        linkedInSent: [sent(2, SEEDED_NOTE), sent(3, "A message sent from this home")],
        invite: { sentOn: "2026-08-01", expiresOn: "2026-08-22" },
        upcoming: [
          {
            stepIndex: 4,
            label: "LinkedIn message",
            channel: "linkedin",
            isBreakup: false,
            dayOffset: 3,
            awaitsAcceptance: true,
            text: "A preview written in this home",
          },
        ],
      },
      "/cadences/2/sequence?play=show-hn": {
        linkedInSent: [sent(2, SEEDED_NOTE)],
        invite: null,
        upcoming: [],
      },
    });
    expect(await captureBody("/cadences/4/sequence?play=job-change", DEMO)).toEqual({
      linkedInSent: [sent(2, SEEDED_NOTE)],
      invite: null,
      upcoming: [],
    });
    // The same words for another person are not the seed's.
    expect(await captureBody("/cadences/2/sequence?play=show-hn", DEMO)).toEqual({
      linkedInSent: [],
      invite: null,
      upcoming: [],
    });
  });

  it("publishes no draft history, since the seed writes none", async () => {
    const fetch = serve({});
    expect(await captureBody("/queue/12/drafts", DEMO)).toEqual({ versions: [] });
    expect(await captureBody("/cadences/4/drafts?play=show-hn", DEMO)).toEqual({ versions: [] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads the seed anchor from the demo home's marker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capture-anchor-"));
    try {
      expect(await readSeedAnchor(dir)).toBeNull();
      writeFileSync(
        join(dir, ".demo-home"),
        `seeded by oneshot-gtm demo seed\nanchor=${ANCHOR.toISOString()}\n`,
      );
      expect(await readSeedAnchor(dir)).toEqual(ANCHOR);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("captures only from a server whose ledger holds the named home's seed, to the millisecond", async () => {
  const triggers = buildDemoDataset(ANCHOR).triggers.map((t) => ({
    name: t.name,
    lastPolledAt: t.lastPolledAt,
  }));
  serve({ "/triggers": { triggers } });
  expect(await servesSeed(ANCHOR)).toBe(true);
  // Seeded the same day, a second later: not the home being served.
  expect(await servesSeed(new Date(ANCHOR.getTime() + 1000))).toBe(false);
  expect(await servesSeed(new Date("2026-09-01T09:00:00.000Z"))).toBe(false);
});

describe("phone guard", () => {
  it("allows the fiction range and flags any other number, however it is written", () => {
    expect(phoneLeaks(JSON.stringify(DEMO_CALLS))).toEqual([]);
    expect(phoneLeaks('"+1 (415) 555-0142" "415-555-0199" "415.555.0100"')).toEqual([]);
    expect(phoneLeaks('"(415)555-0142" "(415) 555-0142"')).toEqual([]);
    expect(phoneLeaks('"+14155551234"')).toEqual(["+14155551234"]);
    expect(phoneLeaks('"+1 415 555 0200"')).toEqual(["+1 415 555 0200"]);
    // With a +, the 555-01xx digits pass only as +1 and ten digits.
    expect(phoneLeaks('"+43 1 555 0142"')).toEqual(["+43 1 555 0142"]);
    expect(phoneLeaks('"+4155550142"')).toEqual(["+4155550142"]);
    expect(phoneLeaks('"(415)555-1234"')).toEqual(["(415)555-1234"]);
    expect(phoneLeaks('{"detail":"(415)5551234"}')).toEqual(["(415)5551234"]);
    expect(phoneLeaks('{"detail":"Berlin office +49 30 12345678"}')).toEqual(["+49 30 12345678"]);
    expect(phoneLeaks('{"detail":"+44 20 7946 0958."}')).toEqual(["+44 20 7946 0958"]);
    // Split across lines, as a pasted signature would be.
    expect(phoneLeaks(JSON.stringify({ detail: "Tel:\n415\n555\n1234" }))).toEqual([
      "415\n555\n1234",
    ]);
    expect(phoneLeaks(JSON.stringify({ detail: "+1 415\n555 0142" }))).toEqual([]);
    // Doubled separators, as hand-typed numbers often have.
    expect(phoneLeaks('{"detail":"+1 (512)  777-1234"}')).toEqual(["+1 (512)  777-1234"]);
    expect(phoneLeaks('{"detail":"(512)  777  1234"}')).toEqual(["(512)  777  1234"]);
    expect(phoneLeaks('{"detail":"+1 (415)  555-0142"}')).toEqual([]);
    expect(phoneLeaks('{"detail":"(415)5550142","id":4155551234}')).toEqual([]);
    expect(phoneLeaks('{"detail":"ring +1(415)555-1234"}')).toEqual(["+1(415)555-1234"]);
    expect(phoneLeaks('{"detail":"ring +1(415)555-0142","id":14155551234}')).toEqual([]);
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

  it("flags a national number with a trunk prefix, but not fiction, dates or ids", () => {
    expect(phoneLeaks('{"detail":"London office 020 7123 4567"}')).toEqual(["020 7123 4567"]);
    expect(phoneLeaks('"(020) 7123 4567" "020-7123-4567"')).toEqual([
      "(020) 7123 4567",
      "020-7123-4567",
    ]);
    // Ten digits, and with no separators at all.
    expect(phoneLeaks('"01 23 45 67 89" "0412 345 678"')).toEqual([
      "01 23 45 67 89",
      "0412 345 678",
    ]);
    expect(phoneLeaks('{"phone":"02071234567"}')).toEqual(["02071234567"]);
    expect(phoneLeaks(JSON.stringify({ detail: "Tel:\n020 7123\n4567" }))).toEqual([
      "020 7123\n4567",
    ]);
    // Any separator normalizePhone reads, in runs of any length: an indented second line.
    expect(phoneLeaks('"030/12345678" "030 / 1234 5678"')).toEqual([
      "030/12345678",
      "030 / 1234 5678",
    ]);
    expect(phoneLeaks(JSON.stringify({ detail: "Tel: 020\n    7123 4567" }))).toEqual([
      "020\n    7123 4567",
    ]);
    // An attached extension is not part of the number, and hides none of it.
    expect(phoneLeaks('"020 7123 4567x12" "02071234567X12"')).toEqual([
      "020 7123 4567",
      "02071234567",
    ]);
    expect(phoneLeaks('"020 7123 4567ext. 12" "020 7123 4567 extension 12"')).toEqual([
      "020 7123 4567",
    ]);
    expect(phoneLeaks('"01.05.2026 89x12"')).toEqual(["01.05.2026 89"]);
    // After a fictional number, which stays allowed and hides nothing.
    expect(phoneLeaks('"415 555 0142 or 020 7123 4567"')).toEqual(["020 7123 4567"]);
    expect(phoneLeaks('"415 555 0142 020 7123 4567"')).toEqual(["020 7123 4567"]);
    expect(phoneLeaks('"415-555-0142/020 7123 4567"')).toEqual(["020 7123 4567"]);
    expect(phoneLeaks('"415.555.0142.020 7123 4567" "2026-12-14/020 7123 4567"')).toEqual([
      "020 7123 4567",
    ]);
    // The 01xx that ends a fictional number does not start a national one.
    expect(phoneLeaks('"415 555 0142 415 555 0143" "415-555-0142 415-555-0143"')).toEqual([]);
    expect(phoneLeaks('"(415) 555 0142 (415) 555 0143" "4155550142"')).toEqual([]);
    // A trunk prefix in front of one makes it a national number, however it is split.
    expect(phoneLeaks('"0 207 555 0142"')).toEqual(["0 207 555 0142"]);
    expect(phoneLeaks('"(0) 207 555 0142" "0-207-555-0142"')).toEqual([
      "(0) 207 555 0142",
      "0-207-555-0142",
    ]);
    expect(phoneLeaks('"415 555 0142 0 207 555 0142"')).toEqual(["0 207 555 0142"]);
    // Too short or too long to be one, and dates, clock times and ids.
    expect(phoneLeaks('"020 7123 45" "0000000000000042" "0.004 USDC"')).toEqual([]);
    expect(phoneLeaks('"2026-12-01 - 2026-12-14" "2026-01-05 2026-01-06"')).toEqual([]);
    expect(phoneLeaks('"2026-12-03 07:45:00" "07:45:00, 09:31:00 UTC"')).toEqual([]);
    expect(
      phoneLeaks('{"id":"req_demo_0000012345","hash":"ab0207123456cd","n":2071234567}'),
    ).toEqual([]);
    // Letters after the digits make an id unless they spell an extension and its digits.
    expect(phoneLeaks('"02071234567x" "02071234567xyz" "0207123456x12ab"')).toEqual([]);
    // Dates that lead with the day or month, alone, with a clock time and as a range.
    expect(phoneLeaks('"01.05.2026 09:30" "05/01/2026 9:30" "1-5-2026 09:30"')).toEqual([]);
    expect(phoneLeaks('"01/05/2026 - 02/05/2026" "2026/01/05 2026/01/06"')).toEqual([]);
    expect(phoneLeaks('"01/05/26 02/05/26"')).toEqual([]);
    expect(phoneLeaks('"01/05/26 8976"')).toEqual(["01/05/26 8976"]);
    // A date beside a number hides none of it, and a number in pairs is not a date.
    expect(phoneLeaks('"01.05.2026 020 7123 4567" "030/12345678 01.05.2026"')).toEqual([
      "020 7123 4567",
      "030/12345678",
    ]);
    expect(phoneLeaks('"01.23.45.67.89" "01.05.2026.09"')).toEqual([
      "01.23.45.67.89",
      "01.05.2026.09",
    ]);
    // A clock time before a date, and dates glued into a range, are still no number.
    expect(phoneLeaks('"09:00 2026-12-14" "09:00:00 01.05.2026" "3:05 2026-01-05"')).toEqual([]);
    expect(phoneLeaks('"2026-12-01/2026-12-14" "15.01.2026-16.01.2026"')).toEqual([]);
    // A trunk group in front of date-shaped digits is a number, whether or not the date exists.
    expect(phoneLeaks('"(020) 30-30-2020" "020 12-12-2020"')).toEqual([
      "(020) 30-30-2020",
      "020 12-12-2020",
    ]);
    // No date on the calendar is exempt, and a number after a clock time still shows.
    expect(phoneLeaks('"02.30.2026 07" "09:00 020 7123 4567"')).toEqual([
      "02.30.2026 07",
      "020 7123 4567",
    ]);
  });

  it.each([
    ["Phone 1:01 23 45 67 89", ["01 23 45 67 89"]],
    ["Phone 42:01 23 45 67 89", ["01 23 45 67 89"]],
    ["$49.00 2026-12-14", []],
    ["0.50 2026-12-14", []],
    ["$49.00 2026-02-30", ["00 2026-02-30"]],
    ["09:15:30.000 2026-12-14", []],
    ["09:00 - 2026-12-14", []],
    ["09:15:30.000 020 7123 4567", ["020 7123 4567"]],
    ["09:15:30.000 2026-12-14 020 7123 4567", ["020 7123 4567"]],
    ["$49.00 (2026-12-14)", []],
    ["$49.00 / 2026-12-14", []],
    ["09:00 (2026-12-14)", []],
    ["09:00 / 2026-12-14", []],
    ["09:00/2026-12-14", []],
    ["10.30.00 - 2026-12-14", []],
    ["$49.00 (2026-02-30)", ["00 (2026-02-30"]],
    ["Phone 1:01 (23) 45 67 89", ["01 (23) 45 67 89"]],
    ["09:00 (2026-12-14) / 020 7123 4567", ["020 7123 4567"]],
    ["49,00 2026-12-14", []],
    ["1.000,00 (2026-12-14)", []],
    ["09:15:30,000 2026-12-14", []],
    ["49,00 2026-02-30", ["00 2026-02-30"]],
    ["49,00 020 7123 4567", ["020 7123 4567"]],
    ["Phone 1:01-23-04-2026x12", ["01-23-04-2026"]],
    ["Phone 1:01-23-04-2026 ext 12", ["01-23-04-2026"]],
    ["Phone 1:01-23-04-2026;ext=12", ["01-23-04-2026"]],
    ["Phone 1:01-23-04-2026 #12", ["01-23-04-2026"]],
    ["Phone 1:01 23-04-2026 #12", ["01 23-04-2026"]],
    ["Line 1:01-23-04-2026 #12", ["01-23-04-2026"]],
    ["Telephone 1:01 23-04-2026 #12", ["01 23-04-2026"]],
    ["Telephone 1:01 23-04-2026 work", ["01 23-04-2026"]],
    ["Bureau 2:01 23/04/26 78 work", ["01 23/04/26 78"]],
    ["Telefon 1:01 23-04-2026 #12", ["01 23-04-2026"]],
    ["Telefon 1:01 23/04/26 78 work", ["01 23/04/26 78"]],
    ["Tél 1:01 23-04-2026 #12", ["01 23-04-2026"]],
    ["Tél. 1:01 23-04-2026 work", ["01 23-04-2026"]],
    ["Te\u0301l 1:01 23-04-2026 #12", ["01 23-04-2026"]],
    ["Teléfono 2:01 23-04-2026 #12", ["01 23-04-2026"]],
    ["Telesales 9:05 12/14/26 30 people", []],
    ["09:00 2026-12-14 #2", []],
    ["met 09:05 2026-12-14 #2", []],
    ["Meeting 9:01 23-04-2026 #12", []],
    ["09:00/2026-12-14 #2", []],
    ["$49.00 2026-12-14 #2", []],
    ["09:00:00.000 12/14/26 #2", []],
    ["Tel: 030.1234567 1/5/2026", ["030.1234567"]],
    ["0.1612 12/14/26", ["0.1612 12/14/26"]],
    ["0.1612 1/5/2026", ["0.1612 1/5/2026"]],
    ["TEL 0.1612 1/5/2026", ["0.1612 1/5/2026"]],
    ["USD 0.1612 1/5/2026", []],
    ["€ 0.1612 12/14/26", []],
    ["$0.1612 12/14/26", []],
    ["$0.004 2026-12-14", []],
    ["$0.004 12/14/26", []],
    ["$49.004 2026-12-14", []],
    ["0,004 2026-12-14", []],
    ["$5,000 2026-12-14", []],
    ["$0.004 2026-02-30", ["0.004 2026-02"]],
    ["$0.004 020 7123 4567", ["020 7123 4567"]],
    ["09:00:00.000 12/14/26", []],
    ["09:00:00.000 12/14/26 30 guests", []],
    ["09:00 12/14/26 30 guests", []],
    ["09:00 12/14/26 30 people", []],
    ["at 9:05 12/14/26 30 people", []],
    ["starts 9:05 12/14/26 30 people", []],
    ["09:00 01/05/26 30 élèves", []],
    ["030.1234567 09:00:00.000 1/5/26 30 guests 020 7123 4567", ["030.1234567", "020 7123 4567"]],
    ["09:00 01/05/26 0161 496 0123", ["0161 496 0123"]],
    ["09:00:00.000 (12/14/26)", []],
    ["09:00:00.000 02/30/26", ["00.000 02/30/26"]],
    ["09:00 01/05/26 8976", ["01/05/26 8976"]],
    ["09:00 01/05/26 8976 Paris", ["01/05/26 8976"]],
    ["Phone 1:01 23/04/26 78", ["01 23/04/26 78"]],
    ["Phone 1:01 23/04/26 78 work", ["01 23/04/26 78"]],
    ["01.42.10.11.25", ["01.42.10.11.25"]],
  ] as const)("checks phone boundaries in a captured note: %s", async (note, expected) => {
    const text = JSON.stringify({ note });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "capture-guard-"));
    try {
      writeFileSync(join(dir, "person.json"), text);
      expect(await guard(dir)).toBe(expected.length === 0);
      for (const phone of expected)
        expect(error).toHaveBeenCalledWith(expect.stringContaining(`number: ${phone}`));
      expect(phoneLeaks(text)).toEqual(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
      writeFileSync(join(dir, "person.json"), JSON.stringify({ note: "ring 020 7123 4567" }));
      expect(await guard(dir)).toBe(false);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("020 7123 4567"));
      // Each alone in the tree: a slash, an indented second line, an attached extension.
      for (const [written, reported] of [
        ["030/12345678", "030/12345678"],
        ["020\n    7123 4567", "020\n    7123 4567"],
        ["0161 496 0123x12", "0161 496 0123"],
        ["01.05.2026 89x12", "01.05.2026 89"],
        ["(020) 30-30-2020", "(020) 30-30-2020"],
        ["415-555-0142/020 7123 4567", "020 7123 4567"],
      ] as const) {
        writeFileSync(join(dir, "person.json"), JSON.stringify({ note: `ring ${written}` }));
        expect(await guard(dir)).toBe(false);
        expect(error).toHaveBeenLastCalledWith(expect.stringContaining(`number: ${reported}`));
      }
      // A day-first date and a clock time are no number: the tree is clean again.
      writeFileSync(join(dir, "person.json"), JSON.stringify({ note: "met 01.05.2026 09:30" }));
      expect(await guard(dir)).toBe(true);
      // So are a clock time before a date, and a fictional number before a slash.
      for (const note of ["met 09:00 2026-12-14", "ring 415-555-0142/415-555-0143"]) {
        writeFileSync(join(dir, "person.json"), JSON.stringify({ note }));
        expect(await guard(dir)).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
