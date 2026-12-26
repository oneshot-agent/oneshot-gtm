import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NamedOffer } from "@oneshot-gtm/shared-types";
import { Ledger } from "../src/ledger.ts";
import { decideLearning } from "../src/learning-decisions.ts";
import { loadConfig, namedOffersOf, saveConfig } from "../src/config.ts";
import { namedOfferBody, namedOfferBodyHash } from "../src/ledger-named-offers.ts";

// An approved revision of a named offer is written to the workspace config's
// `offers`, where the next fit reads it as the offer's next version.

const named: NamedOffer = {
  id: "stalled-deals",
  name: "Stalled deals",
  problem: "deals that went quiet for timing are never picked up again",
  question: "when a deal stalls on timing, who goes back to it later?",
  work: "review an agreed batch of stalled deals and reopen the ones whose timing changed",
  verify: "reopened deals, counted against a definition agreed before the start",
  audience: "sales leaders at firms with a long sales cycle",
};
const other: NamedOffer = { ...named, id: "late-invoices", name: "Late invoices" };
const revised = {
  ...namedOfferBody(named),
  question: "who owns a stalled deal once the quarter it slipped from has closed?",
};

let ledger: Ledger;
let dir: string;
const original = loadConfig();
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "learning-offer-"));
  ledger = new Ledger(join(dir, "ledger.sqlite"));
  saveConfig({ ...original, offers: [named, other] });
});
afterEach(() => {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
  saveConfig(original);
});

const propose = (proposed: unknown = revised) =>
  ledger.learning.insert({
    kind: "offer",
    scope: { offerId: named.id },
    current: named,
    proposed,
    evidence: { refs: [{ type: "call", id: 1 }] },
    evidenceSummary: "5 conversations under version 1.",
    baselineKey: namedOfferBodyHash(named),
    dedupeKey: `${named.id}:${JSON.stringify(proposed)}`,
  })!;
const active = () => namedOffersOf(loadConfig()).find((o) => o.id === named.id);
const version = () => ledger.ensureNamedOfferVersion(active()!);

it("approval writes the revised body, and the next fit records the next version", () => {
  expect(version()).toBe(1);
  const p = propose();
  expect(decideLearning(ledger, p.id, "approve")).toMatchObject({ status: "approved" });
  expect(active()).toEqual({ ...named, ...revised });
  expect(namedOffersOf(loadConfig())[1]).toEqual(other);
  expect(version()).toBe(2);
});

it("a revision that drops the audience removes it", () => {
  const { audience: _audience, ...body } = revised;
  decideLearning(ledger, propose(body).id, "approve");
  expect(active()).toEqual({ id: named.id, name: named.name, ...body });
});

it("roll back restores the earlier body, which reads as the earlier version", () => {
  version();
  const p = propose();
  decideLearning(ledger, p.id, "approve");
  expect(version()).toBe(2);
  expect(decideLearning(ledger, p.id, "rollback")).toMatchObject({ status: "rolled_back" });
  expect(active()).toEqual(named);
  expect(version()).toBe(1);
});

it("keeps a rename made while the proposal waited", () => {
  const p = propose();
  saveConfig({ ...loadConfig(), offers: [{ ...named, name: "Quiet deals" }, other] });
  decideLearning(ledger, p.id, "approve");
  expect(active()).toEqual({ ...named, ...revised, name: "Quiet deals" });
});

it("refuses approval once the offer was edited, and leaves the edit", () => {
  const p = propose();
  const edited = { ...named, work: "review every stalled deal each month" };
  saveConfig({ ...loadConfig(), offers: [edited, other] });
  expect(() => decideLearning(ledger, p.id, "approve")).toThrow(/has changed since/);
  expect(active()).toEqual(edited);
  expect(ledger.learning.get(p.id)?.status).toBe("pending");
});

it("refuses approval once the offer was removed", () => {
  const p = propose();
  saveConfig({ ...loadConfig(), offers: [other] });
  expect(() => decideLearning(ledger, p.id, "approve")).toThrow(/has changed since/);
  expect(namedOffersOf(loadConfig())).toEqual([other]);
});

it("refuses a roll back over a later edit", () => {
  const p = propose();
  decideLearning(ledger, p.id, "approve");
  const edited = { ...named, ...revised, verify: "reopened deals, counted each month" };
  saveConfig({ ...loadConfig(), offers: [edited, other] });
  expect(() => decideLearning(ledger, p.id, "rollback")).toThrow(/changed since approval/);
  expect(active()).toEqual(edited);
});

it("is approved as proposed: an edited value is refused", () => {
  const p = propose();
  expect(() => decideLearning(ledger, p.id, "approve", { ...revised, work: "anything" })).toThrow(
    /approved as proposed/,
  );
  expect(active()).toEqual(named);
});

it("dismiss leaves the offer as it was", () => {
  const p = propose();
  expect(decideLearning(ledger, p.id, "dismiss")).toMatchObject({ status: "dismissed" });
  expect(active()).toEqual(named);
});

it("a stored value the reader would drop is never written", () => {
  const p = propose({ ...revised, work: "the same review for $400 a month" });
  expect(() => decideLearning(ledger, p.id, "approve")).toThrow(/would not be read as written/);
  expect(active()).toEqual(named);
  expect(ledger.learning.get(p.id)?.status).toBe("pending");
});

it("one revision waits per offer: a newer one replaces it, another offer's stays", () => {
  const first = propose();
  const elsewhere = ledger.learning.insert({
    kind: "offer",
    scope: { offerId: other.id },
    current: other,
    proposed: revised,
    evidence: { refs: [{ type: "call", id: 2 }] },
    evidenceSummary: "",
    baselineKey: namedOfferBodyHash(other),
    dedupeKey: `${other.id}:a`,
  })!;
  const second = propose({ ...revised, verify: "reopened deals, counted each month" });
  expect(ledger.learning.get(first.id)).toMatchObject({
    status: "stale",
    decided: { reason: "superseded" },
  });
  expect(ledger.learning.list({ kind: "offer", status: "pending" }).map((p) => p.id)).toEqual(
    expect.arrayContaining([second.id, elsewhere.id]),
  );
});
