import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  audienceIdOf,
  audiencesOf,
  configForAudience,
  configForTarget,
  parseAudiences,
} from "../src/audiences.ts";
import { loadConfig, saveConfig } from "../src/config.ts";
import { Ledger } from "../src/ledger.ts";
import { resolveTriggerOverlay } from "../src/trigger-overlay.ts";

const offer = (id: string) => ({
  id,
  name: id,
  problem: "Invoices wait on a missing purchase order",
  question: "Which invoices are stuck?",
  work: "Chase each one until it is paid",
  verify: "Every invoice is paid or written off",
});
const cfg = {
  icpOneLiner: "Anyone",
  offers: [offer("small-firms"), offer("finance-teams")],
  audiences: [
    {
      id: "no-finance",
      name: "No finance team",
      who: "Owners of small firms",
      firm: { without: ["Finance Manager"] },
      offerId: "small-firms",
    },
    {
      id: "finance",
      name: "Finance team",
      who: "Finance leads",
      jobTitles: ["Finance Manager"],
      firm: { with: ["Finance Manager"] },
      offerId: "finance-teams",
      angles: "For a finance lead: the chasing is the slow part.",
      share: 2,
    },
  ],
};

describe("audiences in config", () => {
  it("reads the entries in order", () => {
    expect(audiencesOf(cfg)).toEqual(cfg.audiences);
    expect(audiencesOf({})).toEqual([]);
    expect(audiencesOf({ audiences: "no" })).toEqual([]);
  });

  it.each([
    [{ id: "Bad Id", who: "x" }, "an id is lowercase"],
    [{ id: "a" }, "a needs who"],
    [{ id: "a", who: "x", offerId: "gone" }, "no named offer gone"],
    [{ id: "a", who: "x", firm: { with: ["A"], without: ["B"] } }, "not both"],
    [{ id: "a", who: "x", firm: { with: ["A", "B", "C", "D", "E"] } }, "at most 4 job titles"],
    [{ id: "a", who: "x", firm: { titles: ["A"] } }, "firm needs titles"],
    [{ id: "a", who: "x", firm: { with: [] } }, "firm needs titles"],
    [{ id: "a", who: "x", share: 0 }, "share is a number above 0"],
    [{ id: "a", who: "x", share: "2" }, "share is a number above 0"],
    [{ id: "a", who: "x", angles: 3 }, "angles must be text"],
    ["a", "each entry is an audience"],
  ])("leaves out %j", (entry, why) => {
    const { audiences, errors } = parseAudiences({ ...cfg, audiences: [entry] });
    expect(audiences).toEqual([]);
    expect(errors[0]).toContain(why);
  });

  it("keeps the first of two with one id", () => {
    const twice = { ...cfg, audiences: [cfg.audiences[0], { ...cfg.audiences[0], who: "Other" }] };
    expect(audiencesOf(twice).map((a) => a.who)).toEqual(["Owners of small firms"]);
    expect(parseAudiences(twice).errors[0]).toContain("used twice");
  });
});

describe("configForAudience", () => {
  it("gives an audience its own ICP and offer, and applying it again changes nothing", () => {
    const own = configForAudience(cfg, "finance");
    expect(own.icpOneLiner).toBe("Finance leads");
    expect(own.offers.map((o) => o.id)).toEqual(["finance-teams"]);
    expect(configForAudience(own, "finance")).toEqual(own);
  });

  it("is the same object for no audience, or one that is gone", () => {
    expect(configForAudience(cfg, null)).toBe(cfg);
    expect(configForAudience(cfg, "gone")).toBe(cfg);
    expect(configForTarget(cfg, { name: "A" })).toBe(cfg);
    expect(configForTarget(cfg, null)).toBe(cfg);
  });

  it("keeps every offer for an audience that names none", () => {
    const open = { ...cfg, audiences: [{ id: "a", name: "a", who: "Buyers" }] };
    expect(configForAudience(open, "a").offers).toHaveLength(2);
  });

  it("reads the audience a target carries", () => {
    expect(audienceIdOf({ audience: "finance" })).toBe("finance");
    expect(audienceIdOf({ audience: 3 })).toBeNull();
    expect(audienceIdOf([])).toBeNull();
  });
});

const trigger = () => ({ config_json: JSON.stringify({ yourEdge: "The finder's angle" }) });

describe("audience angles", () => {
  const before = loadConfig();
  afterEach(() => saveConfig(before));

  it("replace the finder's for that audience's rows only", () => {
    saveConfig({ ...before, offers: cfg.offers, audiences: cfg.audiences });
    const edge = (audience?: string) =>
      resolveTriggerOverlay(
        { yourEdge: "old", ...(audience ? { audience } : {}) },
        "find:list-page:x",
        trigger,
      )["yourEdge"];
    expect(edge("finance")).toBe("For a finance lead: the chasing is the slow part.");
    expect(edge("no-finance")).toBe("The finder's angle");
    expect(edge()).toBe("The finder's angle");
  });

  it.each([
    [{ yourEdge: "x", yourClaim: "" }, "yourEdge"],
    [{ yourEdge: "", yourClaim: "x" }, "yourClaim"],
    [{}, "yourEdge"],
  ])("go where the draft reads them (%j)", (config, field) => {
    saveConfig({ ...before, offers: cfg.offers, audiences: cfg.audiences });
    const resolved = resolveTriggerOverlay({ audience: "finance" }, "find:list-page:x", () => ({
      config_json: JSON.stringify(config),
    }));
    expect(resolved[field]).toBe("For a finance lead: the chasing is the slow part.");
  });
});

describe("sharing out the day's first messages", () => {
  let dbPath: string;
  let ledger: Ledger;
  beforeEach(() => {
    dbPath = join(
      tmpdir(),
      `audiences-${process.pid}-${Math.random().toString(36).slice(2)}.sqlite`,
    );
    ledger = new Ledger(dbPath);
  });
  afterEach(() => {
    ledger.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
  });

  const PLAY = "design-partner-loi";
  const add = (key: string, audience?: string): number => {
    const id = ledger.enqueueTarget({
      playName: PLAY,
      payload: { name: key, ...(audience ? { audience } : {}) },
      dedupeKey: key,
      source: "test",
    })!;
    ledger.setQueueStatus({ id, status: "approved" });
    return id;
  };
  const groups = (rows: Array<{ payload_json: string }>) =>
    rows.map((r) => audienceIdOf(JSON.parse(r.payload_json)) ?? "-").join("");
  const equal = [
    { audience: "a", share: 1 },
    { audience: "b", share: 1 },
  ];
  const fill = (order: string) =>
    [...order].forEach((c, i) => add(`${c}${i}`, c === "-" ? undefined : c));

  it("takes the oldest first without shares, whatever the audience", () => {
    fill("aaab");
    expect(groups(ledger.dequeueApproved({ playName: PLAY, limit: 4 }))).toBe("aaab");
  });

  it("alternates equal shares, oldest first in each", () => {
    fill("aaaabbbb");
    const rows = ledger.dequeueApproved({ playName: PLAY, limit: 6, shares: equal });
    expect(groups(rows)).toBe("ababab");
    expect(
      rows.map((r) => JSON.parse(r.payload_json).name).filter((n: string) => n[0] === "a"),
    ).toEqual(["a0", "a1", "a2"]);
  });

  it("gives twice the places to twice the share", () => {
    fill("aaaaaabbbbbb");
    const rows = ledger.dequeueApproved({
      playName: PLAY,
      limit: 6,
      shares: [
        { audience: "a", share: 1 },
        { audience: "b", share: 2 },
      ],
    });
    expect(groups(rows).replaceAll("a", "")).toBe("bbbb");
  });

  it("counts today's sends, and leaves an empty audience's places to the others", () => {
    const sent = add("a-sent", "a");
    ledger.setQueueStatus({ id: sent, status: "sent" });
    fill("abbb");
    const rows = ledger.dequeueApproved({ playName: PLAY, limit: 9, shares: equal });
    expect(groups(rows)).toBe("babb");
  });

  it("still counts a message whose row was rejected after it went out", () => {
    const sent = add("a-sent", "a");
    ledger.setQueueStatus({ id: sent, status: "sent" });
    ledger.setQueueStatus({ id: sent, status: "rejected" });
    fill("ab");
    expect(groups(ledger.dequeueApproved({ playName: PLAY, limit: 1, shares: equal }))).toBe("b");
  });

  it("counts the rows another drain holds", () => {
    fill("aabb");
    expect(groups(ledger.dequeueApproved({ playName: PLAY, limit: 1, shares: equal }))).toBe("a");
    expect(groups(ledger.dequeueApproved({ playName: PLAY, limit: 1, shares: equal }))).toBe("b");
    expect(groups(ledger.dequeueApproved({ playName: PLAY, limit: 9, shares: equal }))).toBe("ab");
  });

  it("treats rows in no listed audience as one group of weight 1", () => {
    fill("aaa---");
    add("gone", "removed");
    const rows = ledger.dequeueApproved({ playName: PLAY, limit: 4, shares: equal });
    expect(groups(rows)).toBe("a-a-");
    expect(groups(ledger.dequeueApproved({ playName: PLAY, limit: 9, shares: equal }))).toBe(
      "a-removed",
    );
  });

  it("reads a company's rows under its own key and any audience's, and no other company's", () => {
    add("list-page:acme.example");
    add("list-page:acme.example@b", "b");
    add("list-page:acme.example.other");
    add("list-page:acme.exampleA");
    const found = ledger.companyQueueRows([PLAY], "list-page:acme.example");
    expect(found.map((r) => [r.audience, r.own])).toEqual([
      [null, 1],
      ["b", 0],
    ]);
    expect(ledger.companyQueueRows(["show-hn"], "list-page:acme.example")).toEqual([]);
    const id = add("list-page:beta.example", "a");
    const taken = () => ledger.companyQueueRows([PLAY], "list-page:beta.example")[0]!.taken;
    ledger.setQueueStatus({ id, status: "rejected" });
    expect(taken()).toBe(0);
    (ledger as unknown as { db: { exec(sql: string): void } }).db.exec(
      `INSERT INTO queue_moves(move_id, queue_id, state, started_at) VALUES ('m', ${id}, 'pending', '2026-12-01T00:00:00Z')`,
    );
    expect(taken()).toBe(1);
  });

  it("reads a prospect's audience from the row they came from", () => {
    const prospectId = ledger.upsertProspect({ name: "P", email: "p@acme.example", source: "t" });
    expect(ledger.prospectAudience(prospectId)).toBeNull();
    const id = add("p", "b");
    ledger.setQueueProspectId(id, prospectId);
    expect(ledger.prospectAudience(prospectId)).toBe("b");
    ledger.setQueueStatus({ id, status: "sent" });
    expect(ledger.prospectAudience(prospectId)).toBe("b");
    // Another play's later row is another conversation, and a sent row rejected since still counts.
    const other = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { audience: "a" },
      dedupeKey: "other",
      source: "test",
    })!;
    ledger.setQueueProspectId(other, prospectId);
    ledger.setQueueStatus({ id, status: "rejected" });
    expect(ledger.prospectAudience(prospectId)).toBe("b");
    expect(ledger.prospectAudience(prospectId, "show-hn")).toBe("a");
    expect(ledger.prospectAudience(prospectId, "job-change")).toBeNull();
  });
});
