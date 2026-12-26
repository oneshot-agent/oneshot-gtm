import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallBrief, CallListResponse, CallListRow } from "@oneshot-gtm/shared-types";
import { api } from "../src/api/client.ts";
import {
  briefKey,
  CallHistory,
  dialledNumber,
  saveCall,
} from "../src/components/calls/DialPanel.tsx";
import { CallStepActions } from "../src/components/calls/CallStepActions.tsx";
import { CallsView, validateCallsSearch, withCallsFilter } from "../src/routes/calls.tsx";
import {
  beginCall,
  defaultHoldUntil,
  dialKeyAction,
  inCallWindow,
  dialReducer,
  findRow,
  rowKeptOutOfFilter,
  logCallRequest,
  newSaveKey,
  nextRow,
  OUTCOME_KEYS,
  rowId,
  saveKeyOf,
  stepOfLog,
  timerAfterLog,
  timersAfterLog,
  type DialKeyEvent,
  type DialState,
} from "../src/lib/dialler.ts";

// Privacy mode, switched per test.
const privacy = vi.hoisted(() => ({ masked: false }));
vi.mock("../src/lib/privacy.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/privacy.tsx")>();
  const { applyMask } = await import("../src/lib/mask.ts");
  return {
    ...actual,
    usePrivacy: () => ({ masked: privacy.masked, setMasked: () => {} }),
    useMask: () => (kind: Parameters<typeof applyMask>[1], value: string | null | undefined) =>
      applyMask(privacy.masked, kind, value),
  };
});

// Links need a router; the page's own logic doesn't. Render them as plain anchors.
vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    Link: ({
      to,
      search,
      hash,
      children,
      className,
    }: {
      to: string;
      search?: Record<string, string>;
      hash?: string;
      children: ReactNode;
      className?: string;
    }) => (
      <a
        href={`${to}${search ? `?${new URLSearchParams(search)}` : ""}${hash ? `#${hash}` : ""}`}
        className={className}
      >
        {children}
      </a>
    ),
  };
});

const row = (over: Partial<CallListRow> = {}): CallListRow => ({
  prospectId: 1,
  name: "Dana Reyes",
  title: "COO",
  company: "Acme Dental",
  roleGroup: "operations",
  phone: "+15125551234",
  queueId: 10,
  local: { zones: ["America/Chicago"], localTime: "10:05", inWindow: true, opensAt: null },
  playName: "post-funding",
  currentStep: 1,
  enrolledAt: "2026-11-10T10:00:00.000Z",
  section: "due",
  reason: "replied: interested",
  lastTouchAt: "2026-11-15T10:00:00Z",
  lastCall: null,
  ...over,
});
const data = (over: Partial<CallListResponse> = {}): CallListResponse => ({
  enabled: true,
  dialMode: "tel",
  window: { start: "09:00", end: "17:00", weekdays: true },
  due: [row()],
  list: [
    row({
      prospectId: 2,
      name: "Sam Ortiz",
      section: "list",
      playName: null,
      currentStep: null,
      enrolledAt: null,
      reason: "other",
    }),
    row({
      prospectId: 3,
      name: "Lee Park",
      section: "list",
      playName: null,
      currentStep: null,
      enrolledAt: null,
      reason: "other",
    }),
  ],
  ...over,
});
const brief: CallBrief = {
  opener: "Hi Dana, it's Jo from OneShot, I emailed last week.",
  offer: "A two-week pilot on your recall list.",
  questions: ["Who owns recalls today?"],
  objections: [{ objection: "No budget", answer: "The pilot is free." }],
  voicemail: "Jo from OneShot, about the recall pilot.",
  gatekeeper: "Ask for the COO.",
  flags: ["slogan-line"],
};

let client = new QueryClient();
function render(node: ReactElement): string {
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}
const page = (d: CallListResponse | undefined, selected?: number) =>
  render(<CallsView data={d} selected={selected} onOpen={() => {}} />);
const key = (
  k: string,
  target: unknown = null,
  mods: Partial<DialKeyEvent> = {},
): DialKeyEvent => ({
  key: k,
  target: target as EventTarget | null,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  ...mods,
});

// A Wednesday, 10:05 in Chicago and 01:05 Thursday in Tokyo: the page reads
// the call window on this clock, not on the server's last reading.
const NOW = new Date("2026-11-18T16:05:00Z");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  client.clear();
  client = new QueryClient();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Calls page", () => {
  it("lists the Due and Call list sections", () => {
    const html = page(data());
    expect(html).toContain(">Due (1)</h2>");
    expect(html).toContain(">Call list (2)</h2>");
    for (const name of ["Dana Reyes", "Sam Ortiz", "Lee Park"]) expect(html).toContain(name);
    expect(html).toContain("replied: interested");
    expect(html).toContain("10:05 their time");
  });

  it("dials by tel: link inside the window", () => {
    const html = page(data());
    expect(html).toContain('href="tel:+15125551234"');
    expect(html).toContain("Call</a>");
  });

  it("never dials when the server is a demo install, in the list or the open panel", () => {
    const html = page(data({ readOnly: true }), 2);
    expect(html).toContain("Call");
    expect(html).not.toContain("tel:");
    // A normal build reading a demo server: Call is shown, disabled, and says why.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="Read-only demo: calls are off"/);
  });

  it("hides Call outside their window on this clock, whatever the last poll said", () => {
    // The server read it as inside; it is 01:05 in Tokyo now.
    const local = { zones: ["Asia/Tokyo"], localTime: "16:55", inWindow: true, opensAt: null };
    const html = page(data({ due: [row({ local })], list: [] }));
    expect(html).toContain("calls at 09:00 their time");
    expect(html).toContain("01:05 their time");
    expect(html).not.toContain("tel:");
    expect(html).not.toContain("Call</a>");
  });

  it("shows Call once the window opened since the last poll", () => {
    const local = {
      zones: ["America/Chicago"],
      localTime: "08:58",
      inWindow: false,
      opensAt: null,
    };
    const html = page(data({ due: [row({ local })], list: [] }));
    expect(html).toContain("Call</a>");
    expect(html).not.toContain("calls at 09:00");
  });

  it("keeps the page and the open panel when a refresh fails", () => {
    const html = render(
      <CallsView data={data()} error={new Error("offline")} selected={1} onOpen={() => {}} />,
    );
    expect(html).toContain("couldn&#x27;t refresh calls · offline");
    expect(html).toContain(">Due (1)</h2>");
    expect(html).toContain("Do not contact");
    const first = render(
      <CallsView data={undefined} error={new Error("offline")} selected={1} onOpen={() => {}} />,
    );
    expect(first).toContain("couldn&#x27;t load calls · offline");
  });

  it("shows No number, with a link to the queue row when there is one", () => {
    const html = page(data({ due: [row({ phone: null })], list: [] }));
    expect(html).toContain("No number");
    expect(html).toContain('href="/prospects?q=Dana+Reyes"');
    expect(html).not.toContain("tel:");
    const bare = page(data({ due: [row({ phone: null, queueId: null })], list: [] }));
    expect(bare).toContain("No number");
    expect(bare).not.toContain("Find phone");
  });

  it("points to Setup when calls are off", () => {
    const html = page(data({ enabled: false, due: [], list: [] }));
    expect(html).toContain("Calls are off for this workspace");
    expect(html).toContain('href="/setup#calls"');
    expect(html).not.toContain("Call list");
  });

  it("opens the dial panel with the brief, outcome keys and Save & next", () => {
    client.setQueryData(briefKey({ prospectId: 2, playName: null }), brief);
    const html = page(data(), 2);
    expect(html).toContain("Hi Dana, it&#x27;s Jo from OneShot, I emailed last week.");
    expect(html).toContain("No budget");
    expect(html).toContain("Check the wording: slogan line");
    for (const o of OUTCOME_KEYS) expect(html).toContain(o.title);
    expect(html).toContain('<kbd class="font-mono text-[10px] opacity-60">0</kbd>Do not contact');
    expect(html).toContain("Save &amp; next");
    // The last row of a section, and the only due row, save without a next.
    expect(page(data(), 3)).not.toContain("Save &amp; next");
    expect(page(data(), 1)).not.toContain("Save &amp; next");
  });

  it("puts a Call button that rings your phone in the panel when the bridge is set", () => {
    const html = page(data({ dialMode: "bridge" }), 1);
    const button =
      /<button([^>]*)title="Rings your phone, then theirs"([^>]*)>.*?Call<\/button>/.exec(html);
    expect(button).not.toBeNull();
    // Enabled: inside the window, and not a demo.
    expect(`${button![1]}${button![2]}`).not.toContain('disabled=""');
    expect(html).not.toContain("Ring my phone");
    expect(html).not.toContain("tel:");
  });
});

describe("Calls page: role and size filters", () => {
  it("renders the Role and Size selects when the page can filter", () => {
    const html = render(
      <CallsView
        data={data()}
        selected={undefined}
        onOpen={() => {}}
        role="operations"
        size={null}
        onFilter={() => {}}
      />,
    );
    expect(html).toContain('aria-label="Filter by role"');
    expect(html).toContain('aria-label="Filter by company size"');
    expect(html).toContain('<optgroup label="Locations">');
    expect(html).toMatch(/<option value="operations" selected="">/);
    expect(page(data())).not.toContain("Filter by role");
  });

  it("keeps the selects while loading and after a failed filtered load, and says when a scan was capped", () => {
    const filtering = {
      onOpen: () => {},
      role: "operations" as const,
      size: null,
      onFilter: () => {},
    };
    const loading = render(<CallsView data={undefined} selected={undefined} {...filtering} />);
    expect(loading).toContain('aria-label="Filter by role"');
    const failed = render(
      <CallsView data={undefined} error={new Error("boom")} selected={undefined} {...filtering} />,
    );
    expect(failed).toContain('aria-label="Filter by role"');
    expect(failed).toContain("couldn&#x27;t load calls · boom");
    const capped = render(
      <CallsView data={{ ...data(), listScanCapped: true }} selected={undefined} {...filtering} />,
    );
    expect(capped).toContain("Only the first 10,000 people with a number were checked");
  });

  it("keeps the open row when a filter leaves it out, and only then", () => {
    const open = row({ prospectId: 4, title: "COO", sites: 3 });
    expect(rowKeptOutOfFilter(open, 4, undefined, { role: "leader" })).toBe(open);
    expect(rowKeptOutOfFilter(open, 4, undefined, { size: "sites:21+" })).toBe(open);
    // A row the filter still admits left the list for another reason: it closes.
    expect(rowKeptOutOfFilter(open, 4, undefined, { role: "operations" })).toBeNull();
    expect(rowKeptOutOfFilter(open, 4, undefined, {})).toBeNull();
    expect(rowKeptOutOfFilter(open, 5, undefined, { role: "leader" })).toBeNull();
    expect(rowKeptOutOfFilter(null, 4, undefined, { role: "leader" })).toBeNull();
  });

  it("marks kept results as updating instead of a final empty list", () => {
    const html = render(
      <CallsView
        data={data({ due: [], list: [] })}
        selected={undefined}
        onOpen={() => {}}
        role="finance"
        size={null}
        onFilter={() => {}}
        updating
      />,
    );
    expect(html).toContain("updating…");
    expect(html).not.toContain("in this filter.");
  });

  it("shows the company size after the title and company", () => {
    const html = page(data({ due: [row({ staff: 131, sites: 3 })], list: [] }));
    expect(html).toContain("COO · Acme Dental · 131 staff · 3 locations");
    expect(page(data({ due: [row()], list: [] }))).toContain("COO · Acme Dental</div>");
  });

  it("reads role and size from the URL, dropping unknown values", () => {
    expect(validateCallsSearch({ role: "operations", size: "sites:2-5" })).toEqual({
      role: "operations",
      size: "sites:2-5",
    });
    expect(validateCallsSearch({ role: "boss", size: "huge", prospect: "4", play: "p" })).toEqual({
      prospect: 4,
      play: "p",
    });
  });

  it("a filter change keeps the open row; All clears the field", () => {
    const open = { prospect: 4, play: "p", role: "operations" as const };
    expect(withCallsFilter(open, { size: "unknown" })).toEqual({ ...open, size: "unknown" });
    expect(withCallsFilter(open, { role: undefined })).toEqual({ prospect: 4, play: "p" });
  });

  it("sends the filter to the server", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(JSON.stringify(data()), { status: 200 }));
    await api.calls({ role: "finance", size: "staff:51-200" });
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(
      /\/calls\?role=finance&size=staff%3A51-200$/,
    );
    await api.calls();
    expect(String(fetchMock.mock.calls[1]![0])).toMatch(/\/calls$/);
  });
});

describe("call window on the browser clock", () => {
  const win = { start: "09:00", end: "17:00", weekdays: true };

  it("needs every zone inside the window; an unknown zone counts as inside", () => {
    expect(inCallWindow(["America/Chicago"], win, NOW)).toBe(true);
    expect(inCallWindow(["America/Chicago", "Asia/Tokyo"], win, NOW)).toBe(false);
    expect(inCallWindow([], win, NOW)).toBe(true);
    expect(inCallWindow(["Not/AZone", "America/Chicago"], win, NOW)).toBe(true);
  });

  it("ends at the window's end and skips weekends when asked", () => {
    expect(inCallWindow(["America/Chicago"], win, new Date("2026-11-18T22:59:00Z"))).toBe(true);
    expect(inCallWindow(["America/Chicago"], win, new Date("2026-11-18T23:00:00Z"))).toBe(false);
    const saturday = new Date("2026-11-21T16:05:00Z");
    expect(inCallWindow(["America/Chicago"], win, saturday)).toBe(false);
    expect(inCallWindow(["America/Chicago"], { ...win, weekdays: false }, saturday)).toBe(true);
  });

  it("checks again when Call is clicked, and stops the link when the window has closed", () => {
    const r = row();
    const handlers = { start: vi.fn(), refresh: vi.fn() };
    const e = { preventDefault: vi.fn() };
    expect(beginCall(e, r, win, handlers, NOW)).toBe(true);
    expect(handlers.start).toHaveBeenCalledTimes(1);
    expect(e.preventDefault).not.toHaveBeenCalled();

    expect(beginCall(e, r, win, handlers, new Date("2026-11-18T23:30:00Z"))).toBe(false);
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
    expect(handlers.refresh).toHaveBeenCalledTimes(1);
    expect(handlers.start).toHaveBeenCalledTimes(1);
  });
});

describe("dial keys and Save & next", () => {
  const start: DialState = { outcome: null, note: "", holdUntil: "2026-11-24" };

  it("maps 1–9 then 0 to the outcomes in list order", () => {
    expect(OUTCOME_KEYS.map((o) => o.key)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      "0",
    ]);
    expect(dialKeyAction(key("1"))).toEqual({ kind: "pick", outcome: "no_answer" });
    expect(dialKeyAction(key("0"))).toEqual({ kind: "pick", outcome: "do_not_contact" });
    expect(dialKeyAction(key("x"))).toBeNull();
  });

  it("leaves keys typed in the note alone, but ⌘↵ still saves", () => {
    const textarea = { tagName: "TEXTAREA" };
    expect(dialKeyAction(key("1", textarea))).toBeNull();
    expect(dialKeyAction(key("Enter", textarea))).toBeNull();
    expect(dialKeyAction(key("Enter", textarea, { metaKey: true }))).toEqual({ kind: "save" });
    expect(dialKeyAction(key("2", null, { metaKey: true }))).toBeNull();
  });

  it("leaves Enter to a focused button, link or switch; ⌘↵ and digits still work there", () => {
    const button = { tagName: "BUTTON", getAttribute: () => null };
    const link = { tagName: "A", getAttribute: () => null };
    const toggle = {
      tagName: "SPAN",
      getAttribute: (n: string) => (n === "role" ? "switch" : null),
    };
    for (const target of [button, link, toggle]) {
      expect(dialKeyAction(key("Enter", target))).toBeNull();
      expect(dialKeyAction(key("Enter", target, { ctrlKey: true }))).toEqual({ kind: "save" });
    }
    expect(dialKeyAction(key("3", button))).toEqual({ kind: "pick", outcome: "gatekeeper" });
    expect(dialKeyAction(key("Enter", { tagName: "BODY", getAttribute: () => null }))).toEqual({
      kind: "save",
    });
  });

  it("stays on the row the founder opened while the save ran", async () => {
    const log = vi.fn().mockResolvedValue({});
    const open = vi.fn();
    const req = logCallRequest({ ...start, outcome: "no_answer" }, {})!;
    // Row 1 saved; meanwhile row 3 was opened.
    await saveCall(log, row(), req, row({ prospectId: 2 }), open, (r) => r.prospectId === 3);
    expect(log).toHaveBeenCalledWith(1, { outcome: "no_answer" });
    expect(open).not.toHaveBeenCalled();
  });

  it("a key logs its outcome and Enter moves to the next row", async () => {
    const rows = data().list;
    let state = start;
    const pick = dialKeyAction(key("2"));
    if (pick && pick.kind !== "save") state = dialReducer(state, pick);
    state = dialReducer(state, { kind: "note", note: "  left a message  " });
    expect(dialKeyAction(key("Enter"))).toEqual({ kind: "save" });

    const log = vi.fn().mockResolvedValue({});
    const open = vi.fn();
    const req = logCallRequest(state, { durationSec: 41.6, playName: null })!;
    await saveCall(log, rows[0]!, req, nextRow(rows, rows[0]!), open, (r) => r.prospectId === 2);
    expect(log).toHaveBeenCalledWith(2, {
      outcome: "voicemail",
      note: "left a message",
      durationSec: 42,
    });
    expect(open).toHaveBeenCalledWith(rows[1]);

    // The section's last row closes the panel.
    await saveCall(log, rows[1]!, req, nextRow(rows, rows[1]!), open, (r) => r.prospectId === 3);
    expect(open).toHaveBeenLastCalledWith(null);
  });

  it("does not move on when the log fails", async () => {
    const open = vi.fn();
    const log = vi.fn().mockRejectedValue(new Error("offline"));
    const req = logCallRequest({ ...start, outcome: "no_answer" }, {})!;
    await expect(
      saveCall(log, row(), req, row({ prospectId: 2 }), open, () => true),
    ).rejects.toThrow("offline");
    expect(open).not.toHaveBeenCalled();
  });

  it("posts the outcome, the play and the hold date only for Not now", async () => {
    expect(logCallRequest(start, {})).toBeNull();
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ call: { id: 9 } }), { status: 200 }));
    const req = logCallRequest(
      { outcome: "not_now", note: "", holdUntil: "2026-12-01" },
      { playName: "post-funding" },
    )!;
    await api.logCall(1, req);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/prospects/1/call");
    expect(init?.method).toBe("POST");
    // No confirmed note was touched: none is named, so the call keeps what it has.
    expect(JSON.parse(String(init?.body))).toEqual({
      outcome: "not_now",
      playName: "post-funding",
      holdUntil: "2026-12-01",
    });
    expect(
      logCallRequest({ outcome: "interested", note: "", holdUntil: "2026-12-01" }, {}),
    ).toEqual({ outcome: "interested" });
  });
});

describe("calls page: review fixes", () => {
  it("the default hold is seven calendar days ahead across a clock change", () => {
    const tz = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      // 168 hours from 00:30 on Oct 26 is 23:30 on Nov 1, after the clocks go back.
      expect(defaultHoldUntil(new Date(2026, 9, 26, 0, 30))).toBe("2026-11-02");
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it("a finished save spends only the timer it was submitted with", () => {
    const first = { prospectId: 1, at: 1000 };
    expect(timerAfterLog(first, { prospectId: 1, at: 1000 })).toBeNull();
    // Call pressed again for the same person while the save ran.
    const again = { prospectId: 1, at: 2000 };
    expect(timerAfterLog(again, { prospectId: 1, at: 1000 })).toBe(again);
    // Saved with no call running; one started since is kept.
    expect(timerAfterLog(again, { prospectId: 1, at: null })).toBe(again);
    // Someone else's timer is kept.
    expect(timerAfterLog({ prospectId: 2, at: 1000 }, { prospectId: 1, at: 1000 })).toEqual({
      prospectId: 2,
      at: 1000,
    });
    expect(timerAfterLog(null, { prospectId: 1, at: 1000 })).toBeNull();
  });

  it("posts the number dialled with the outcome", () => {
    expect(
      logCallRequest(
        { outcome: "wrong_number", note: "", holdUntil: "2026-12-01" },
        { phone: "+15126531187" },
      ),
    ).toEqual({ outcome: "wrong_number", phone: "+15126531187" });
  });

  it("a call row on the cadences page keeps a keyboard expand button", () => {
    const html = renderToStaticMarkup(
      <CallStepActions
        expanded={false}
        stopDisabled={false}
        onOpenCall={() => {}}
        onToggle={() => {}}
        onStop={() => {}}
      />,
    );
    expect(html).toContain("Open call");
    expect(html).toMatch(/<button[^>]*aria-expanded="false"/);
    expect(html).toContain('title="Stop cadence"');
  });

  it("names the number Call dialled, not one a refresh put on the row since", () => {
    const handlers = { start: vi.fn(), refresh: vi.fn() };
    const r = {
      phone: "+15126531187",
      local: { zones: [], localTime: null, inWindow: true, opensAt: null },
    };
    beginCall(
      { preventDefault: vi.fn() },
      r,
      { start: "00:00", end: "23:59", weekdays: false },
      handlers,
    );
    expect(handlers.start).toHaveBeenCalledWith("+15126531187");
    expect(dialledNumber(1000, "+15126531187", "+15126539999")).toBe("+15126531187");
    // No call started here: the number on the row is the one dialled by hand.
    expect(dialledNumber(null, null, "+15126539999")).toBe("+15126539999");
  });

  it("opens the Due row of the play named, for a person due in two plays", () => {
    const d = data({
      due: [
        row({ reason: "due: call · post-funding" }),
        row({ playName: "hiring", currentStep: 2, reason: "due: call · hiring" }),
      ],
    });
    expect(findRow(d, 1, "hiring")).toMatchObject({ playName: "hiring", currentStep: 2 });
    expect(findRow(d, 1)).toMatchObject({ playName: "post-funding" });
    // A play named whose row is gone opens nothing rather than another play's row.
    expect(findRow(d, 1, "gone")).toBeNull();
    expect(
      render(<CallsView data={d} selected={1} selectedPlay="gone" onOpen={() => {}} />),
    ).toContain("This person isn&#x27;t on the call list");
    expect(nextRow(d.due, d.due[0]!)).toBe(d.due[1]);
    const html = render(
      <CallsView data={d} selected={1} selectedPlay="hiring" onOpen={() => {}} />,
    );
    expect(html).toContain(">Due (2)</h2>");
    // The panel is the hiring row's: the last Due row, so Save has no next.
    expect(html).toContain(">Save</button>");
    expect(render(<CallsView data={d} selected={1} onOpen={() => {}} />)).toContain(
      "Save &amp; next",
    );
  });

  it("a log spends only its own row's started call", () => {
    const funding = { prospectId: 1, playName: "post-funding" };
    const hiring = { prospectId: 1, playName: "hiring" };
    const timers = {
      "1|post-funding": { prospectId: 1, at: 1000, phone: "+15125551234" },
      "1|hiring": { prospectId: 1, at: 2000, phone: "+15125559999" },
    };
    expect(timersAfterLog(timers, { row: funding, at: 1000 })).toEqual({
      "1|hiring": timers["1|hiring"],
    });
    // An older save never clears a newer attempt.
    expect(timersAfterLog(timers, { row: hiring, at: 500 })).toBe(timers);
    expect(timersAfterLog(timers, { row: { prospectId: 3, playName: null }, at: 1000 })).toBe(
      timers,
    );
  });

  it("a retry reuses its row's save id; a new call or a logged save takes a new one", () => {
    const keys = new Map<string, string>();
    const due = { prospectId: 1, playName: "post-funding" };
    const first = saveKeyOf(keys, due);
    expect(saveKeyOf(keys, due)).toBe(first);
    expect(saveKeyOf(keys, { prospectId: 1, playName: "hiring" })).not.toBe(first);
    // Call pressed again: the page drops the row's id, so the next save gets its own.
    keys.delete(rowId(due));
    expect(saveKeyOf(keys, due)).not.toBe(first);
  });

  it("a log names the step the row was on when Call was pressed", () => {
    const now = row({ currentStep: 2, enrolledAt: "2026-11-12T10:00:00.000Z" });
    const timer = {
      prospectId: 1,
      at: 1000,
      phone: null,
      currentStep: 1,
      enrolledAt: "2026-11-10T10:00:00.000Z",
    };
    expect(stepOfLog(timer, now)).toEqual({
      currentStep: 1,
      enrolledAt: "2026-11-10T10:00:00.000Z",
    });
    // Logged by hand, with no call started here: the row as the panel opened on it.
    expect(stepOfLog(null, now)).toEqual({
      currentStep: 2,
      enrolledAt: "2026-11-12T10:00:00.000Z",
    });
  });

  it("posts the step the row was opened on and the save's id", () => {
    const key = newSaveKey();
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(newSaveKey()).not.toBe(key);
    const state: DialState = { outcome: "no_answer", note: "", holdUntil: "2026-12-01" };
    expect(
      logCallRequest(state, {
        playName: "post-funding",
        currentStep: 1,
        enrolledAt: "2026-11-10T10:00:00.000Z",
        clientKey: key,
      }),
    ).toEqual({
      outcome: "no_answer",
      playName: "post-funding",
      currentStep: 1,
      enrolledAt: "2026-11-10T10:00:00.000Z",
      clientKey: key,
    });
    expect(logCallRequest(state, { currentStep: null })).toEqual({
      outcome: "no_answer",
      currentStep: null,
    });
  });

  it("privacy mode hides the brief and the call notes", () => {
    client.setQueryData(briefKey({ prospectId: 2, playName: null }), brief);
    client.setQueryData(["prospect-calls", 2], {
      calls: [
        {
          id: 1,
          prospectId: 2,
          playName: null,
          member: null,
          startedAt: "2026-11-17T10:00:00Z",
          durationSec: 30,
          outcome: "voicemail",
          note: "Asked about their recall backlog",
          provider: "tel",
          transcriptStatus: "none",
          transcript: null,
          suggestion: null,
        },
      ],
    });
    privacy.masked = true;
    try {
      const html = page(data(), 2);
      expect(html).not.toContain("No budget");
      expect(html).not.toContain("Asked about their recall backlog");
      expect(html).toContain("Hidden while privacy mode is on.");
      expect(html).toContain("Left voicemail");
    } finally {
      privacy.masked = false;
    }
    expect(page(data(), 2)).toContain("Asked about their recall backlog");
  });

  it("shows who decides, the question to ask first, and facts apart from hypotheses before dialling", () => {
    const guided: CallBrief = {
      ...brief,
      discovery: "When a vendor contract renews, who reads it first?",
      ifConfirmed: "Then we take one batch of renewals and agree what counts as renegotiated.",
      exit: "Sounds like you have it covered. What does that look like today?",
      pricing: "A four-week pilot on one agreed batch at $2,000.",
      facts: ["two sites in Austin", "forty vendors renew yearly"],
      offerSnapshot: {
        key: "k1",
        offer: "Renegotiate the renewals due this quarter",
        steps: "a list in a week",
        evidence: ["two sites in Austin", "forty vendors renew yearly"],
        named: { id: "vendor-renewals", version: 2 },
        value: "what this quarter's renewals cost",
        stall: "nobody owns the renewal dates",
        hypotheses: ["renewal dates live in one calendar"],
      },
    };
    client.setQueryData(briefKey({ prospectId: 2, playName: null }), guided);
    const html = page(data(), 2);
    const before = html.slice(html.indexOf('aria-label="Before you dial"'));
    expect(before).toContain("Decision maker</span>Sam Ortiz · COO · Acme Dental");
    expect(before).toContain("Ask first</span>When a vendor contract renews, who reads it first?");
    const facts = before.slice(before.indexOf('aria-label="Facts"'), before.indexOf("Hypotheses"));
    expect(facts).toContain("<li>two sites in Austin</li><li>forty vendors renew yearly</li>");
    expect(facts).not.toContain("one calendar");
    const hypotheses = before.slice(before.indexOf('aria-label="Hypotheses"'));
    expect(hypotheses).toContain(
      "<li>renewal dates live in one calendar</li>" +
        "<li>May have stalled: nobody owns the renewal dates</li>" +
        "<li>Could recover: what this quarter&#x27;s renewals cost</li></ul>",
    );
    // It sits above the script, and the guide's lines are paths in it.
    expect(html.indexOf("Before you dial")).toBeLessThan(html.indexOf(brief.opener.slice(0, 7)));
    for (const path of ["They confirm", "Not a problem", "Price"]) {
      expect(html).toContain(`aria-pressed="false">${path}</button>`);
    }
    expect(html).toContain("Listen: do they have the problem, or not?");
    privacy.masked = true;
    try {
      const hidden = page(data(), 2);
      expect(hidden).not.toContain("Before you dial");
      expect(hidden).not.toContain("forty vendors renew yearly");
      expect(hidden).not.toContain("who reads it first");
    } finally {
      privacy.masked = false;
    }
  });

  it("before dialling without a fitted offer: the first question and the offer's facts only", () => {
    const offerSnapshot = { key: "k1", offer: "o", steps: "s", evidence: ["two sites in Austin"] };
    // An offer not written from research: its evidence is not listed as fact.
    client.setQueryData(briefKey({ prospectId: 2, playName: null }), { ...brief, offerSnapshot });
    const unchecked = page(data(), 2);
    expect(unchecked).toContain("Ask first</span>Who owns recalls today?");
    expect(unchecked).toContain("Decision maker</span>Sam Ortiz");
    expect(unchecked).not.toContain('aria-label="Facts"');
    expect(unchecked).not.toContain("two sites in Austin");
    client.setQueryData(briefKey({ prospectId: 2, playName: null }), {
      ...brief,
      facts: ["two sites in Austin"],
      offerSnapshot,
    });
    const html = page(data(), 2);
    expect(html).toContain("Ask first</span>Who owns recalls today?");
    expect(html).toContain("<li>two sites in Austin</li>");
    expect(html).not.toContain("Hypotheses");
    for (const path of ["They confirm", "Not a problem", "Price"]) {
      expect(html).not.toContain(`>${path}</button>`);
    }
  });

  it("call history tells a failed read from an empty one", () => {
    const retry = vi.fn();
    const failed = renderToStaticMarkup(
      <CallHistory
        calls={undefined}
        isLoading={false}
        error={new Error("offline")}
        onRetry={retry}
        masked={false}
      />,
    );
    expect(failed).toContain("couldn&#x27;t load the calls · offline");
    expect(failed).toContain("Retry");
    expect(failed).not.toContain("No calls logged yet.");
    const empty = renderToStaticMarkup(
      <CallHistory calls={[]} isLoading={false} error={null} onRetry={retry} masked={false} />,
    );
    expect(empty).toContain("No calls logged yet.");
    const loading = renderToStaticMarkup(
      <CallHistory calls={undefined} isLoading error={null} onRetry={retry} masked={false} />,
    );
    expect(loading).not.toContain("No calls logged yet.");
  });

  it("renders DOS beats, name-check cue, and technique label in the call script", () => {
    const dosBrief: CallBrief = {
      ...brief,
      technique: "dos",
      opener: "Hey Dana, it's Jo over at Tracepoint. Do you mind if I grab half a minute?",
      interrupt: "Remind me, are recalls still in your swim lane?",
      contract: "Feel free to cut me off if this isn't in your wheelhouse.",
      background: "Quick background on us, we automate recall checks.",
      close: "Would you be completely opposed to a brief intro chat?",
      postBookQuestion: "Last thing so we make that chat useful, what breaks most?",
    };
    client.setQueryData(briefKey({ prospectId: 2, playName: null }), dosBrief);
    const html = page(data(), 2);
    expect(html).toContain('aria-label="Call script technique"');
    expect(html).toContain('aria-pressed="true" title="Door opener (DOS)"');
    expect(html).toContain("Call out");
    expect(html).toContain("Door opener (DOS)");
    expect(html).toContain("Confirm name first");
    expect(html).toContain("swim lane");
    expect(html).toContain("cut me off");
    expect(html).toContain("Quick background");
    expect(html).toContain("Would you be completely opposed");
  });
});
