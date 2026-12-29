import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { countryCode, countryOfLocation } from "@oneshot-gtm/shared-types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configDir, countriesOf, currentCountries } from "../src/config.ts";
import { ProspectStore } from "../src/ledger-prospects.ts";
import { Ledger } from "../src/ledger.ts";
import { canInviteOnLinkedIn } from "../src/linkedin-guard.ts";
import { SharedDb } from "../src/shared-db.ts";

let home: string;
let ledger: Ledger;
const config = () => join(configDir(), "config.json");

function countries(lists: { first?: string[]; skip?: string[] }): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(config(), JSON.stringify({ countries: lists }));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "oneshot-countries-"));
  rmSync(config(), { force: true });
  ledger = new Ledger(join(home, "ledger.sqlite"));
});

afterEach(() => {
  ledger.close();
  rmSync(config(), { force: true });
  rmSync(home, { recursive: true, force: true });
});

function add(key: string, extra: Partial<Parameters<Ledger["enqueueTarget"]>[0]> = {}) {
  return ledger.enqueueTarget({
    playName: "show-hn",
    payload: { name: "Ada Low", company: "Acme" },
    dedupeKey: key,
    source: "find:show-hn",
    ...extra,
  });
}
const saved = (id: number | null) => {
  const row = ledger.getQueueRow(id!)!;
  return [row.country, row.country_source];
};

describe("reading a location", () => {
  it.each([
    ["Austin, Texas, United States", "US"],
    ["Austin, TX", "US"],
    ["Washington, D.C.", "US"],
    ["Germany", "DE"],
    ["London, England, U.K.", "GB"],
    ["Istanbul, Türkiye", "TR"],
    // Both a state and a country.
    ["Atlanta, Georgia", null],
    ["San Francisco, CA", null],
    ["Berlin, Germany, DE", null],
    // No comma, and not itself a country.
    ["Holland MI", null],
    ["Lebanon NH", null],
    ["Panama City FL", null],
    ["Houston", null],
    ["Texas", null],
    ["Lives in Paris, works with Japan", null],
    ["Jordan, ON", null],
    ["Remote, in", null],
    ["", null],
    [undefined, null],
  ])("%s is %s", (location, country) => {
    expect(countryOfLocation(location)).toBe(country);
  });

  it("reads an explicit field as a name or a code, and drops what is no country from the config", () => {
    expect(["Germany", "de", "Georgia", "CA"].map(countryCode)).toEqual(["DE", "DE", "GE", "CA"]);
    expect(countriesOf({ countries: { first: ["usa", "DE", "Mars"], skip: "Germany" } })).toEqual({
      first: ["US"],
      skip: ["DE"],
    });
    expect(countriesOf({})).toEqual({ first: [], skip: [] });
  });

  it("keeps the last lists while the config file is half saved", () => {
    countries({ skip: ["DE"] });
    expect(currentCountries().skip).toEqual(["DE"]);
    writeFileSync(config(), '{"countries": {"ski');
    expect(currentCountries().skip).toEqual(["DE"]);
    rmSync(config());
    expect(currentCountries().skip).toEqual([]);
  });
});

describe("the saved country", () => {
  it("keeps the profile's country over the company's, in either order, on the row and prospect", () => {
    const profile = { country: "US", source: "profile" } as const;
    const company = { country: "DE", source: "company" } as const;
    for (const [i, reads] of [
      [profile, company],
      [company, profile],
    ].entries()) {
      const queueId = add(`k${i}`)!;
      const prospectId = ledger.upsertProspect({ email: `p${i}@acme.test`, company: "Acme" });
      ledger.setQueueProspectId(queueId, prospectId);
      for (const read of reads) ledger.saveCountry({ queueId }, read);
      expect(saved(queueId)).toEqual(["US", "profile"]);
      expect(ledger.getProspectById(prospectId)).toMatchObject({
        country: "US",
        country_source: "profile",
      });
    }
  });

  it("reads the row first and the prospect only when the row has none", () => {
    const prospectId = ledger.upsertProspect({ email: "p@acme.test" });
    ledger.saveCountry({ prospectId }, { country: "US", source: "profile" });
    const queueId = add("k")!;
    expect(ledger.savedCountry({ queueId })).toBeNull();
    expect(ledger.savedCountry({ queueId, prospectId })).toBe("US");
    ledger.saveCountry({ queueId }, { country: "DE", source: "company" });
    expect(ledger.savedCountry({ queueId, prospectId })).toBe("DE");
  });

  it("forgets a former company's country on every way a company changes, and keeps the person's", () => {
    const writers: Array<(id: number, company: string) => void> = [
      (id, company) => ledger.updateQueuePayload({ id, payload: { name: "Ada Low", company } }),
      (id, company) => ledger.patchLiveQueuePayload({ id, patch: { company } }),
    ];
    for (const [i, write] of writers.entries()) {
      const fromCompany = add(`c${i}`)!;
      ledger.saveCountry({ queueId: fromCompany }, { country: "DE", source: "company" });
      write(fromCompany, "ACME");
      expect(saved(fromCompany)).toEqual(["DE", "company"]);
      write(fromCompany, "Globex");
      expect(saved(fromCompany)).toEqual([null, null]);

      const fromProfile = add(`p${i}`)!;
      ledger.saveCountry({ queueId: fromProfile }, { country: "DE", source: "profile" });
      write(fromProfile, "Globex");
      expect(saved(fromProfile)).toEqual(["DE", "profile"]);
    }
    const prospectId = ledger.upsertProspect({ email: "p@acme.test", company: "Acme" });
    ledger.saveCountry({ prospectId }, { country: "DE", source: "company" });
    ledger.setProspectCurrentRole(prospectId, { company: "Globex" });
    expect(ledger.savedCountry({ prospectId })).toBeNull();
  });

  describe("when a known company is removed", () => {
    type Who = { queueId: number; prospectId: number };
    const setCompany = ({ prospectId }: Who, company: string | null) => {
      const db = new Database(join(home, "ledger.sqlite"));
      const unused = { get: () => null, set: () => {}, getMetadata: () => null };
      new ProspectStore(db, unused).setSharedIdentityField(prospectId, "company", company);
      db.close();
    };
    const replace = ({ queueId }: Who, payload: object) =>
      ledger.updateQueuePayload({ id: queueId, payload: { name: "Ada Low", ...payload } });
    const patch = ({ queueId }: Who, company: string | null) =>
      ledger.patchLiveQueuePayload({ id: queueId, patch: { company } });

    it.each<[string, (who: Who) => void]>([
      ["the payload replaced with null", (who) => replace(who, { company: null })],
      ["the payload replaced without the key", (who) => replace(who, {})],
      ["the payload replaced with ''", (who) => replace(who, { company: "" })],
      ["the payload patched with null", (who) => patch(who, null)],
      ["the payload patched with ''", (who) => patch(who, "")],
      ["the prospect set to null", (who) => setCompany(who, null)],
      ["the prospect set to ''", (who) => setCompany(who, "")],
    ])("forgets its country on the row and prospect, and keeps the person's: %s", (_, remove) => {
      for (const source of ["company", "profile"] as const) {
        const queueId = add(source)!;
        const email = `${source}@acme.test`;
        const prospectId = ledger.upsertProspect({ email, company: "Acme" });
        ledger.setQueueProspectId(queueId, prospectId);
        ledger.saveCountry({ queueId }, { country: "DE", source });
        remove({ queueId, prospectId });
        const kept = source === "profile" ? "DE" : null;
        expect(saved(queueId)).toEqual([kept, kept && source]);
        expect(ledger.savedCountry({ prospectId })).toBe(kept);
        expect(ledger.savedCountry({ queueId, prospectId })).toBe(kept);
      }
    });
  });

  it.each([{}, { company: null }, { company: "" }])(
    "keeps the country when a missing company is filled in: %j",
    (company) => {
      const payload = { address_country: "Germany", ...company };
      const queueId = add("k", { payload, found: true })!;
      ledger.patchLiveQueuePayload({ id: queueId, patch: { company: "Acme" } });
      expect(saved(queueId)).toEqual(["DE", "company"]);
    },
  );

  it("leaves rows from before the migration unknown", () => {
    const path = join(home, "old.sqlite");
    new Ledger(path).close();
    const db = new Database(path);
    db.exec(`
      DROP TRIGGER queue_company_country; DROP TRIGGER prospect_company_country;
      ALTER TABLE target_queue DROP COLUMN country; ALTER TABLE target_queue DROP COLUMN country_source;
      ALTER TABLE prospects DROP COLUMN country; ALTER TABLE prospects DROP COLUMN country_source;
      PRAGMA user_version = 73;
      INSERT INTO target_queue(play_name, payload_json, dedupe_key, source)
        VALUES('show-hn', '{"personResearch":{"location":"Berlin, Germany"}}', 'k', 'find:x');
    `);
    db.close();
    const upgraded = new Ledger(path);
    expect(upgraded.getQueueRow(1)?.country).toBeNull();
    upgraded.saveCountry({ queueId: 1 }, { country: "DE", source: "profile" });
    expect(upgraded.savedCountry({ queueId: 1 })).toBe("DE");
    upgraded.close();
  });
});

describe("a finder's row", () => {
  it("saves the country the row states, and does not queue or record a skipped one", () => {
    countries({ skip: ["DE"] });
    expect(saved(add("us", { found: true, payload: { country: "United States" } }))).toEqual([
      "US",
      "profile",
    ]);
    const researched = { personResearch: { location: "Paris, France" }, address_country: "US" };
    expect(saved(add("fr", { found: true, payload: researched }))).toEqual(["FR", "profile"]);
    expect(saved(add("none", { found: true, payload: { email: "a@b.de" } }))).toEqual([null, null]);

    expect(add("de", { found: true, payload: { address_country: "Germany" } })).toBeNull();
    expect(ledger.isQueueDuplicate("show-hn", "de")).toBe(false);
    // A row the founder adds or moves is theirs; it states nothing until it is researched.
    expect(saved(add("own", { payload: { address_country: "Germany" } }))).toEqual([null, null]);
  });
});

describe("the queue order of LinkedIn requests", () => {
  const claim = (limit: number, shares?: Array<{ audience: string; share: number }>) =>
    ledger
      .dequeueApproved({ playName: "show-hn", limit, ...(shares ? { shares } : {}) })
      .map((r) => r.dedupe_key);

  beforeEach(() => {
    const rows = [
      ["unknown", "linkedin", null],
      ["mail", "email", "US"],
      ["fr", "linkedin", "FR"],
      ["us-old", "linkedin", "US"],
      ["us-new", "linkedin", null],
    ] as const;
    for (const [key, channel, country] of rows) {
      const id = add(key, { channel, initialStatus: "approved" })!;
      if (country) ledger.saveCountry({ queueId: id }, { country, source: "profile" });
      if (key !== "us-new") continue;
      const prospectId = ledger.upsertProspect({ email: "n@acme.test" });
      ledger.saveCountry({ prospectId }, { country: "US", source: "profile" });
      ledger.setQueueProspectId(id, prospectId);
    }
  });

  it("is the oldest first with no countries set", () => {
    expect(claim(5)).toEqual(["unknown", "mail", "fr", "us-old", "us-new"]);
  });

  it("puts first countries ahead, then others, then unknown, and leaves email in place", () => {
    countries({ first: ["US"] });
    expect(claim(2)).toEqual(["us-old", "mail"]);
    expect(claim(5)).toEqual(["us-new", "fr", "unknown"]);
  });

  it("orders within an audience when shares are set", () => {
    countries({ first: ["US"] });
    expect(claim(5, [{ audience: "x", share: 1 }])[0]).toBe("us-old");
  });
});

it("refuses a LinkedIn request on the row's own saved country, and names it", () => {
  countries({ skip: ["DE"] });
  const shared = new SharedDb(join(home, "shared.sqlite"));
  const prospectId = ledger.upsertProspect({ email: "ada@acme.test", company: "Acme" });
  ledger.saveCountry({ prospectId }, { country: "DE", source: "profile" });
  const invite = (queueId?: number, friend?: boolean) =>
    canInviteOnLinkedIn(
      {
        prospectId,
        name: "Ada Low",
        linkedinUrl: "https://www.linkedin.com/in/ada-low",
        ...(queueId ? { queueId } : {}),
        ...(friend ? { friend } : {}),
      },
      { ledger, shared, inbox: { hasConversationWith: () => false } },
    );
  expect(invite()).toMatchObject({
    ok: false,
    reason: "skipped-country",
    detail: expect.stringContaining("Germany"),
  });
  const queueId = add("k")!;
  ledger.saveCountry({ queueId }, { country: "US", source: "company" });
  expect(invite(queueId)).toEqual({ ok: true });
  countries({ skip: ["US"] });
  expect(invite(queueId)).toMatchObject({ detail: expect.stringContaining("United States") });
  shared.close();
});
