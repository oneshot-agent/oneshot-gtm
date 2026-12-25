import type { ComponentProps, ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type {
  CadenceView,
  CallListResponse,
  CallListRow,
  CallOfferView,
} from "@oneshot-gtm/shared-types";
import { api } from "../src/api/client.ts";
import { CallOffer, callOfferKey, offerSwitchKey } from "../src/components/calls/CallOffer.tsx";
import { briefKey, briefRegenerateKey } from "../src/components/calls/DialPanel.tsx";
import { ProspectOffer } from "../src/components/queue/ProspectOffer.tsx";
import { SequenceOffer } from "../src/components/queue/SequenceOffer.tsx";
import { callSectionRequest, callSectionValues, callsSettings } from "../src/lib/callSettings.ts";
import { CHANNEL_LABELS, reachableChannels } from "../src/lib/channels.ts";
import {
  findRow,
  firstTouchRowOf,
  logCallRequest,
  nextRow,
  sectionRows,
} from "../src/lib/dialler.ts";
import { CallsView } from "../src/routes/calls.tsx";
import { DraftSection } from "../src/routes/queue.tsx";

// A call as the first touch, in the dashboard: the queue's channel picker and
// its waiting row, the Calls page's first-call section, the offer picker in
// the dial panel and the Setup switch.

// Capture a rendered button's handler by its title; the component stays real.
const buttons = vi.hoisted(() => new Map<string, () => void>());
vi.mock("../src/components/primitives/Button.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/primitives/Button.tsx")>();
  return {
    ...actual,
    Button: (props: ComponentProps<typeof actual.Button>) => {
      if (props.title && props.onClick) buttons.set(props.title, () => props.onClick!(null!));
      return <actual.Button {...props} />;
    },
  };
});
// Links need a router; render them as plain anchors.
vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    Link: (props: { to: string; search?: Record<string, unknown>; children: ReactNode }) => (
      <a
        href={`${props.to}${props.search ? `?${new URLSearchParams(props.search as Record<string, string>)}` : ""}`}
      >
        {props.children}
      </a>
    ),
  };
});

const PHONE = "+15125551234";
const row = (over: Partial<CallListRow> = {}): CallListRow => ({
  prospectId: 7,
  name: "Dana Reyes",
  title: "COO",
  company: "Acme",
  roleGroup: "operations",
  phone: PHONE,
  queueId: 31,
  local: { zones: [], localTime: null, inWindow: true, opensAt: null },
  playName: "post-funding",
  currentStep: null,
  enrolledAt: null,
  section: "first",
  reason: "first call · post-funding",
  lastTouchAt: null,
  lastCall: null,
  ...over,
});
const listed = row({ prospectId: 2, name: "Sam Ortiz", section: "list", playName: null });
const data = (over: Partial<CallListResponse> = {}): CallListResponse => ({
  enabled: true,
  dialMode: "tel",
  window: { start: "09:00", end: "17:00", weekdays: true },
  due: [],
  first: [row(), row({ prospectId: 8, name: "Lee Park", queueId: 32 })],
  list: [listed],
  ...over,
});
const offer: CallOfferView = {
  at: "queue",
  queueId: 31,
  playName: "post-funding",
  offer: { key: "0123456789abcdef", offer: "Audit your renewals", steps: "a list in a week" },
  candidates: [
    { offer: "Audit your renewals", active: true },
    { offer: "Cut one vendor this quarter", active: false },
  ],
  fixed: false,
};
const USE = "Call with this offer instead; the brief is written again for it";

/** The rendered button carrying `label`, as markup. */
const button = (html: string, label: string) =>
  (html.match(/<button\b[^]*?<\/button>/g) ?? []).find((b) => b.includes(label)) ?? "";
const pickDisabled = (html: string) => /<button[^>]*disabled=""[^>]*>Use this/.test(html);

let client: QueryClient;
/** Cached data read as fresh: the panel's reads are otherwise made again on every open. */
const SETTLED = { updatedAt: Date.now() + 3_600_000 };
function render(node: ReactElement): string {
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}
const letter = (props: Partial<ComponentProps<typeof DraftSection>> = {}) =>
  render(
    <DraftSection
      id={31}
      channel="call"
      sender="manual"
      payload={{ email: "dana@acme.test", phone: PHONE }}
      status="approved"
      draft={null}
      draftedAt={null}
      generating={false}
      isSending={false}
      prospectId={7}
      {...props}
    />,
  );

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  buttons.clear();
  vi.spyOn(toast, "success").mockImplementation(() => "toast");
  vi.spyOn(toast, "error").mockImplementation(() => "toast");
});
afterEach(() => {
  client.clear();
  vi.restoreAllMocks();
});

describe("the call channel in the queue", () => {
  it("is offered only with calls on and a phone on the row", () => {
    const payload = { email: "dana@acme.test", phone: PHONE };
    expect(CHANNEL_LABELS.call).toBe("Call");
    expect(reachableChannels(payload)).toEqual(["email"]);
    expect(reachableChannels(payload, { calls: true })).toEqual(["email", "call"]);
    expect(reachableChannels({ email: "dana@acme.test" }, { calls: true })).toEqual(["email"]);
    // A founder's address is an email address: such a row can go back from call to email.
    expect(
      reachableChannels({ founderEmail: "dana@acme.test", phone: PHONE }, { calls: true }),
    ).toEqual(["email", "call"]);
  });

  it("an approved call row waits for its call, with a link to the Calls page and no draft or send", () => {
    const html = letter();
    expect(html).toContain("Waiting for its first call. Nothing is drafted or sent for this row.");
    expect(html).toContain('<a href="/calls?prospect=7">Open on Calls</a>');
    // The row's play names which first call to open, for a person listed twice.
    expect(letter({ playName: "post-funding" })).toContain(
      '<a href="/calls?prospect=7&amp;play=post-funding">Open on Calls</a>',
    );
    expect(html).not.toContain("Generate draft");
    expect(html).not.toContain("Send now");
    expect(html).not.toContain("Mark sent");
    // It can still be moved back to email.
    expect(html).toContain('<option value="email">Email</option>');
    expect(html).toContain('<option value="call" selected="">Call</option>');
  });

  it("a pending call row says to approve it; a sent one that the call was the first touch", () => {
    const pending = letter({ status: "pending", prospectId: null });
    expect(pending).toContain("Approve the row to put it on the Calls page.");
    expect(pending).not.toContain("Open on Calls");
    const sent = letter({ status: "sent" });
    expect(sent).toContain("The first touch was a call, logged on the Calls page.");
    expect(sent).not.toContain("<select");
  });

  it("with calls off, a call row says so and can still be switched to email", () => {
    client.setQueryData(["nav-summary"], { callsEnabled: false });
    const html = letter();
    expect(html).toContain("Calls are off. Switch this row to email, or turn calls on.");
    expect(html).not.toContain("Open on Calls");
    expect(html).toContain('<option value="email">Email</option>');
    expect(html).toContain('<option value="call" selected="">Call</option>');
  });

  it("a call row whose phone is gone still shows the channel select", () => {
    client.setQueryData(["nav-summary"], { callsEnabled: true });
    const html = letter({ payload: { email: "dana@acme.test" } });
    expect(html).toContain('<option value="email">Email</option>');
    expect(html).toContain('<option value="call" selected="">Call</option>');
  });

  it("an approved call row with no prospect yet is listed by a click, not by reading the page", async () => {
    const put = vi.spyOn(api, "setQueueChannel").mockResolvedValue({ ok: true, channel: "call" });
    const html = letter({ prospectId: null });
    expect(html).toContain("Approved for a first call, but not on the Calls page yet.");
    expect(html).not.toContain("Open on Calls");
    buttons.get("List this row on the Calls page")!();
    await vi.waitFor(() => expect(put).toHaveBeenCalledWith(31, "call"));
  });

  it("an email row back in review after a missed first call says why", () => {
    const back = {
      channel: "email" as const,
      sender: "api" as const,
      status: "pending" as const,
      firstCall: { outcome: "no_answer" as const, at: "2026-12-24T10:00:00.000Z" },
    };
    expect(letter(back)).toContain(
      "No draft yet. Their first call reached nobody (no answer). Review the intro email, then approve the row to send it.",
    );
    // An ordinary pending row, and one whose call was a conversation, say nothing of it.
    expect(letter({ ...back, firstCall: undefined })).not.toContain("first call");
    expect(
      letter({ ...back, firstCall: { outcome: "interested", at: back.firstCall.at } }),
    ).not.toContain("reached nobody");
  });

  it("an email row's picker lists Call once the nav says calls are on", () => {
    const email = { channel: "email" as const, sender: "api" as const };
    expect(letter(email)).not.toContain('value="call"');
    client.setQueryData(["nav-summary"], { callsEnabled: true });
    expect(letter(email)).toContain('<option value="call">Call</option>');
    // No phone on the row: nothing to call.
    expect(letter({ ...email, payload: { email: "dana@acme.test" } })).not.toContain("<select");
  });
});

describe("the offer block of a call row on the queue", () => {
  it("saves a changed offer without asking for a draft", async () => {
    const candidates = ["one", "two"].map((text) => ({ offer: text, steps: "a, b" }));
    const select = vi
      .spyOn(api, "setQueueOffer")
      .mockResolvedValue({} as Awaited<ReturnType<typeof api.setQueueOffer>>);
    const redraft = vi.spyOn(api, "regenerateDraft");
    render(
      <ProspectOffer
        rowId={31}
        payload={{ offer: candidates[0], offerCandidates: candidates }}
        editable
        redraft={false}
      />,
    );
    buttons.get("Use the next offer and rewrite the draft around it")!();
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("offer saved · the call brief is written from it"),
    );
    expect(select).toHaveBeenCalledWith(31, { select: 1 });
    expect(redraft).not.toHaveBeenCalled();
  });

  it("an offer change on the queue drops the dial panel's offer list", async () => {
    const candidates = ["one", "two"].map((text) => ({ offer: text, steps: "a, b" }));
    vi.spyOn(api, "setQueueOffer").mockResolvedValue(
      {} as Awaited<ReturnType<typeof api.setQueueOffer>>,
    );
    vi.spyOn(api, "regenerateDraft").mockResolvedValue(
      {} as Awaited<ReturnType<typeof api.regenerateDraft>>,
    );
    const reset = vi.spyOn(client, "resetQueries");
    render(
      <ProspectOffer
        rowId={31}
        payload={{ offer: candidates[0], offerCandidates: candidates }}
        editable
      />,
    );
    buttons.get("Use the next offer and rewrite the draft around it")!();
    await vi.waitFor(() => expect(reset).toHaveBeenCalledWith({ queryKey: ["call-offer"] }));
  });
});

describe("the cadence's offer block", () => {
  it("an offer change there drops the dial panel's offer list too", async () => {
    vi.spyOn(api, "setCadenceOffer").mockResolvedValue(
      {} as Awaited<ReturnType<typeof api.setCadenceOffer>>,
    );
    vi.spyOn(api, "previewCadenceNext").mockResolvedValue(
      {} as Awaited<ReturnType<typeof api.previewCadenceNext>>,
    );
    const reset = vi.spyOn(client, "resetQueries");
    const cadence = {
      prospectId: 4,
      playName: "show-hn",
      status: "active",
      isSending: false,
      nextStepLabel: "breakup",
      nextStepChannel: "email",
      queuePayload: null,
      offer: {
        text: "audit your renewals",
        return: "",
        weak: false,
        weakApproved: false,
        founderEdited: false,
        candidates: [{ text: "audit your renewals" }, { text: "cut one vendor" }],
        activeIndex: 0,
        introCarriedOffer: false,
      },
    } as CadenceView;
    render(<SequenceOffer cadence={cadence} />);
    buttons.get("Use the next offer and rewrite the draft around it")!();
    await vi.waitFor(() => expect(reset).toHaveBeenCalledWith({ queryKey: ["call-offer"] }));
  });
});

describe("first calls on the Calls page", () => {
  const page = (d: CallListResponse, selected?: number) =>
    render(<CallsView data={d} selected={selected} onOpen={() => {}} />);

  it("has its own section above the call list, each row saying it is a first call", () => {
    const html = page(data());
    expect(html).toContain(">First calls (2)</h2>");
    expect(html.indexOf("First calls (2)")).toBeLessThan(html.indexOf("Call list (1)"));
    expect(html.indexOf("Due")).toBeLessThan(html.indexOf("First calls (2)"));
    expect(html).toContain("first call · post-funding");
    expect(html).toContain("Dana Reyes");
  });

  it("says when the read of first calls was cut", () => {
    expect(page(data())).not.toContain("there may be more first calls");
    expect(page(data({ firstScanCapped: true }))).toContain("there may be more first calls");
  });

  it("a save names the first-call row its panel was opened on, and null from another list", () => {
    expect(firstTouchRowOf(row())).toBe(31);
    expect(firstTouchRowOf(listed)).toBeNull();
    expect(firstTouchRowOf(row({ section: "due" }))).toBeNull();
    const state = { outcome: "no_answer" as const, note: "", holdUntil: "2026-12-31" };
    expect(logCallRequest(state, { firstTouchQueueId: 31 })).toMatchObject({
      firstTouchQueueId: 31,
    });
    expect(logCallRequest(state, { firstTouchQueueId: null })).toMatchObject({
      firstTouchQueueId: null,
    });
    expect(logCallRequest(state, {})).not.toHaveProperty("firstTouchQueueId");
  });

  it("holds the offer picker while the brief is regenerated, and Regenerate and the technique while an offer is switched", () => {
    const pending = (mutationKey: readonly unknown[]) =>
      void client
        .getMutationCache()
        .build(client, { mutationKey, mutationFn: () => new Promise(() => {}) })
        .execute(undefined);
    const open = () => {
      const brief = {
        opener: "Hi Dana.",
        offer: "Audit your renewals.",
        questions: [],
        objections: [],
        voicemail: "Hi Dana.",
        gatekeeper: null,
      };
      client.setQueryData(briefKey(row()), brief, SETTLED);
      client.setQueryData(callOfferKey(row()), offer, SETTLED);
      return page(data(), 7);
    };
    const idle = open();
    for (const label of ["Use this", "Regenerate", "Permission"])
      expect(button(idle, label)).not.toMatch(/^<button[^>]*disabled=""/);

    pending(briefRegenerateKey(7));
    const regenerating = open();
    expect(button(regenerating, "Use this")).toMatch(/^<button[^>]*disabled=""/);
    client.getMutationCache().clear();

    pending(offerSwitchKey(7));
    const switching = open();
    for (const label of ["Regenerate", "Permission"])
      expect(button(switching, label)).toMatch(/^<button[^>]*disabled=""/);
  });

  it("a first-call row shows the question to ask first, and facts apart from hypotheses", () => {
    client.setQueryData(
      briefKey(row()),
      {
        opener: "Hi Dana.",
        offer: "Audit your renewals.",
        questions: [],
        objections: [],
        voicemail: "Hi Dana.",
        gatekeeper: null,
        discovery: "When a vendor contract renews, who reads it first?",
        pricing: "A four-week pilot on one agreed batch at $2,000.",
        facts: ["40 vendors renew yearly"],
        offerSnapshot: {
          ref: "r",
          key: "0123456789abcdef",
          offer: "Audit your renewals",
          steps: "a list in a week",
          evidence: ["40 vendors renew yearly"],
          named: { id: "vendor-renewals", version: 1 },
          hypotheses: ["renewal dates live in one calendar"],
        },
      },
      SETTLED,
    );
    client.setQueryData(callOfferKey(row()), offer, SETTLED);
    const html = page(data(), 7);
    const before = html.slice(html.indexOf('aria-label="Before you dial"'));
    expect(before).toContain("Decision maker</span>Dana Reyes · COO · Acme");
    expect(before).toContain("Ask first</span>When a vendor contract renews, who reads it first?");
    expect(before).toContain("<li>40 vendors renew yearly</li>");
    expect(before).toContain("<li>renewal dates live in one calendar</li>");
    // Below the offer picker, and the pricing line is a path in the script.
    expect(html.indexOf("Use this")).toBeLessThan(html.indexOf("Before you dial"));
    expect(html).toContain('aria-pressed="false">Price</button>');
  });

  it("shows no section when there are none, or the server sends none", () => {
    expect(page(data({ first: [] }))).not.toContain("First calls");
    const { first: _first, ...older } = data();
    expect(page(older)).not.toContain("First calls");
  });

  it("opens a first-call row by person, and Save & next stays within the section", () => {
    const d = data();
    expect(findRow(d, 7)).toMatchObject({ section: "first", queueId: 31 });
    expect(findRow(d, 7, "post-funding")).toMatchObject({ section: "first" });
    expect(findRow(d, 7, "other-play")).toBeNull();
    expect(sectionRows(d, row()).map((r) => r.prospectId)).toEqual([7, 8]);
    expect(nextRow(sectionRows(d, row()), row())).toMatchObject({ prospectId: 8 });
    expect(sectionRows({ ...d, first: undefined }, row())).toEqual([]);
    client.setQueryData(briefKey(row()), {
      opener: "Hi Dana.",
      offer: "Audit your renewals.",
      questions: [],
      objections: [],
      voicemail: "Hi Dana.",
      gatekeeper: null,
    });
    expect(page(d, 7)).toContain("Save &amp; next");
  });
});

describe("the offer picker in the dial panel", () => {
  const picker = (view: CallOfferView | null, disabled = false) => {
    client.setQueryData(callOfferKey(row()), view, SETTLED);
    return render(<CallOffer row={row()} disabled={disabled} />);
  };

  it("shows the active offer, where it is kept, and the others to pick", () => {
    const html = picker(offer);
    expect(html).toContain("Offer · on their queue row");
    expect(html).toContain("Audit your renewals");
    expect(html).toContain("Cut one vendor this quarter");
    expect(html.match(/Use this/g)).toHaveLength(1);
    expect(picker({ ...offer, at: "cadence", queueId: null })).toContain("on their cadence");
  });

  it("renders nothing without an offer, and no picks for an offer that was already sent", () => {
    expect(picker(null)).toBe("");
    expect(picker({ ...offer, offer: null, candidates: [] })).toBe("");
    const fixed = picker({ ...offer, at: "cadence", queueId: null, fixed: true });
    expect(fixed).toContain("This offer was already sent, so it stays.");
    expect(fixed).not.toContain("Use this");
    // The row a first call closed: the offer is shown, with why it cannot be switched.
    const closed = picker({ ...offer, fixed: true, closed: true });
    expect(closed).toContain("Audit your renewals");
    expect(closed).toContain("Their queue row is closed, so it can&#x27;t be switched here.");
    expect(closed).not.toContain("Use this");
    expect(picker(offer, true)).toMatch(/<button[^>]*disabled=""[^>]*>Use this/);
  });

  it("offers no pick from a list that is being read again or whose read failed", () => {
    const query = () => client.getQueryCache().find({ queryKey: callOfferKey(row()) })!;
    expect(pickDisabled(picker(offer))).toBe(false);
    query().setState({ ...query().state, fetchStatus: "fetching" });
    expect(pickDisabled(render(<CallOffer row={row()} />))).toBe(true);
    query().setState({
      ...query().state,
      fetchStatus: "idle",
      status: "error",
      error: new Error("offline"),
    });
    const failed = render(<CallOffer row={row()} />);
    // The cached list is still shown, and cannot be picked from.
    expect(failed).toContain("Cut one vendor this quarter");
    expect(pickDisabled(failed)).toBe(true);
  });

  it("a pick goes to the queue row's offer route and the brief is written again", async () => {
    const select = vi
      .spyOn(api, "setQueueOffer")
      .mockResolvedValue({} as Awaited<ReturnType<typeof api.setQueueOffer>>);
    const cadence = vi.spyOn(api, "setCadenceOffer");
    const reset = vi.spyOn(client, "resetQueries");
    vi.spyOn(api, "callOffer").mockResolvedValue({ offer });
    picker(offer);
    buttons.get(USE)!();
    await vi.waitFor(() => expect(reset).toHaveBeenCalled());
    expect(select).toHaveBeenCalledWith(31, { select: 1 });
    expect(cadence).not.toHaveBeenCalled();
    expect(reset).toHaveBeenCalledWith({ queryKey: ["call-brief", 7] });
  });

  it("a pick on a cadence's offer goes to the cadence's route", async () => {
    const select = vi
      .spyOn(api, "setCadenceOffer")
      .mockResolvedValue({} as Awaited<ReturnType<typeof api.setCadenceOffer>>);
    const queue = vi.spyOn(api, "setQueueOffer");
    vi.spyOn(api, "callOffer").mockResolvedValue({ offer });
    picker({ ...offer, at: "cadence", queueId: null });
    buttons.get(USE)!();
    await vi.waitFor(() => expect(select).toHaveBeenCalledWith(7, "post-funding", { select: 1 }));
    expect(queue).not.toHaveBeenCalled();
  });
});

describe("the Setup switch", () => {
  const settings = (firstTouch?: "call") =>
    callsSettings({
      cfg: {},
      calls: {
        enabled: true,
        cadenceStep: null,
        window: { start: "09:00", end: "17:00", weekdays: true },
        bridge: null,
        ...(firstTouch ? { firstTouch } : {}),
      },
    });

  it("reads calls.firstTouch and sends it only when it was changed", () => {
    expect(callSectionValues(settings()).firstTouchCall).toBe(false);
    const on = callSectionValues(settings("call"));
    expect(on.firstTouchCall).toBe(true);
    expect(callSectionRequest(on, { enabled: true }).calls).not.toHaveProperty("firstTouch");
    expect(callSectionRequest(on, { firstTouchCall: true }).calls?.firstTouch).toBe("call");
    const off = { ...on, firstTouchCall: false };
    expect(callSectionRequest(off, { firstTouchCall: false }).calls?.firstTouch).toBe("email");
  });
});
