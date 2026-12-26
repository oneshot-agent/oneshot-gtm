import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { LearningProposalView } from "@oneshot-gtm/shared-types";
import { LearningProposalsCard } from "../src/components/queue/LearningProposalsCard.tsx";
import {
  changedLines,
  editableText,
  isLearningKind,
  kindTag,
  learningKindLabel,
  proposalTitle,
  valueLines,
  whyLine,
} from "../src/lib/learning.ts";

// A revised named offer on the learning strip: each changed field old → new,
// the confirmed notes it was proposed from with their counts, and approve or
// dismiss. It is not edited here: an offer is reworded in the config.

const current = {
  id: "stalled-deals",
  name: "Stalled deals",
  problem: "deals that went quiet for timing are never picked up again",
  question: "when a deal stalls on timing, who goes back to it later?",
  work: "review an agreed batch of stalled deals and reopen the ones whose timing changed",
  verify: "reopened deals, counted against a definition agreed before the start",
};
const OFFER: LearningProposalView = {
  id: "offer1",
  kind: "offer",
  scope: { offerId: "stalled-deals" },
  current,
  proposed: {
    problem: current.problem,
    question: "who owns a stalled deal once the quarter it slipped from has closed?",
    work: current.work,
    verify: current.verify,
    audience: "sales leaders with a long cycle",
  },
  evidence: {
    refs: [1, 2, 3, 4, 5].map((id) => ({ type: "call" as const, id })),
    samples: [
      { label: "Objection (3)", text: "They already chase these by hand" },
      { label: "Current process (1)", text: "A weekly spreadsheet review" },
      { label: "Next step (2)", text: "Send a sample batch" },
    ],
    counts: { conversations: 6, version: 1 },
    method: "confirmed-call-notes",
  },
  evidenceSummary:
    "6 conversations under version 1 (4 interested, 2 not now). You confirmed 1 objection, 1 current-process note, 1 next step.",
  baselineKey: "abc",
  dedupeKey: "stalled-deals:def",
  status: "pending",
  legacy: false,
  sourceVersion: null,
  createdAt: "2026-11-10T00:00:00.000Z",
  decidedAt: null,
  decided: null,
  appliedAt: null,
  rolledBackAt: null,
};

function render(proposals: LearningProposalView[]): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(["learning-proposals", "all", null], { proposals });
  client.setQueryData(["learning-guidance"], { version: 1, guidance: [] });
  const html = renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(LearningProposalsCard, {})),
  );
  client.clear();
  return html;
}

describe("a revised named offer", () => {
  it("is a learning kind with its own label", () => {
    expect(isLearningKind("offer")).toBe(true);
    expect(learningKindLabel("offer")).toBe("Offer");
    expect(kindTag(OFFER)).toEqual({ kind: "Offer", scope: "Stalled deals" });
    expect(proposalTitle(OFFER)).toBe("Proposed offer revision · Stalled deals");
    expect(kindTag({ ...OFFER, current: null })).toEqual({ kind: "Offer", scope: "stalled-deals" });
  });

  it("lists only the fields that change, old → new", () => {
    expect(changedLines(OFFER)).toEqual([
      "Question: when a deal stalls on timing, who goes back to it later? → who owns a stalled deal once the quarter it slipped from has closed?",
      "Audience: (none) → sales leaders with a long cycle",
    ]);
    expect(
      changedLines({
        ...OFFER,
        current: { ...current, audience: "any sales team" },
        proposed: { ...current },
      }),
    ).toEqual(["Audience: any sales team → (none)"]);
  });

  it("shows the whole current offer as what it was", () => {
    expect(valueLines("offer", OFFER.current)).toEqual([
      `Problem: ${current.problem}`,
      `Question: ${current.question}`,
      `Work: ${current.work}`,
      `Verify: ${current.verify}`,
    ]);
    expect(valueLines("offer", null)).toEqual([]);
  });

  it("has nothing to edit before approving", () => {
    expect(editableText(OFFER)).toEqual({ label: "", value: "" });
  });

  it("renders the change, the evidence with its counts, and no edit", () => {
    const html = render([OFFER]);
    expect(html).toContain("Offer");
    expect(html).toContain("Stalled deals");
    expect(html).toContain(
      "→ who owns a stalled deal once the quarter it slipped from has closed?",
    );
    expect(html).toContain(whyLine(OFFER));
    expect(html).toContain("6 conversations under version 1");
    expect(html).toContain("Objection (3): They already chase these by hand");
    expect(html).toContain("Current process (1): A weekly spreadsheet review");
    expect(html).toContain("Next step (2): Send a sample batch");
    expect(html).toContain("approve");
    expect(html).toContain("dismiss");
    expect(html).toContain("was · evidence");
    expect(html).not.toContain("edit before approving");
  });

  it("an applied revision shows what it changed, with a roll back", () => {
    const html = render([{ ...OFFER, status: "approved", decidedAt: "2026-11-11T00:00:00.000Z" }]);
    expect(html).toContain("1 applied");
    expect(html).toMatch(/Offer · [^<]*Stalled deals/);
    expect(html).toContain("Roll back");
    expect(html).toContain("Audience: (none) → sales leaders with a long cycle");
  });
});
