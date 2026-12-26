/**
 * How an approved revision of a named offer takes effect (learning kind
 * `offer`): its body is written to the workspace config's `offers`, so the
 * next fit reads it as the offer's next version. A roll back writes the
 * earlier body, which reads as the earlier version. The id and the name are
 * never changed here.
 */
import { NAMED_OFFER_BODY_FIELDS, type LearningProposalView } from "@oneshot-gtm/shared-types";
import { loadConfig, namedOffersOf, saveConfig } from "./config.ts";
import { namedOfferBody, namedOfferBodyHash, type NamedOfferBody } from "./ledger-named-offers.ts";
import type { Ledger } from "./ledger.ts";

const bodyOf = (value: unknown): NamedOfferBody | null => {
  const v = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  if (!v || NAMED_OFFER_BODY_FIELDS.some((f) => f !== "audience" && typeof v[f] !== "string"))
    return null;
  return namedOfferBody(v as unknown as NamedOfferBody);
};

/** Put `value` in as the body of the proposal's named offer, which must still be configured. */
function saveBody(p: LearningProposalView, value: unknown): void {
  const cfg = loadConfig();
  const id = p.scope.offerId;
  const body = bodyOf(value);
  const entries = cfg.offers ?? [];
  const at = entries.findIndex((o) => o.id === id);
  if (!id || !body || at < 0) throw new Error(`named offer '${id}' is not configured`);
  const offers = entries.with(at, { id, name: entries[at]!.name, ...body });
  // The reader every prompt goes through has to take the offer as written.
  const read = namedOffersOf({ offers }).find((o) => o.id === id);
  if (!read || namedOfferBodyHash(read) !== namedOfferBodyHash(body))
    throw new Error(`named offer '${id}' would not be read as written`);
  saveConfig({ ...cfg, offers });
}

export const offerLearningHandler = {
  /** Null once the offer is gone: an approval is then refused like one whose body moved. */
  baselineKey: (_ledger: Ledger, p: LearningProposalView): string | null => {
    const offer = namedOffersOf(loadConfig()).find((o) => o.id === p.scope.offerId);
    return offer ? namedOfferBodyHash(offer) : null;
  },
  edited: (): { error: string } => ({
    error: "a revised offer is approved as proposed; to reword it, change its `offers` entry",
  }),
  apply: (_ledger: Ledger, p: LearningProposalView, value: unknown): void => saveBody(p, value),
  revert: (_ledger: Ledger, p: LearningProposalView): void => saveBody(p, p.current),
};
