// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type {
  CallBrief,
  CallListResponse,
  CallListRow,
  CallRecordView,
} from "@oneshot-gtm/shared-types";
import { api } from "../src/api/client.ts";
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
// Open all day, every day: the test does not depend on the clock.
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
  props: { open?: number; call?: number; calls?: CallRecordView[] },
  run: (page: {
    host: HTMLElement;
    client: QueryClient;
    logCall: ReturnType<typeof vi.spyOn<typeof api, "logCall">>;
    button: (label: string) => HTMLButtonElement;
    field: (label: string) => HTMLInputElement | null;
  }) => Promise<void>,
) {
  const calls = props.calls ?? [];
  vi.spyOn(api, "callBrief").mockResolvedValue({ brief: READ });
  vi.spyOn(api, "prospectCalls").mockResolvedValue({ calls });
  vi.spyOn(api, "call").mockImplementation(async (id) => calls.find((c) => c.id === id)!);
  vi.spyOn(api, "me").mockResolvedValue({ email: "jo@example.com", name: "Jo", role: "member" });
  vi.spyOn(api, "callsMe").mockResolvedValue({
    bridgeReady: false,
    phone: { phone: null, status: "none", validationCode: null, verifiedAt: null, error: null },
    record: false,
  });
  vi.spyOn(api, "callsLive").mockResolvedValue({ enabled: false, record: false, calls: [] });
  const logCall = vi.spyOn(api, "logCall").mockResolvedValue({ call: { id: 9 } } as never);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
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

it("a call dialled from the list logs the offer of the first brief read after the dial", async () => {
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

it("a panel opened on a logged call shows its saved notes, and a save changes only what was edited", async () => {
  const logged: CallRecordView = {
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
  await onPage({ open: 1, call: 7, calls: [logged] }, async ({ logCall, button, field }) => {
    await act(async () => button("Interested").click());
    // What the call has is on screen, so the member sees what a save keeps.
    await vi.waitFor(() => expect(field("Objection")?.value).toBe("Budget is frozen"));
    expect(field("Current process")!.value).toBe("A shared spreadsheet");
    expect(field("Next step")!.value).toBe("");
    await act(async () => type(field("Current process")!, ""));
    await vi.waitFor(() => expect(button("Save").disabled).toBe(false));
    await act(async () => button("Save").click());
    await vi.waitFor(() => expect(logCall).toHaveBeenCalledTimes(1));
    const sent = logCall.mock.calls[0]![1];
    // Kept as shown, cleared because the member emptied it, and never touched.
    expect(sent).toMatchObject({
      outcome: "interested",
      callId: 7,
      objection: "Budget is frozen",
      currentProcess: null,
    });
    expect(sent).not.toHaveProperty("nextStep");
  });
});
