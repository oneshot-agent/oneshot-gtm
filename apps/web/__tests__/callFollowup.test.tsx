import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CallFollowupView, CallRecordView, CurrentMember } from "@oneshot-gtm/shared-types";
import {
  callFollowupKey,
  CallFollowupCard,
  canWriteFollowup,
  FollowupDraft,
} from "../src/components/calls/CallFollowupCard.tsx";

const followup = (over: Partial<CallFollowupView> = {}): CallFollowupView => ({
  callId: 4,
  subject: "renewals outline",
  body: "Hi Dana, the outline is on its way.",
  flags: [],
  revision: 1,
  draftedAt: "2026-03-02T10:00:00.000Z",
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
const call = (over: Partial<CallRecordView> = {}) =>
  ({ id: 4, prospectId: 2, member: "jo@example.com", outcome: "interested", ...over }) as Pick<
    CallRecordView,
    "id" | "prospectId" | "member" | "outcome"
  >;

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
    expect(card({ ...jo, email: "mia@example.com" })).toBe("");
  });
});

describe("the follow-up draft", () => {
  it("shows the text to edit, with Send open and Save waiting for an edit", () => {
    const html = draft();
    expect(html).toContain('value="renewals outline"');
    expect(html).toContain("Hi Dana, the outline is on its way.");
    expect(disabled(html, "Send")).toBe(false);
    expect(disabled(html, "Save")).toBe(true);
    expect(disabled(html, "Regenerate")).toBe(false);
  });

  it("says why a stale or held draft is not sent", () => {
    const stale = draft({
      stale: { cause: "offer", reason: "The offer changed since this call." },
    });
    expect(stale).toContain("The offer changed since this call.");
    expect(disabled(stale, "Send")).toBe(true);
    // Either kind of stale draft is written again with Regenerate.
    expect(disabled(stale, "Regenerate")).toBe(false);
    const notes = draft({ stale: { cause: "notes", reason: "Your notes changed." } });
    expect(disabled(notes, "Send")).toBe(true);
    expect(disabled(notes, "Regenerate")).toBe(false);
    const flagged = draft({ flags: ["hard-ban:price"] });
    expect(flagged).toContain("Held by writing checks (hard-ban:price)");
    expect(disabled(flagged, "Send")).toBe(true);
  });

  it("locks the text while a send is being confirmed, and leaves Send to try it again", () => {
    const html = draft({ sendStartedAt: "2026-03-02T10:05:00.000Z" });
    expect(html).toContain("is being confirmed");
    for (const label of ["Save", "Regenerate"]) expect(disabled(html, label)).toBe(true);
    expect(disabled(html, "Send")).toBe(false);
    expect(html).toMatch(/<textarea[^>]*disabled=""/);
  });

  it("keeps a threaded subject fixed, and shows a sent follow-up as read-only", () => {
    expect(draft({ threaded: true })).toMatch(/<input[^>]*disabled=""[^>]*renewals outline/);
    const sent = draft({ sentAt: "2026-03-02T10:06:00.000Z" });
    expect(sent).toContain("Follow-up sent");
    expect(sent).not.toContain("<button");
    expect(sent).not.toContain("<textarea");
  });
});
