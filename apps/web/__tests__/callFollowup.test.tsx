// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CallFollowupView, CallRecordView, CurrentMember } from "@oneshot-gtm/shared-types";
import { api } from "../src/api/client.ts";
import {
  bodyRows,
  callFollowupKey,
  CallFollowupCard,
  canWriteFollowup,
  followupHint,
  FollowupDraft,
  lockedPollMs,
  sendBlocked,
} from "../src/components/calls/CallFollowupCard.tsx";

const followup = (over: Partial<CallFollowupView> = {}): CallFollowupView => ({
  callId: 4,
  subject: "renewals outline",
  body: "Hi Dana, the outline is on its way.",
  flags: [],
  revision: 1,
  ...over,
});
const noop = () => {};
const draft = (over: Partial<CallFollowupView> = {}) =>
  renderToStaticMarkup(
    <FollowupDraft
      followup={followup(over)}
      busy={false}
      onSave={noop}
      onRegenerate={noop}
      onSend={noop}
    />,
  );
/** Whether the button labelled `label` is rendered disabled. */
const disabled = (html: string, label: string) =>
  new RegExp(`<button[^>]*disabled=""[^>]*>(?:<[^>]*>)*\\s*${label}</button>`).test(html);

const owner: CurrentMember = { email: null, name: null, role: "owner" };
const jo: CurrentMember = { email: "jo@example.com", name: "Jo", role: "member" };
/** A logged conversation with a note saved, as the history lists it. */
const call = (over: Partial<CallRecordView> = {}) =>
  ({
    id: 4,
    prospectId: 2,
    member: "jo@example.com",
    outcome: "interested",
    note: "Wants the outline.",
    ...over,
  }) as CallRecordView;

describe("who sees the follow-up card", () => {
  it("is the call's member or an owner, on a conversation that gets a follow-up", () => {
    expect(canWriteFollowup(call(), jo)).toBe(true);
    expect(canWriteFollowup(call(), owner)).toBe(true);
    expect(canWriteFollowup(call({ outcome: "not_now" }), jo)).toBe(true);
    expect(canWriteFollowup(call(), { ...jo, email: "mia@example.com" })).toBe(false);
    expect(canWriteFollowup(call({ member: null }), jo)).toBe(false);
    expect(canWriteFollowup(call(), undefined)).toBe(false);
    for (const outcome of ["voicemail", "not_interested", "do_not_contact", null] as const)
      expect(canWriteFollowup(call({ outcome }), owner)).toBe(false);
  });

  it("offers a draft when none exists, and nothing to someone who may not write it", () => {
    const client = new QueryClient();
    client.setQueryData(callFollowupKey(4), { followup: null });
    const card = (me: CurrentMember) =>
      renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <CallFollowupCard call={call()} me={me} />
        </QueryClientProvider>,
      );
    expect(card(jo)).toContain("Draft follow-up");
    expect(card(jo)).toContain("Follow-up email");
    expect(card({ ...jo, email: "mia@example.com" })).toBe("");
  });

  it("offers no draft for a call with nothing saved, as the server would refuse, but still shows one that exists", () => {
    const client = new QueryClient();
    const card = (saved: Partial<CallRecordView>) =>
      renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <CallFollowupCard call={call({ note: "  ", ...saved })} me={jo} />
        </QueryClientProvider>,
      );
    client.setQueryData(callFollowupKey(4), { followup: null });
    expect(card({})).toBe("");
    // Any one of the things a follow-up is written from is enough.
    for (const saved of [
      { objection: "Too pricey this year" },
      { currentProcess: "A shared sheet" },
      { nextStep: "Send the outline" },
      { commitments: ["send the outline by Friday"] },
    ])
      expect(card(saved)).toContain("Draft follow-up");
    expect(card({ commitments: [" "] })).toBe("");
    // A follow-up drafted or sent before the notes were emptied is still shown.
    client.setQueryData(callFollowupKey(4), {
      followup: followup({ sentAt: "2026-03-02T10:06:00.000Z" }),
    });
    expect(card({})).toContain("Follow-up sent");
  });
});

/** The `title` of the button labelled `label`. */
const titleOf = (html: string, label: string) =>
  new RegExp(`<button[^>]*title="([^"]*)"[^>]*>(?:<[^>]*>)*\\s*${label}</button>`).exec(html)?.[1];

describe("the follow-up draft", () => {
  it("labels the subject and body, with Send open and Save edit waiting for an edit", () => {
    const html = draft();
    expect(html).toMatch(
      /<label[^>]*><span[^>]*>Subject<\/span><input[^>]*value="renewals outline"/,
    );
    expect(html).toMatch(/<label[^>]*><span[^>]*>Body<\/span><textarea/);
    expect(html).toContain("Hi Dana, the outline is on its way.");
    expect(disabled(html, "Send")).toBe(false);
    expect(titleOf(html, "Send")).toBe("Send this email to the prospect");
    // Not the outcome form's Save.
    expect(disabled(html, "Save edit")).toBe(true);
    expect(html).not.toMatch(/>\s*Save<\/button>/);
    expect(disabled(html, "Regenerate")).toBe(false);
  });

  it("sizes the body box to the email, within a sensible box", () => {
    expect(bodyRows("Hi Dana,")).toBe(6);
    const email = ["Hi Dana,", "", "x".repeat(200), "", "x".repeat(100), "", "Sam Vale"].join("\n");
    // 1 + 1 + 3 + 1 + 2 + 1 + 1 wrapped lines, and one to spare.
    expect(bodyRows(email)).toBe(11);
    expect(draft({ body: email })).toContain('rows="11"');
    expect(bodyRows("line\n".repeat(80))).toBe(24);
  });

  it("says why a stale or held draft is not sent, on the card and on Send", () => {
    const stale = draft({
      stale: { reason: "The offer changed since this call." },
    });
    expect(stale).toContain("The offer changed since this call.");
    expect(disabled(stale, "Send")).toBe(true);
    expect(titleOf(stale, "Send")).toBe("The offer changed since this call.");
    // Either kind of stale draft is written again with Regenerate.
    expect(disabled(stale, "Regenerate")).toBe(false);
    const notes = draft({ stale: { reason: "Your notes changed." } });
    expect(disabled(notes, "Send")).toBe(true);
    expect(disabled(notes, "Regenerate")).toBe(false);
    // Flags read as they do elsewhere, never as raw ids.
    const flagged = draft({ flags: ["hard-ban:link", "rule-of-three"] });
    expect(flagged).toContain("Held by writing checks (hard ban: link, rule of three)");
    expect(flagged).not.toContain("hard-ban:link");
    expect(disabled(flagged, "Send")).toBe(true);
    expect(titleOf(flagged, "Send")).toBe("Held by writing checks: hard ban: link, rule of three");
  });

  it("gives Send's reason for an unsaved edit, a started send and a sent follow-up", () => {
    expect(sendBlocked(followup(), false)).toBeNull();
    expect(sendBlocked(followup(), true)).toBe("Save your edit first");
    expect(sendBlocked(followup({ sentAt: "2026-03-02T10:06:00.000Z" }), false)).toBe(
      "This follow-up was already sent",
    );
    const held = draft({ sendStartedAt: "2026-03-02T10:05:00.000Z" });
    expect(titleOf(held, "Send")).toBe("A send was already started and is not confirmed yet");
  });

  it("locks everything while a started send is not confirmed, and says when it unlocks", () => {
    const html = draft({ sendStartedAt: "2026-03-02T10:05:00.000Z" });
    expect(html).toContain("its outcome is not confirmed yet");
    expect(html).toContain("the draft unlocks 15 minutes after that send started");
    expect(html).toContain("the mailbox&#x27;s Sent folder, where it has one");
    for (const label of ["Send", "Save edit", "Regenerate"])
      expect(disabled(html, label)).toBe(true);
    expect(html).toMatch(/<textarea[^>]*disabled=""/);
  });

  it("warns on a draft unlocked after an unconfirmed send, and leaves it sendable", () => {
    const html = draft({ unconfirmedSend: true });
    expect(html).toContain(
      "An earlier send of this follow-up was not confirmed: check whether it went out (the mailbox&#x27;s Sent folder, where it has one) before sending again.",
    );
    expect(disabled(html, "Send")).toBe(false);
    expect(draft()).not.toContain("An earlier send of this follow-up");
  });

  it("shows a reply's subject as fixed text with a note, not as a field", () => {
    const html = draft({ threaded: true, subject: "Re: vendor renewals" });
    expect(html).not.toContain("<input");
    expect(html).toContain("Re: vendor renewals");
    expect(html).toContain("Reply in the same thread");
  });

  it("shows a sent follow-up as read-only", () => {
    const sent = draft({ sentAt: "2026-03-02T10:06:00.000Z" });
    expect(sent).toContain("Follow-up sent");
    expect(sent).not.toContain("<button");
    expect(sent).not.toContain("<textarea");
  });
});

describe("reading a locked card again", () => {
  it("polls every minute only while a started send is not confirmed", () => {
    expect(lockedPollMs(followup({ sendStartedAt: "2026-03-02T10:05:00.000Z" }))).toBe(60_000);
    expect(lockedPollMs(followup())).toBe(false);
    expect(lockedPollMs(followup({ unconfirmedSend: true }))).toBe(false);
    const sent = { sendStartedAt: "2026-03-02T10:05:00.000Z", sentAt: "2026-03-02T10:06:00.000Z" };
    expect(lockedPollMs(followup(sent))).toBe(false);
    expect(lockedPollMs(null)).toBe(false);
  });
});

describe("the save toast", () => {
  it("says where the follow-up is drafted, only for a save a follow-up can be drafted from", () => {
    for (const outcome of ["interested", "meeting_booked", "not_now"] as const)
      expect(followupHint({ outcome, note: "Wants the outline." })).toBe(
        " · you can draft a follow-up email under History for this person",
      );
    for (const outcome of ["no_answer", "voicemail", "not_interested", "do_not_contact"] as const)
      expect(followupHint({ outcome, note: "Wants the outline." })).toBe("");
    // An outcome that gets one, with nothing saved to write it from.
    expect(followupHint({ outcome: "interested" })).toBe("");
    expect(followupHint({ outcome: "interested", note: " ", objection: null })).toBe("");
    expect(followupHint({ outcome: "interested", nextStep: "Send the outline" })).not.toBe("");
  });
});

describe("the follow-up card in the page", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  async function mounted(node: React.ReactElement) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(node));
    return { host, unmount: () => act(async () => root.unmount()) };
  }

  it("keeps Ctrl/Cmd+Enter in its editor, away from the call log's shortcut", async () => {
    const pageKeys = vi.fn();
    document.addEventListener("keydown", pageKeys);
    const { host, unmount } = await mounted(
      <FollowupDraft
        followup={followup()}
        busy={false}
        onSave={noop}
        onRegenerate={noop}
        onSend={noop}
      />,
    );
    const body = host.querySelector("textarea")!;
    const press = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        ...init,
      });
      body.dispatchEvent(event);
      return event;
    };
    press({ ctrlKey: true });
    press({ metaKey: true });
    expect(pageKeys).not.toHaveBeenCalled();
    // A plain Enter is the body's own: a new line, nothing prevented.
    expect(press({}).defaultPrevented).toBe(false);
    expect(pageKeys).toHaveBeenCalledTimes(1);
    document.removeEventListener("keydown", pageKeys);
    await unmount();
  });

  it("tells the server the warning was seen only when Send is pressed with it on screen", async () => {
    const sends = vi.spyOn(api, "sendCallFollowup").mockResolvedValue({ followup: followup() });
    const press = async (shown: CallFollowupView) => {
      const reads = vi.spyOn(api, "callFollowup").mockResolvedValue({ followup: shown });
      const { host, unmount } = await mounted(
        <QueryClientProvider client={new QueryClient()}>
          <CallFollowupCard call={call()} me={jo} />
        </QueryClientProvider>,
      );
      await vi.waitFor(() => expect(host.textContent).toContain("Send"));
      const button = [...host.querySelectorAll("button")].find((b) => b.textContent === " Send")!;
      await act(async () => button.click());
      await unmount();
      reads.mockRestore();
    };
    await press(followup({ unconfirmedSend: true }));
    expect(sends).toHaveBeenLastCalledWith(4, 1, true);
    await press(followup());
    expect(sends).toHaveBeenLastCalledWith(4, 1, false);
    sends.mockRestore();
  });

  it("reads the follow-up again each time it is shown, whatever is cached", async () => {
    const reads = vi
      .spyOn(api, "callFollowup")
      .mockResolvedValue({ followup: followup({ stale: { reason: "The offer changed." } }) });
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
    client.setQueryData(callFollowupKey(4), { followup: followup() });
    const card = (
      <QueryClientProvider client={client}>
        <CallFollowupCard call={call()} me={jo} />
      </QueryClientProvider>
    );
    const first = await mounted(card);
    await vi.waitFor(() => expect(first.host.textContent).toContain("The offer changed."));
    await first.unmount();
    const again = await mounted(card);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    await again.unmount();
    reads.mockRestore();
  });
});
