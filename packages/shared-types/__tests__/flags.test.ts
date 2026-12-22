import { describe, expect, it } from "vitest";
import { blockingFlags, SOFT_REVIEW_FLAGS } from "../src/index.ts";

// The soft/hard flag split is the shared contract between the server send gate
// (apps/server/src/api/queue.ts) and the queue UI's send button
// (apps/web/src/routes/queue.tsx). If they ever disagree, a held draft becomes
// either un-sendable or silently auto-sent, so pin the behavior here.

describe("blockingFlags", () => {
  it("treats stale-event as soft (founder-overridable, not blocking)", () => {
    expect(SOFT_REVIEW_FLAGS).toContain("stale-event");
    expect(blockingFlags(["stale-event"])).toEqual([]);
  });

  it("treats ungrounded as soft: regenerating cannot supply the missing research, the founder judges", () => {
    expect(SOFT_REVIEW_FLAGS).toContain("ungrounded");
    expect(blockingFlags(["ungrounded"])).toEqual([]);
    expect(blockingFlags(["ungrounded", "contacted-elsewhere"])).toEqual([]);
  });

  it("treats commits-terms as soft: the founder is the one who authorises terms (#647)", () => {
    expect(SOFT_REVIEW_FLAGS).toContain("commits-terms");
    expect(blockingFlags(["commits-terms"])).toEqual([]);
    // Still blocked when something genuinely blocking rides along.
    expect(blockingFlags(["commits-terms", "em-dash"])).toEqual(["em-dash"]);
  });

  it("treats title-company-conflict as soft: the hold lives on the row", () => {
    expect(blockingFlags(["title-company-conflict", "em-dash"])).toEqual(["em-dash"]);
  });

  it("treats email-mismatch as soft: the hold lives on the row, so an approved address can send", () => {
    expect(SOFT_REVIEW_FLAGS).toContain("email-mismatch");
    expect(blockingFlags(["email-mismatch"])).toEqual([]);
    expect(blockingFlags(["email-mismatch", "em-dash"])).toEqual(["em-dash"]);
  });

  it("never blocks on live-elsewhere: every send checks again, so it goes once that sequence ends", () => {
    expect(blockingFlags(["live-elsewhere"])).toEqual([]);
    expect(blockingFlags(["live-elsewhere: in a live sequence in workspace 'b' (p)"])).toEqual([]);
    expect(blockingFlags(["live-elsewhere", "em-dash"])).toEqual(["em-dash"]);
  });

  it("keeps lint/dedup flags blocking", () => {
    expect(blockingFlags(["em-dash"])).toEqual(["em-dash"]);
    expect(blockingFlags(["already-contacted", "rule-of-three"])).toEqual([
      "already-contacted",
      "rule-of-three",
    ]);
  });

  it("strips only the soft flags from a mixed set", () => {
    expect(blockingFlags(["stale-event", "body-too-long"])).toEqual(["body-too-long"]);
  });

  it("returns empty for a clean draft", () => {
    expect(blockingFlags([])).toEqual([]);
  });
});
