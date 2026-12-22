import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { SendHoldNote } from "../src/components/queue/WeakOfferHold.tsx";
import { heldSummary } from "../src/lib/flagLabels.ts";

const reason = "Their title names Cedar Craft, but the company is Lumo.";
const render = (rowId?: number) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <SendHoldNote hold={{ code: "title-company-conflict", reason }} rowId={rowId} />
    </QueryClientProvider>,
  );

it("names the hold, shows both employers and offers the confirmation on a known row", () => {
  const html = render(7);
  expect(html).toContain("Held · check employer");
  expect(html).toContain(reason);
  expect(html).toContain("They work at this company");
  expect(render()).not.toContain("They work at this company");
});

it("tells a held follow-up what clears it, not to regenerate", () => {
  expect(heldSummary(["title-company-conflict"])).toEqual({
    kind: "review",
    text: "1 flag: their title names another employer",
    next: "confirm where they work, or fix the title or company",
  });
});
