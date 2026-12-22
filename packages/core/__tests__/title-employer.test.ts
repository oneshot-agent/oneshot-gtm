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
    "CFO at Cedar Craft (former)",
    "CFO at Cedar Craft [retired]",
    "CFO at Cedar Craft (part-time) (until 2024)",
    "Reach me at jo@cedar.example",
  ])("finds no employer in %s", (title) => {
    expect(titleEmployers(title)).toEqual([]);
  });
});

it("reads a long hostile title in linear time", () => {
  const fill = 200_000;
  for (const title of [" ", ",", " .", " at", "@ ", "("].map((s) => s.repeat(fill)))
    for (const hostile of [`CFO at Cedar${title}x`, `CFO${title}at Cedar`]) {
      const start = performance.now();
      titleEmployers(hostile);
      titleCompanyKey(hostile, "Lumo");
      expect(performance.now() - start).toBeLessThan(1500);
    }
});

describe("titleCompanyConflict", () => {
  it.each([
    ["Controller at Cedar Craft", "Lumo"],
    ["Controller at Cedar Craft", "LUMO™, Inc."],
    // Only generic words shared.
    ["VP of Finance at Granite Credit Union", "Meadow Financial Credit Union"],
    ["Controller at Halvor Heating, Cooling & Plumbing", "Crate Machinery Group"],
    // One script, another name.
    ["CFO at Берёза", "Кедр"],
    ["CFO at Cedar Craft (part-time)", "Lumo"],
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
    ["CFO at Кедр", "株式会社ルモ"],
    ["CFO at Кедр", "Lumo"],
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

  const person = (over: object, researched?: string) => ({
    title: payload.title,
    company: "Lumo",
    email: payload.email,
    dossier_json: researched
      ? JSON.stringify({ person: { researchedAt: researched }, product: null })
      : null,
    ...over,
  });

  it("follows a row corrected before it was sent, over a prospect stored earlier", () => {
    expect(titleCompanyHold({ ...payload, title: "Controller" }, person({}))).toBeNull();
    const moved = { ...payload, company: "Cedar Craft", email: "jo@cedar.example" };
    expect(titleCompanyHold(moved, person({}))).toBeNull();
    // Research on the row beats an older read of the prospect.
    const row = {
      ...payload,
      title: "Controller",
      personResearch: { researchedAt: "2026-11-02T00:00:00Z" },
    };
    expect(titleCompanyHold(row, person({}, "2026-10-01T00:00:00Z"))).toBeNull();
  });

  it("follows later research on the prospect, and drops the former company's names", () => {
    const row = {
      ...payload,
      company: "Cedar Craft",
      companyDomain: "cedarcraft.example",
      email: "jo@cedarcraft.example",
      personResearch: { researchedAt: "2026-10-01T00:00:00Z" },
    };
    const moved = person({ email: row.email }, "2026-11-02T00:00:00Z");
    expect(titleCompanyHold(row, moved)).toMatchObject({
      employer: "Cedar Craft",
      company: "Lumo",
    });
    // Still at the row's company, whose domain names the title's employer.
    const same = { ...row, company: "Lumo, Inc." };
    expect(titleCompanyHold(same, moved)).toBeNull();
    expect(titleCompanyHold(payload, person({ title: "CFO" }, "2026-11-02T00:00:00Z"))).toBeNull();
  });

  it("counts the prospect's address only for the prospect's own company", () => {
    const row = { title: "Controller at Cedar Craft", company: "Lumo" };
    const former = person({ company: "Cedar Craft", email: "jo@cedarcraft.example" });
    expect(titleCompanyHold(row, former)).toMatchObject({ company: "Lumo" });
    // The same address does say who Lumo is when the prospect is at Lumo.
    expect(titleCompanyHold(row, { ...former, company: "Lumo" })).toBeNull();
    // The row's own domain counts whatever the prospect's company says.
    const domain = { ...row, companyDomain: "cedarcraft.example" };
    expect(titleCompanyHold(domain, former)).toBeNull();
  });

  it("judges a cadence's prospect with the approval its row carries", () => {
    expect(titleCompanyHold(null, person({}))).not.toBeNull();
    const key = titleCompanyKey(payload.title, "Lumo");
    expect(titleCompanyHold({ titleCompanyApproved: key }, person({}))).toBeNull();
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
    // Whatever whitespace the parser takes, the filter takes.
    const tab = add("Controller\tat\tCedar Craft", "d").id;
    const nbsp = add("Controller at\u00a0Cedar Craft", "e").id;
    expect(titleCompanyHold({ title: "CFO\tat\tCedar Craft", company: "Lumo" })).not.toBeNull();
    const held = ledger.listQueue({ show: { show: "held", noOfferPlays: [] } }).map((r) => r.id);
    expect(held.toSorted((a, b) => a - b)).toEqual([email, linkedin, tab, nbsp]);
  });
});
