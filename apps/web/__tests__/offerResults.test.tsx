// @vitest-environment happy-dom
import type { OfferMeasureRow } from "@oneshot-gtm/shared-types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OfferResultsSection } from "../src/components/OfferResultsSection.tsx";

// The Offers panel on /measure: one row per named offer version, read-only.

const base: OfferMeasureRow = {
  named: null,
  name: null,
  attempts: 0,
  conversations: 0,
  objections: [],
  nextSteps: [],
  paidPilots: 0,
  openPilots: 0,
  contracts: 0,
  losses: 0,
  medianDaysToContract: null,
};

function render(offers: OfferMeasureRow[]): string {
  const client = new QueryClient();
  client.setQueryData(["measure", "offers", undefined], { offers });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <OfferResultsSection sinceDays={undefined} />
    </QueryClientProvider>,
  );
}

const cells = (html: string, row: number): string[] => {
  const page = document.createElement("div");
  page.innerHTML = html;
  const found = page.querySelectorAll("tbody tr")[row]?.querySelectorAll("td") ?? [];
  return Array.from(found, (cell) => cell.textContent ?? "");
};

describe("OfferResultsSection", () => {
  it("shows the empty state with no rows", () => {
    const html = render([]);
    expect(html).toContain("No logged calls or deals in this window");
    expect(html).not.toContain("<table");
  });

  it("renders a row per version: its name, else its id, and the calls with no named offer", () => {
    const html = render([
      {
        ...base,
        named: { id: "stalled-deals", version: 2 },
        name: "Stalled deals",
        attempts: 12,
        conversations: 5,
        objections: [
          { text: "Budget is frozen", count: 3 },
          { text: "Already has a tool", count: 1 },
        ],
        nextSteps: [{ text: "Call back in March", count: 2 }],
        contracts: 2,
        medianDaysToContract: 15.5,
      },
      { ...base, named: { id: "retired-offer", version: 1 }, attempts: 1 },
      { ...base, attempts: 4, conversations: 1 },
    ]);
    expect(cells(html, 0)).toEqual([
      "Stalled deals v2",
      "12",
      "5",
      "Budget is frozen ×3Already has a tool",
      "Call back in March ×2",
      "0",
      "0",
      "2",
      "0",
      "15.5",
    ]);
    expect(cells(html, 1).slice(0, 4)).toEqual(["retired-offer v1", "1", "0", "—"]);
    expect(cells(html, 2).slice(0, 2)).toEqual(["No named offer", "4"]);
    expect(cells(html, 2).at(-1)).toBe("—");
    expect(html).not.toMatch(/<(input|select|textarea|button)/);
  });

  it("shows open pilots in their own column, apart from losses", () => {
    const html = render([
      {
        ...base,
        named: { id: "stalled-deals", version: 1 },
        paidPilots: 4,
        openPilots: 3,
        losses: 1,
      },
    ]);
    const heads = [...html.matchAll(/<th[^>]*>(.*?)<\/th>/g)].map((m) => m[1]);
    expect(heads.slice(5, 9)).toEqual(["paid pilots", "open pilots", "contracts", "losses"]);
    expect(cells(html, 0).slice(5, 9)).toEqual(["4", "3", "0", "1"]);
  });
});
