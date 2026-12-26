import { describe, expect, it } from "vitest";
import { loadPrompt } from "@oneshot-gtm/intel";
import { OFFER_ROLE_RESCUE, offerRelevanceCriteria } from "../src/_prospect-offer.ts";

// The offer writer and judge every workspace shares carry a bar any product
// can meet. One product's shape of offer (how long the work runs, who does
// it, whether a check, a report or paperwork can be the offer) is that
// workspace's `offerRules` and `offerChecks`, never the shipped text.
const ONE_PRODUCT = [
  /over weeks/i,
  /weeks of work/i,
  /by machine/i,
  /outside parties/i,
  /into production/i,
  /the system that/i,
  /paperwork/i,
  /agent execution/i,
  /\bmonitor/i,
];

describe("the shared offer prompts stay product-neutral", () => {
  const texts: Record<string, string> = {
    "prospect-offer": loadPrompt("prospect-offer"),
    "prospect-offer-judge": loadPrompt("prospect-offer-judge"),
    "prospect-offer-rescue": loadPrompt("prospect-offer-rescue"),
    // As read with named offers or approved terms, and the call guide built on them.
    "prospect-offer (named offers)": loadPrompt("prospect-offer", { sections: ["named-offers"] }),
    "prospect-offer-judge (named offers)": loadPrompt("prospect-offer-judge", {
      sections: ["named-offers"],
    }),
    "call-brief (call guide)": loadPrompt("call-brief", { sections: ["call-guide"] }),
    "the role rescue": OFFER_ROLE_RESCUE,
    ...Object.fromEntries(
      Object.entries(offerRelevanceCriteria()).map(([label, text]) => [`criteria ${label}`, text]),
    ),
  };
  for (const [name, body] of Object.entries(texts)) {
    it(`${name} states no one product's shape of offer`, () => {
      for (const rx of ONE_PRODUCT) expect(body, String(rx)).not.toMatch(rx);
    });
  }

  // A named offer is the founder's own: the shipped text gives none, and
  // states no price a founder did not approve.
  it("the named-offer sections name no offer, deal or price of their own", () => {
    const sectioned = [
      ["prospect-offer", "named-offers"],
      ["prospect-offer-judge", "named-offers"],
      ["call-brief", "call-guide"],
    ] as const;
    for (const [name, section] of sectioned) {
      const plain = new Set(loadPrompt(name).split("\n"));
      const added = loadPrompt(name, { sections: [section] })
        .split("\n")
        .filter((line) => !plain.has(line))
        .join("\n");
      expect(added.length, name).toBeGreaterThan(200);
      expect(added, name).not.toMatch(/\p{Sc}\s?\d|\b\d+\s?(?:usd|dollars?|euros?)\b/iu);
      expect(added, name).not.toMatch(/dormant|stalled deals?|closed[- ]lost|pipeline|sales/i);
    }
  });
});
