import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger.ts";
import {
  titleCompanyConflict,
  titleCompanyHold,
  titleCompanyKey,
  titleEmployers,
  withoutTitleConflictNote,
} from "../src/title-employer.ts";

describe("titleEmployers", () => {
  it.each([
    ["Controller at Cedar Craft", ["Cedar Craft"]],
    ["CFO @ Cedar Craft", ["Cedar Craft"]],
    ["CFO @Cedar Craft | We make chairs at scale", ["Cedar Craft"]],
    ["Controller at Halvor Heating, Cooling & Plumbing", ["Halvor Heating, Cooling & Plumbing"]],
    ["CFO at the Cedar Trust (part-time)", ["Cedar Trust"]],
    ["COO at Lumo · Partner at Cedar Craft", ["Lumo", "Cedar Craft"]],
    ["Member of Technical Staff at Cedar Craft", ["Cedar Craft"]],
  ])("reads %s", (title, names) => {
    expect(titleEmployers(title)).toEqual(names);
  });

  it.each([
    "VP of Finance",
    "",
    null,
    "Attorney at Law",
    "Head of AI at scale",
    "Founder at Stealth Startup",
    "Board member at Cedar Craft",
    "Advisor at Cedar Craft",
    "Formerly CFO at Cedar Craft",
    "Reach me at jo@cedar.example",
  ])("finds no employer in %s", (title) => {
    expect(titleEmployers(title)).toEqual([]);
  });
});

describe("titleCompanyConflict", () => {
  it.each([
    ["Controller at Cedar Craft", "Lumo"],
    ["Controller at Cedar Craft", "LUMO™, Inc."],
    // Only generic words shared.
    ["VP of Finance at Granite Credit Union", "Meadow Financial Credit Union"],
    ["Controller at Halvor Heating, Cooling & Plumbing", "Crate Machinery Group"],
    ["VP of Finance at QRS", "National Survey Services"],
  ])("%s conflicts with %s", (title, company) => {
    expect(titleCompanyConflict(title, company)?.company).toBe(company);
  });

  it.each([
    ["VP of Finance", "Lumo"],
    ["VP of Finance at Lumo", "Lumo"],
    ["VP of Finance at Lumo® | Lighting every home at Night", "Lumo, LLC"],
    ["VP of Finance at LUMO™", "Lumo"],
    ["VP of Finance at Lumo GmbH", "Lumo Corp."],
    ["VP of Finance at Lumo Studios", "Lumo"],
    // Acronyms, either way round.
    ["VP of Finance at SVTECU", "Spring Valley Transit Employees Credit Union"],
    ["VP of Finance at NSS", "National Survey Services"],
    ["VP of Finance at National Survey Services", "NSS"],
    // Joined words, and CU for credit union.
    ["VP of Finance at Coastal Prairie CU", "Coastalprairie Credit Union"],
    ["VP of Finance at CPCU", "Coastalprairie Credit Union"],
    ["VP of Finance at Müller & Sohn", "Muller and Sohn"],
    // The company is in the title elsewhere.
    ["CFO, Lumo | Partner at Cedar Craft", "Lumo"],
    ["CFO at Cedar Craft (a Lumo company)", "Lumo"],
    // Another script, or no company to compare.
    ["CFO at Cedar Craft", "株式会社ルモ"],
    ["CFO at Cedar Craft", "Self-employed"],
    ["CFO at Cedar Craft", ""],
    ["CFO at Cedar Craft", null],
  ])("%s does not conflict with %s", (title, company) => {
    expect(titleCompanyConflict(title, company)).toBeNull();
  });

  it("knows the company by its domain too, but not by a personal mailbox", () => {
    const title = "CFO at Cedar Craft";
    expect(titleCompanyConflict(title, "Orchard Group", ["jo@cedarcraft.example"])).toBeNull();
    expect(titleCompanyConflict(title, "Orchard Group", ["https://www.orchard.example"])).toEqual({
      employer: "Cedar Craft",
      company: "Orchard Group",
    });
    expect(titleCompanyConflict("CFO at Gmail Craft", "Orchard", ["jo@gmail.com"])).not.toBeNull();
  });
});

describe("titleCompanyHold", () => {
  const payload = { title: "Controller at Cedar Craft", company: "Lumo", email: "jo@lumo.example" };

  it("holds until the exact pair is approved, and again when either changes", () => {
    const hold = titleCompanyHold(payload);
    expect(hold).toMatchObject({ employer: "Cedar Craft", company: "Lumo" });
    const approved = { ...payload, titleCompanyApproved: hold!.key };
    expect(titleCompanyHold(approved)).toBeNull();
    expect(titleCompanyHold({ ...approved, title: "CFO at Birch Mills" })).not.toBeNull();
    expect(titleCompanyHold({ ...payload, title: "Controller" })).toBeNull();
    expect(titleCompanyHold(null)).toBeNull();
  });

  it("judges a cadence's prospect with the approval its row carries", () => {
    const person = { title: payload.title, company: "Lumo", email: payload.email };
    expect(titleCompanyHold(null, person)).not.toBeNull();
    const key = titleCompanyKey(payload.title, "Lumo");
    expect(titleCompanyHold({ titleCompanyApproved: key }, person)).toBeNull();
    expect(titleCompanyHold(payload, { ...person, title: "Controller" })).toBeNull();
  });
});

describe("enqueueTarget", () => {
  let ledger: Ledger;
  beforeEach(() => {
    ledger = new Ledger(":memory:");
  });
  afterEach(() => ledger.close());
  const add = (title: string, dedupeKey: string, over: object = {}) =>
    ledger.getQueueRow(
      ledger.enqueueTarget({
        playName: "local-business",
        payload: { title, company: "Lumo", email: `${dedupeKey}@lumo.example`, icpVerdict: "pass" },
        dedupeKey,
        source: "find:x",
        notes: "Lumo — 3 locations",
        ...over,
      })!,
    )!;

  it("queues a conflicting row for review with both employers in its note", () => {
    const row = add("Controller at Cedar Craft", "a");
    expect(row.status).toBe("pending");
    expect(row.notes).toBe(
      "Lumo — 3 locations\ncheck employer: the title names Cedar Craft, but the company is Lumo",
    );
    // The line is the founder's, never a draft's.
    expect(withoutTitleConflictNote(row.notes!)).toBe("Lumo — 3 locations");
    expect(add("Controller at Lumo", "b").notes).toBe("Lumo — 3 locations");
    const dropped = add("CFO at Cedar Craft", "c", { initialStatus: "rejected" });
    expect(dropped.notes).toBe("Lumo — 3 locations");
  });

  it("lists it under held, on LinkedIn too", () => {
    const email = add("Controller at Cedar Craft", "a").id;
    const linkedin = add("Controller at Cedar Craft", "b", { channel: "linkedin" }).id;
    add("Controller", "c");
    const held = ledger.listQueue({ show: { show: "held", noOfferPlays: [] } }).map((r) => r.id);
    expect(held.toSorted((a, b) => a - b)).toEqual([email, linkedin]);
  });
});
