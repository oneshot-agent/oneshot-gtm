import { afterEach, describe, expect, it } from "vitest";
import { configForAudience, loadConfig, saveConfig } from "@oneshot-gtm/core";
import { positioningFingerprint } from "../src/_angles.ts";
import {
  draftConfigKeyer,
  queueDraftConfigKey,
  queueDraftConfigKeys,
  queueDraftKeyName,
  queueRowAudience,
  queueRowDraftKey,
} from "../src/_draft-config.ts";
import { offerSetupHash } from "../src/_prospect-offer.ts";

const offer = (id: string, work = "Chase each one until it is paid") => ({
  id,
  name: id,
  problem: "Invoices wait on a missing purchase order",
  question: "Which invoices are stuck?",
  work,
  verify: "Every invoice is paid or written off",
});
const audiences = [
  { id: "small", name: "Small", who: "Owners", offerId: "one" },
  { id: "large", name: "Large", who: "Finance leads", offerId: "two" },
];
const base = loadConfig();
const cfg = { ...base, icpOneLiner: "Anyone", offers: [offer("one"), offer("two")], audiences };
// `show-hn` makes its offer in the first message, so its drafts are keyed on the setup.
const PLAY = "show-hn";
const surface = { channel: "email", stage: "first_touch" } as const;
const row = (audience?: string) => ({
  play_name: PLAY,
  channel: "email",
  payload_json: JSON.stringify({ name: "A", ...(audience ? { audience } : {}) }),
});

afterEach(() => saveConfig(base));

describe("drafts and offers under an audience", () => {
  it("one audience's offer edit leaves the other's offers and drafts current", () => {
    const edited = { ...cfg, offers: [offer("one"), offer("two", "Something else entirely")] };
    const hash = (c: typeof cfg, id: string) => offerSetupHash(configForAudience(c, id));
    expect(hash(edited, "small")).toBe(hash(cfg, "small"));
    expect(hash(edited, "large")).not.toBe(hash(cfg, "large"));
    expect(queueRowDraftKey(row("small"), edited)).toBe(queueRowDraftKey(row("small"), cfg));
    expect(queueRowDraftKey(row("large"), edited)).not.toBe(queueRowDraftKey(row("large"), cfg));
  });

  it("an audience with the workspace's only offer keeps the drafts written before it", () => {
    const only = { ...cfg, offers: [offer("one")], audiences: [audiences[0]!] };
    const none = { ...only, audiences: undefined };
    expect(offerSetupHash(configForAudience(only, "small"))).toBe(offerSetupHash(none));
    expect(queueRowDraftKey(row("small"), only)).toBe(queueDraftConfigKey(PLAY, "email", none));
  });

  it("files the batch keys and the page keys as a single row's", () => {
    const keys = queueDraftConfigKeys(PLAY, cfg);
    const keyOf = draftConfigKeyer(cfg);
    for (const id of [null, "small", "large"]) {
      const own = queueRowDraftKey(row(id ?? undefined), cfg);
      expect(keys.get(queueDraftKeyName("email", id))).toBe(own);
      expect(keyOf(surface, PLAY, id)).toBe(own);
    }
  });

  it("an audience's angle edit stales its own unsent drafts and no others", () => {
    const [small, large] = audiences as [(typeof audiences)[0], (typeof audiences)[0]];
    const edited = { ...cfg, audiences: [small, { ...large, angles: "A new angle" }] };
    expect(queueRowDraftKey(row("large"), edited)).not.toBe(queueRowDraftKey(row("large"), cfg));
    expect(queueRowDraftKey(row("small"), edited)).toBe(queueRowDraftKey(row("small"), cfg));
    expect(queueRowDraftKey(row(), edited)).toBe(queueRowDraftKey(row(), cfg));
  });

  it("reads a removed audience, and a payload that is not JSON, as none", () => {
    expect(queueRowDraftKey(row("gone"), cfg)).toBe(queueRowDraftKey(row(), cfg));
    expect(queueRowAudience({ payload_json: '{"audience' })).toBeNull();
    expect(queueRowAudience({ payload_json: '{"audience":"small"' })).toBeNull();
  });

  it("fingerprints an angle under the audience's own description", () => {
    saveConfig(cfg);
    const of = (audience?: string) => positioningFingerprint("edge", { audience });
    expect(new Set([of(), of("small"), of("large")]).size).toBe(3);
    expect(of("gone")).toBe(positioningFingerprint("edge"));
  });
});
