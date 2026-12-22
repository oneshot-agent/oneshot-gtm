import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CadenceView } from "@oneshot-gtm/shared-types";
import type { ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// The collapsed row's Send button says why it is off, as the open sheet's does.

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => () => {},
  Link: () => null,
}));

const { Route } = await import("../src/routes/cadences.tsx");

const row: CadenceView = {
  prospectId: 1,
  prospectEmail: "ana@gamma.example",
  prospectName: "Ana Ruiz",
  prospectCompany: "Gamma",
  prospectTitle: null,
  prospectLinkedinUrl: null,
  playName: "job-change",
  status: "active",
  currentStep: 0,
  enrolledAt: "2026-12-01T09:00:00.000Z",
  nextDueAt: "2026-12-04T09:00:00.000Z",
  lastPolledAt: null,
  stopReason: null,
  stopNote: null,
  stoppedAt: null,
  replyChannel: null,
  replyAt: null,
  nextStepDraft: { subject: "s", body: "b", flags: [], draftedAt: "2026-12-03T09:00:00.000Z" },
  nextStepChannel: "email",
  nextStepLabel: "value follow-up",
  nextStepIsBreakup: false,
  followupCount: 2,
  priorSteps: [],
  isSending: false,
  lastSendError: null,
  lastSendErrorAt: null,
  heldElsewhere: null,
  queuePayload: null,
};

function render(over: Partial<CadenceView>): string {
  vi.spyOn(Route, "useSearch").mockReturnValue({} as never);
  vi.spyOn(Route, "useNavigate").mockReturnValue((() => {}) as never);
  const client = new QueryClient();
  client.setQueryData(["cadences", false, undefined], { cadences: [{ ...row, ...over }] });
  const Page = Route.options.component as ComponentType;
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
}

describe("the collapsed row's Send button", () => {
  it("gives the mailbox hold as its reason", () => {
    const reason = "a@alpha.example is paused (daily cap 0)";
    expect(render({ senderHold: { kind: "paused", reason } })).toMatch(
      /<button[^>]*title="a@alpha\.example is paused \(daily cap 0\)"/,
    );
    expect(render({})).toContain('title="send next step — sends now"');
  });
});
