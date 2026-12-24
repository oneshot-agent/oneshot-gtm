// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { CallBrief, CallListResponse, CallListRow } from "@oneshot-gtm/shared-types";
import { api } from "../src/api/client.ts";
import { briefKey } from "../src/components/calls/DialPanel.tsx";
import { CallsView } from "../src/routes/calls.tsx";

// A call dialled by hand (a tel: link) in a real DOM: Call, an outcome, the
// confirmed notes and Save, with the brief rewritten while the call is on.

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

it("a hand-dialled call takes its confirmed notes while it is on, and logs the offer read at the dial", async () => {
  vi.spyOn(api, "callBrief").mockResolvedValue({ brief: READ });
  vi.spyOn(api, "prospectCalls").mockResolvedValue({ calls: [] });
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
  const button = (label: string) =>
    [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(label))!;
  const field = (label: string) =>
    host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CallsView data={data} selected={1} onOpen={() => {}} />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(host.textContent).toContain("the brief they read"));
    // The panel's Call is the last tel: link; the list's own come first.
    const call = [...host.querySelectorAll<HTMLAnchorElement>('a[href^="tel:"]')].at(-1)!;
    call.addEventListener("click", (e) => e.preventDefault());
    await act(async () => call.click());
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
      currentProcess: null,
      nextStep: null,
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    client.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
