// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { expect, it, vi } from "vitest";
import type {
  CallBrief,
  CallListResponse,
  CallListRow,
  CallRecordView,
} from "@oneshot-gtm/shared-types";
import { api, ApiError } from "../src/api/client.ts";
import { briefKey } from "../src/components/calls/DialPanel.tsx";
import { CallsView } from "../src/routes/calls.tsx";

// The dial panel in a real DOM: a call dialled by hand (a tel: link) with the
// brief rewritten while it is on, and a panel opened on a call logged before.

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
// The person pane reads its own data; only the Call control it is handed matters here.
vi.mock("../src/components/person/PersonPane.tsx", () => ({
  PersonPane: ({ aside }: { aside?: ReactNode }) => <div>{aside}</div>,
  PersonTouches: () => null,
}));

const row: CallListRow = {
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
  enrolledAt: "2026-11-10T10:00:00Z",
  section: "due",
  reason: "call step due",
  lastTouchAt: null,
  lastCall: null,
};
// Open all day, every day; `onPage` holds the clock at a time inside it.
const NOW = new Date("2026-11-18T16:05:00Z");
const data: CallListResponse = {
  enabled: true,
  dialMode: "tel",
  window: { start: "00:00", end: "23:59", weekdays: false },
  due: [row],
  list: [],
};
const brief = (opener: string, ref: string, key: string): CallBrief => ({
  opener,
  offer: "We get every renewal signed before it lapses.",
  questions: [],
  objections: [],
  voicemail: "v",
  gatekeeper: null,
  contextKey: ref,
  offerSnapshot: { ref, key, offer: "Audit your renewals", steps: "a list", evidence: [] },
});
const READ = brief("Hi Dana, the brief they read.", "a".repeat(16), "b".repeat(16));
const REWRITTEN = brief("Hi Dana, a brief written later.", "c".repeat(16), "d".repeat(16));

const type = (input: HTMLInputElement, text: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

/** The Calls page as the router drives it: opening a row selects it. */
function Page({ open, call }: { open?: number; call?: number }) {
  const [selected, setSelected] = useState(open);
  return (
    <CallsView
      data={data}
      selected={selected}
      {...(call ? { selectedCall: call } : {})}
      onOpen={(r) => setSelected(r?.prospectId)}
    />
  );
}

/** Mount the page with the API mocked; `run` drives it, then everything is torn down. */
async function onPage(
  props: {
    open?: number;
    call?: number;
    calls?: CallRecordView[];
    /** A brief already cached when the page mounts. */
    cached?: CallBrief;
    /** The brief request; answers with the brief they read when not given. */
    fetchBrief?: () => Promise<{ brief: CallBrief }>;
  },
  run: (page: {
    host: HTMLElement;
    client: QueryClient;
    logCall: ReturnType<typeof vi.spyOn<typeof api, "logCall">>;
    button: (label: string) => HTMLButtonElement;
    field: (label: string) => HTMLInputElement | null;
  }) => Promise<void>,
) {
  const calls = props.calls ?? [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(api, "callBrief").mockImplementation(
    props.fetchBrief ?? (async () => ({ brief: READ })),
  );
  vi.spyOn(api, "prospectCalls").mockResolvedValue({ calls });
  vi.spyOn(api, "call").mockImplementation(async (id) => calls.find((c) => c.id === id)!);
  vi.spyOn(api, "me").mockResolvedValue({ email: "jo@example.com", name: "Jo", role: "member" });
  vi.spyOn(api, "callsMe").mockResolvedValue({
    bridgeReady: false,
    phone: { phone: null, status: "none", validationCode: null, verifiedAt: null, error: null },
    record: false,
  });
  vi.spyOn(api, "callsLive").mockResolvedValue({ enabled: false, record: false, calls: [] });
  const logCall = vi
    .spyOn(api, "logCall")
    .mockImplementation(async (_id, req) => ({ call: { id: 9, ...req } }) as never);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  if (props.cached) client.setQueryData(briefKey(row), props.cached);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <Page
            {...(props.open ? { open: props.open } : {})}
            {...(props.call ? { call: props.call } : {})}
          />
        </QueryClientProvider>,
      ),
    );
    await run({
      host,
      client,
      logCall,
      button: (label) =>
        [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(label))!,
      field: (label) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`),
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    client.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
}

/** Press a tel: link without the browser following it. */
const dial = async (link: HTMLAnchorElement) => {
  link.addEventListener("click", (e) => e.preventDefault());
  await act(async () => link.click());
};
const telLinks = (host: HTMLElement) => [
  ...host.querySelectorAll<HTMLAnchorElement>('a[href^="tel:"]'),
];

it("a hand-dialled call takes its confirmed notes while it is on, and logs the offer read at the dial", async () => {
  await onPage({ open: 1 }, async ({ host, client, logCall, button, field }) => {
    await vi.waitFor(() => expect(host.textContent).toContain("the brief they read"));
    // The panel's Call is the last tel: link; the list's own come first.
    await dial(telLinks(host).at(-1)!);
    expect(host.querySelector('[aria-label="call time"]')).not.toBeNull();
    await act(async () => button("Interested").click());
    // Still on the call, and nothing logged yet: the three fields are open.
    for (const label of ["Objection", "Current process", "Next step"])
      expect(field(label), label).not.toBeNull();
    await act(async () => type(field("Objection")!, "Too pricey this year"));
    // The brief is rewritten while they talk (an offer edit, a refetch).
    await act(async () => client.setQueryData(briefKey(row), REWRITTEN));
    await vi.waitFor(() => expect(host.textContent).toContain("a brief written later"));
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(1));
    expect(logCall.mock.calls[0]![0]).toBe(1);
    expect(logCall.mock.calls[0]![1]).toMatchObject({
      outcome: "interested",
      playName: "post-funding",
      phone: "+15125551234",
      offerRef: READ.offerSnapshot!.ref,
      offerKey: READ.offerSnapshot!.key,
      objection: "Too pricey this year",
    });
    // The two fields never typed in are not named, so nothing stored is cleared.
    expect(logCall.mock.calls[0]![1]).not.toHaveProperty("currentProcess");
    expect(logCall.mock.calls[0]![1]).not.toHaveProperty("nextStep");
  });
});

it("a call dialled from the list with no brief on screen logs the offer of the first one to appear", async () => {
  await onPage({}, async ({ host, client, logCall, button }) => {
    // No panel is open, so no brief is on screen when the list's Call is pressed.
    expect(host.textContent).not.toContain("the brief they read");
    await dial(telLinks(host)[0]!);
    await vi.waitFor(() => expect(host.textContent).toContain("the brief they read"));
    expect(host.querySelector('[aria-label="call time"]')).not.toBeNull();
    // Rewritten while they talk: the first one read stays the call's.
    await act(async () => client.setQueryData(briefKey(row), REWRITTEN));
    await vi.waitFor(() => expect(host.textContent).toContain("a brief written later"));
    await act(async () => button("Left voicemail").click());
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(1));
    expect(logCall.mock.calls[0]![1]).toMatchObject({
      outcome: "voicemail",
      phone: "+15125551234",
      offerRef: READ.offerSnapshot!.ref,
      offerKey: READ.offerSnapshot!.key,
    });
  });
});

it("a call dialled from the list takes the brief on screen then, though it is still refetching", async () => {
  let arrive!: (answer: { brief: CallBrief }) => void;
  const refetch = new Promise<{ brief: CallBrief }>((resolve) => (arrive = resolve));
  await onPage(
    { open: 1, cached: READ, fetchBrief: () => refetch },
    async ({ host, logCall, button }) => {
      // The cached brief is what the caller reads as they dial; its refetch is still out.
      expect(host.textContent).toContain("the brief they read");
      await dial(telLinks(host)[0]!);
      await act(async () => arrive({ brief: REWRITTEN }));
      await vi.waitFor(() => expect(host.textContent).toContain("a brief written later"));
      await act(async () => button("Left voicemail").click());
      await act(async () => button("Save").click());
      await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(1));
      expect(logCall.mock.calls[0]![1]).toMatchObject({
        offerRef: READ.offerSnapshot!.ref,
        offerKey: READ.offerSnapshot!.key,
      });
    },
  );
});

it("a call dialled from a brief written with no offer says so, though one is added before Save", async () => {
  const none: CallBrief = { ...READ, opener: "Hi Dana, no offer yet.", offerSnapshot: null };
  await onPage(
    { open: 1, fetchBrief: async () => ({ brief: none }) },
    async ({ host, client, logCall, button }) => {
      await vi.waitFor(() => expect(host.textContent).toContain("no offer yet"));
      await dial(telLinks(host).at(-1)!);
      await act(async () => client.setQueryData(briefKey(row), REWRITTEN));
      await vi.waitFor(() => expect(host.textContent).toContain("a brief written later"));
      await act(async () => button("Left voicemail").click());
      await act(async () => button("Save").click());
      await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(1));
      const sent = logCall.mock.calls[0]![1];
      expect(sent).toMatchObject({ outcome: "voicemail", noOffer: true });
      expect(sent).not.toHaveProperty("offerRef");
      expect(sent).not.toHaveProperty("offerKey");
    },
  );
});

it("a call dialled from an older brief with no record of its offer says so", async () => {
  const { offerSnapshot: _none, ...older } = READ;
  await onPage(
    { open: 1, fetchBrief: async () => ({ brief: older }) },
    async ({ host, client, logCall, button }) => {
      await vi.waitFor(() => expect(host.textContent).toContain("the brief they read"));
      await dial(telLinks(host).at(-1)!);
      await act(async () => client.setQueryData(briefKey(row), REWRITTEN));
      await vi.waitFor(() => expect(host.textContent).toContain("a brief written later"));
      await act(async () => button("Left voicemail").click());
      await act(async () => button("Save").click());
      await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(1));
      const sent = logCall.mock.calls[0]![1];
      expect(sent).toMatchObject({ outcome: "voicemail", offerUnrecorded: true });
      expect(sent).not.toHaveProperty("offerRef");
    },
  );
});

/** A bridged call logged before: not now, with two of the three notes saved. */
const LOGGED: CallRecordView = {
  id: 7,
  prospectId: 1,
  playName: "post-funding",
  member: "jo@example.com",
  startedAt: "2026-11-18T16:00:00Z",
  durationSec: 120,
  outcome: "not_now",
  note: null,
  provider: "oneshot",
  status: "ended",
  transcriptStatus: "none",
  transcript: null,
  suggestion: null,
  objection: "Budget is frozen",
  currentProcess: "A shared spreadsheet",
};

it("a panel opened on a logged call shows its outcome and saved notes, and a save sends only what was changed", async () => {
  await onPage({ open: 1, call: 7, calls: [LOGGED] }, async ({ host, logCall, button, field }) => {
    // No outcome picked here: the call's own is, so its notes are on screen.
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    expect(button("Not now").getAttribute("aria-pressed")).toBe("true");
    // The panel does not know the hold date: it shows none, and says the one set is kept.
    expect(host.querySelector<HTMLInputElement>('input[type="date"]')!.value).toBe("");
    expect(host.textContent).toContain("The hold date already set is kept");
    expect(field("Current process")!.value).toBe("A shared spreadsheet");
    expect(field("Next step")!.value).toBe("");
    await act(async () => type(field("Current process")!, ""));
    // Pressing the outcome the call already has is no new choice: the date box stays empty.
    await act(async () => button("Not now").click());
    expect(host.querySelector<HTMLInputElement>('input[type="date"]')!.value).toBe("");
    await vi.waitFor(() => expect(button("Save").disabled).toBe(false));
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(1));
    const sent = logCall.mock.calls[0]![1];
    // Only the emptied note goes, with what was read of it. The untouched
    // objection, the empty next step and the hold date stay as the call has them.
    expect(sent).toMatchObject({
      outcome: "not_now",
      callId: 7,
      currentProcess: null,
      read: { outcome: "not_now", currentProcess: "A shared spreadsheet" },
    });
    for (const kept of ["objection", "nextStep", "holdUntil"])
      expect(sent).not.toHaveProperty(kept);
  });
});

it("a logged call reopened keeps a note left empty, whatever the transcript suggests", async () => {
  const suggestion: CallRecordView["suggestion"] = {
    outcome: "interested",
    note: "Wants the pilot terms.",
    commitments: [],
    findings: [{ label: "Next step", text: "Send two examples", line: 0 }],
  };
  const logged = { ...LOGGED, transcriptStatus: "ready" as const, suggestion };
  await onPage({ open: 1, call: 7, calls: [logged] }, async ({ host, button, field }) => {
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    // The next step was saved empty: it stays so, and the outcome is the call's.
    expect(field("Next step")!.value).toBe("");
    expect(button("Not now").getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!.value).toBe("");
    // The suggestion is still there to read.
    expect(host.textContent).toContain("Suggested note · Wants the pilot terms.");
  });
});

it("a refused save that would have cleared the notes puts the stored outcome back", async () => {
  const calls = [LOGGED];
  await onPage({ open: 1, call: 7, calls }, async ({ logCall, button, field }) => {
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    // Nobody was reached after all: the notes are off screen and would be cleared.
    await act(async () => button("Left voicemail").click());
    expect(field("Objection")).toBeNull();
    calls[0] = { ...LOGGED, objection: "No budget owner" };
    const message = "this call was changed elsewhere; reload it and save again";
    logCall.mockRejectedValueOnce(new ApiError(message, { error: message, code: "call_changed" }));
    await act(async () => button("Save").click());
    // The call's own outcome is back, with the note written elsewhere in view.
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("No budget owner"));
    expect(button("Not now").getAttribute("aria-pressed")).toBe("true");
    expect(button("Left voicemail").getAttribute("aria-pressed")).toBe("false");
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(2));
    expect(logCall.mock.calls[1]![1]).toMatchObject({ outcome: "not_now" });
  });
});

it.each([
  ["call_changed", "this call was changed elsewhere; reload it and save again"],
  ["call_read_required", "this call has saved notes this page has not loaded; reload the page"],
])("a save refused as %s shows what is stored now", async (code, message) => {
  const calls = [LOGGED];
  await onPage({ open: 1, call: 7, calls }, async ({ host, logCall, button, field }) => {
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    await act(async () => type(field("Objection")!, "Budget, I think"));
    // Another tab saved a different objection after this panel read the call.
    calls[0] = { ...LOGGED, objection: "No budget owner" };
    logCall.mockRejectedValueOnce(new ApiError(message, { error: message, code }));
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("No budget owner"));
    expect(logCall.mock.calls[0]![1]).toMatchObject({
      objection: "Budget, I think",
      read: { objection: "Budget is frozen" },
    });
    // The panel is still open on the call, and the next save writes over nothing.
    expect(host.textContent).toContain("saved");
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(2));
    expect(logCall.mock.calls[1]![1]).not.toHaveProperty("objection");
    expect(logCall.mock.calls[1]![1]).toMatchObject({ read: { outcome: "not_now" } });
  });
});

it("a save answered with a call already logged otherwise shows it, and the next save corrects it", async () => {
  // The first save landed with its answer lost; the call was corrected to not now since.
  const stored = { ...LOGGED, id: 9, provider: "tel" as const };
  await onPage({ open: 1, calls: [stored] }, async ({ host, logCall, button, field }) => {
    const said = vi.spyOn(toast, "message");
    const success = vi.spyOn(toast, "success");
    await vi.waitFor(() => expect(host.textContent).toContain("the brief they read"));
    await dial(telLinks(host).at(-1)!);
    await act(async () => button("Interested").click());
    logCall.mockResolvedValueOnce({ call: stored });
    await act(async () => button("Save").click());
    // Still open, on the stored outcome and notes, and told so.
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    expect(button("Not now").getAttribute("aria-pressed")).toBe("true");
    expect(said.mock.calls[0]![0]).toBe("this call was already logged · Not now");
    expect(success).not.toHaveBeenCalled();
    expect(logCall.mock.calls[0]![1]).not.toHaveProperty("callId");
    await act(async () => button("Interested").click());
    await vi.waitFor(() => expect(button("Save").disabled).toBe(false));
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(2));
    expect(logCall.mock.calls[1]![1]).toMatchObject({
      outcome: "interested",
      callId: 9,
      read: { outcome: "not_now" },
    });
  });
});

it("a save answered with a call that left a submitted note unapplied shows it as stored", async () => {
  // Same outcome as sent, but the objection is the one a correction saved since.
  const stored = { ...LOGGED, id: 9, provider: "tel" as const, outcome: "interested" as const };
  await onPage({ open: 1, calls: [stored] }, async ({ host, logCall, button, field }) => {
    const said = vi.spyOn(toast, "message");
    const success = vi.spyOn(toast, "success");
    await vi.waitFor(() => expect(host.textContent).toContain("the brief they read"));
    await dial(telLinks(host).at(-1)!);
    await act(async () => button("Interested").click());
    await act(async () => type(field("Objection")!, "Too pricey this year"));
    logCall.mockResolvedValueOnce({ call: stored });
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    expect(logCall.mock.calls[0]![1]).toMatchObject({ objection: "Too pricey this year" });
    expect(said.mock.calls[0]![0]).toBe("this call was already logged · Interested");
    expect(success).not.toHaveBeenCalled();
    await act(async () => type(field("Objection")!, "Too pricey this year"));
    await vi.waitFor(() => expect(button("Save").disabled).toBe(false));
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(2));
    expect(logCall.mock.calls[1]![1]).toMatchObject({
      callId: 9,
      objection: "Too pricey this year",
      read: { objection: "Budget is frozen" },
    });
  });
});

it("a save answered with a call that holds another note stays open on that call", async () => {
  const stored = {
    ...LOGGED,
    id: 9,
    provider: "tel" as const,
    outcome: "interested" as const,
    note: "Corrected since",
  };
  await onPage({ open: 1, calls: [stored] }, async ({ host, logCall, button, field }) => {
    const said = vi.spyOn(toast, "message");
    const success = vi.spyOn(toast, "success");
    await vi.waitFor(() => expect(host.textContent).toContain("the brief they read"));
    await act(async () => button("Interested").click());
    const note = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!;
    const write = (text: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          note(),
          text,
        );
        note().dispatchEvent(new Event("input", { bubbles: true }));
      });
    await write("Wants the pilot terms");
    logCall.mockResolvedValueOnce({ call: stored });
    await act(async () => button("Save").click());
    // The outcome matches, the note does not: the stored call is shown, not a success.
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    expect(logCall.mock.calls[0]![1]).toMatchObject({ note: "Wants the pilot terms" });
    expect(said.mock.calls[0]![0]).toBe("this call was already logged · Interested");
    expect(success).not.toHaveBeenCalled();
    // The stored note is the one on screen now; written over, it goes with what was read.
    expect(note().value).toBe("Corrected since");
    await write("Wants the pilot terms");
    await vi.waitFor(() => expect(button("Save").disabled).toBe(false));
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(2));
    expect(logCall.mock.calls[1]![1]).toMatchObject({
      callId: 9,
      note: "Wants the pilot terms",
      read: { note: "Corrected since" },
    });
  });
});

it("a panel opened on a logged call shows its note, and a correction of a field sends none", async () => {
  const noted = { ...LOGGED, note: "Budget review in March" };
  await onPage({ open: 1, call: 7, calls: [noted] }, async ({ host, logCall, button, field }) => {
    const note = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!;
    await vi.waitFor(() => expect(note().value).toBe("Budget review in March"));
    await act(async () => type(field("Next step")!, "Call in March"));
    await vi.waitFor(() => expect(button("Save").disabled).toBe(false));
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(1));
    const sent = logCall.mock.calls[0]![1];
    expect(sent).toMatchObject({ callId: 7, nextStep: "Call in March" });
    expect(sent).not.toHaveProperty("note");
    expect(sent.read).not.toHaveProperty("note");
  });
});

it("a not-now save answered with a call held to another date stays open and says so", async () => {
  // The first save landed with its answer lost; its hold was moved later since.
  const stored = {
    ...LOGGED,
    id: 9,
    provider: "tel" as const,
    holdUntil: "2026-12-20T00:00:00.000Z",
  };
  await onPage({ open: 1, calls: [stored] }, async ({ host, logCall, button, field }) => {
    const said = vi.spyOn(toast, "message");
    const success = vi.spyOn(toast, "success");
    await vi.waitFor(() => expect(host.textContent).toContain("the brief they read"));
    await act(async () => button("Not now").click());
    logCall.mockResolvedValueOnce({ call: stored });
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    expect(logCall.mock.calls[0]![1]).toMatchObject({
      outcome: "not_now",
      holdUntil: "2026-11-25",
    });
    expect(success).not.toHaveBeenCalled();
    expect(said.mock.calls[0]![1]).toMatchObject({
      description: expect.stringContaining("Its hold runs to 2026-12-20, not 2026-11-25."),
    });
    // The date sent is no longer this panel's: the stored hold is kept unless they pick again.
    expect(host.textContent).toContain("The hold date already set is kept");
  });
});

it("a new date answered as set nowhere keeps the panel open and says why", async () => {
  const held = { ...LOGGED, holdUntil: "2026-12-01T00:00:00.000Z" };
  await onPage({ open: 1, call: 7, calls: [held] }, async ({ host, logCall, button, field }) => {
    const said = vi.spyOn(toast, "message");
    const success = vi.spyOn(toast, "success");
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    const date = host.querySelector<HTMLInputElement>('input[type="date"]')!;
    await act(async () => type(date, "2027-01-10"));
    // The call's own sequence ended meanwhile; the person is in another one.
    logCall.mockResolvedValueOnce({ call: { ...LOGGED, holdNotSet: { elsewhere: true } } });
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(said).toHaveBeenCalledTimes(1));
    expect(logCall.mock.calls[0]![1]).toMatchObject({
      holdUntil: "2027-01-10",
      read: { holdUntil: "2026-12-01T00:00:00.000Z" },
    });
    expect(said.mock.calls[0]![0]).toBe(
      "the hold date was not set · this call's sequence has ended",
    );
    expect(said.mock.calls[0]![1]).toMatchObject({
      description: expect.stringContaining("another active sequence"),
    });
    expect(success).not.toHaveBeenCalled();
    // Still open on the call.
    expect(field("Objection")?.value).toBe("Budget is frozen");
  });
});

it("a logged recorded call lists its stored promises, and sends them only when one is removed here", async () => {
  const recorded: CallRecordView = {
    ...LOGGED,
    transcriptStatus: "ready",
    suggestion: {
      outcome: "not_now",
      note: "",
      commitments: ["Send the terms", "Call back Friday", "Intro to finance"],
    },
    // Saved with the third one removed.
    commitments: ["Send the terms", "Call back Friday"],
  };
  // A correction of one field: the promises, and the call's length, are not sent back.
  await onPage(
    { open: 1, call: 7, calls: [recorded] },
    async ({ host, logCall, button, field }) => {
      await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
      expect(host.textContent).toContain("Call back Friday");
      expect(host.textContent).not.toContain("Intro to finance");
      await act(async () => type(field("Next step")!, "Call in March"));
      await vi.waitFor(() => expect(button("Save").disabled).toBe(false));
      await act(async () => button("Save").click());
      await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(1));
      const sent = logCall.mock.calls[0]![1];
      expect(sent).toMatchObject({ callId: 7, nextStep: "Call in March" });
      for (const kept of ["commitments", "durationSec", "holdUntil", "note"])
        expect(sent).not.toHaveProperty(kept);
    },
  );
  // One removed here: the list goes, with the stored one it was edited from.
  await onPage(
    { open: 1, call: 7, calls: [recorded] },
    async ({ host, logCall, button, field }) => {
      await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
      const remove = host.querySelector<HTMLButtonElement>(
        '[aria-label="Remove: Call back Friday"]',
      )!;
      await act(async () => remove.click());
      expect(host.textContent).not.toContain("Call back Friday");
      await act(async () => button("Save").click());
      await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(1));
      expect(logCall.mock.calls[0]![1]).toMatchObject({
        commitments: ["Send the terms"],
        read: { commitments: ["Send the terms", "Call back Friday"] },
      });
    },
  );
});

it("a refused or already-logged save drops the promises removed here for the stored ones", async () => {
  const promised = (commitments: string[]): CallRecordView => ({
    ...LOGGED,
    transcriptStatus: "ready",
    suggestion: { outcome: "not_now", note: "", commitments },
    commitments,
  });
  const remove = (host: HTMLElement, text: string) =>
    act(async () =>
      host.querySelector<HTMLButtonElement>(`[aria-label="Remove: ${text}"]`)!.click(),
    );
  const message = "this call was changed elsewhere; reload it and save again";
  // Refused as changed elsewhere: the list stored now shows whole, and another correction saves.
  const calls = [promised(["Send the terms", "Call back Friday"])];
  await onPage({ open: 1, call: 7, calls }, async ({ host, logCall, button, field }) => {
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    await remove(host, "Call back Friday");
    calls[0] = promised(["Send the terms", "Intro to finance"]);
    logCall.mockRejectedValueOnce(new ApiError(message, { error: message, code: "call_changed" }));
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(host.textContent).toContain("Intro to finance"));
    await act(async () => type(field("Next step")!, "Call in March"));
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(2));
    expect(logCall.mock.calls[1]![1]).toMatchObject({ nextStep: "Call in March" });
    expect(logCall.mock.calls[1]![1]).not.toHaveProperty("commitments");
  });
  // Answered with a call stored otherwise: the same.
  const stored = promised(["Send the terms", "Intro to finance"]);
  const before = [promised(["Send the terms", "Call back Friday"])];
  await onPage({ open: 1, call: 7, calls: before }, async ({ host, logCall, button, field }) => {
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    await remove(host, "Call back Friday");
    before[0] = stored;
    logCall.mockResolvedValueOnce({ call: { ...stored, outcome: "interested" } });
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(host.textContent).toContain("Intro to finance"));
  });
});

it("a recording discarded elsewhere takes its suggested text out of an open panel", async () => {
  const ended: CallRecordView = {
    ...LOGGED,
    outcome: null,
    objection: "",
    currentProcess: "",
    transcriptStatus: "ready",
    suggestion: {
      outcome: "interested",
      note: "Wants the pilot terms.",
      commitments: [],
      findings: [{ label: "Next step", text: "Send two examples", line: 0 }],
    },
  };
  const calls = [ended];
  await onPage({ open: 1, call: 7, calls }, async ({ host, client, field }) => {
    const note = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!;
    await vi.waitFor(() => expect(field("Next step")?.value).toBe("Send two examples"));
    expect(note().value).toBe("Wants the pilot terms.");
    // Another panel deletes the recording; this one reads the call again.
    calls[0] = { ...ended, discard: "pending", suggestion: null, transcriptStatus: "none" };
    await act(async () => client.invalidateQueries({ queryKey: ["call", 7] }));
    await vi.waitFor(() => expect(field("Next step")?.value).toBe(""));
    expect(note().value).toBe("");
  });
});

it("the owner's call, with no member recorded, shows its confirmed notes read-only to a member", async () => {
  const owners = { ...LOGGED, member: null };
  await onPage({ open: 1, call: 7, calls: [owners] }, async ({ host, button, field }) => {
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    expect(field("Objection")!.disabled).toBe(true);
    expect(host.textContent).toContain("Only the member who placed this call, or an owner");
    await act(async () => button("No answer").click());
    expect(button("Save").disabled).toBe(true);
  });
});

it("a teammate's call shows its confirmed notes read-only, and a save sends none of them", async () => {
  const theirs = { ...LOGGED, member: "sam@example.com" };
  await onPage({ open: 1, call: 7, calls: [theirs] }, async ({ host, logCall, button, field }) => {
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    for (const label of ["Objection", "Current process", "Next step"])
      expect(field(label)!.disabled, label).toBe(true);
    expect(host.textContent).toContain("Only the member who placed this call, or an owner");
    // An outcome where nobody spoke would clear them: not theirs to save.
    await act(async () => button("No answer").click());
    expect(button("Save").disabled).toBe(true);
    expect(host.textContent).toContain("only the caller or an owner can pick an outcome");
    await act(async () => button("Interested").click());
    await vi.waitFor(() => expect(button("Save").disabled).toBe(false));
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(1));
    const sent = logCall.mock.calls[0]![1];
    expect(sent).toMatchObject({ outcome: "interested", callId: 7 });
    for (const note of ["objection", "currentProcess", "nextStep", "suggestedNotes"])
      expect(sent).not.toHaveProperty(note);
  });
});
