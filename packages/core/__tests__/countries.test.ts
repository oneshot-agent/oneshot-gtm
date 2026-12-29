import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  countryDisplayName,
  countryFromLocation,
  countrySortRank,
  mergeCountry,
  parseCountryEntry,
  prioritizeCountrySlots,
  resolveCountryFromPayload,
  resolveCountryFromRecord,
} from "@oneshot-gtm/shared-types";
import { configDir, countriesOf, currentCountries, isCountrySkipped } from "../src/config.ts";
import { Ledger } from "../src/ledger.ts";
import { LinkedInInboxStore, linkedInHasConversationWith } from "../src/linkedin-inbox.ts";
import { canInviteOnLinkedIn } from "../src/linkedin-guard.ts";
import { SharedDb } from "../src/shared-db.ts";

let home: string;
const configFile = () => join(configDir(), "config.json");

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "oneshot-countries-"));
  rmSync(configFile(), { force: true });
});

afterEach(() => {
  rmSync(configFile(), { force: true });
  rmSync(home, { recursive: true, force: true });
});

function writeWorkspaceConfig(cfg: Record<string, unknown>): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(configFile(), JSON.stringify(cfg));
}

describe("country parsing and free-text location extraction", () => {
  it("parses whole country names, ISO-2 codes and curated aliases", () => {
    expect(parseCountryEntry("US")).toBe("US");
    expect(parseCountryEntry("United States")).toBe("US");
    expect(parseCountryEntry("usa")).toBe("US");
    expect(parseCountryEntry("UK")).toBe("GB");
    expect(parseCountryEntry("United Kingdom")).toBe("GB");
    expect(parseCountryEntry("Germany")).toBe("DE");
    expect(parseCountryEntry("Türkiye")).toBe("TR");
    expect(parseCountryEntry("Vanuatu")).toBe("VU");
    expect(parseCountryEntry("Zimbabwe")).toBe("ZW");
    expect(parseCountryEntry("NH")).toBeNull();
    expect(parseCountryEntry("RH")).toBeNull();
    expect(parseCountryEntry("DY")).toBeNull();
    expect(parseCountryEntry("HV")).toBeNull();
    expect(parseCountryEntry("VD")).toBeNull();
    expect(parseCountryEntry("unknown")).toBeNull();
    expect(parseCountryEntry("Not A Country")).toBeNull();
    expect(countryDisplayName("US")).toBe("United States");
    expect(countryDisplayName(null)).toBe("unknown");
  });

  it("extracts whole country names from free text and never matches substrings or state codes", () => {
    expect(countryFromLocation("Austin, Texas, United States")).toBe("US");
    expect(countryFromLocation("London, United Kingdom")).toBe("GB");
    expect(countryFromLocation("London, UK")).toBe("GB");
    expect(countryFromLocation("Berlin, Germany")).toBe("DE");
    expect(countryFromLocation("Toronto, Ontario, Canada")).toBe("CA");
    expect(countryFromLocation("San Francisco, CA, USA")).toBe("US");
    expect(countryFromLocation("Remote - France")).toBe("FR");

    // Never match substrings inside city or region names (US inside Houston/Austin/Belarus).
    expect(countryFromLocation("Houston")).toBeNull();
    expect(countryFromLocation("Houston, Texas")).toBeNull();
    expect(countryFromLocation("Austin")).toBeNull();
    expect(countryFromLocation("Belarus")).toBe("BY");
    expect(countryFromLocation("Indiana")).toBeNull();

    // Never misread US state codes or subnational names as foreign countries.
    expect(countryFromLocation("San Francisco, CA")).toBeNull();
    expect(countryFromLocation("Wilmington, DE")).toBeNull();
    expect(countryFromLocation("Indianapolis, IN")).toBeNull();
    expect(countryFromLocation("Albuquerque, New Mexico")).toBeNull();
    expect(countryFromLocation("Newark, New Jersey")).toBeNull();
    expect(countryFromLocation("Sydney, New South Wales")).toBeNull();
    expect(countryFromLocation("Vancouver, British Columbia")).toBeNull();

    // US cities/states that share names with foreign countries never resolve to those countries.
    expect(countryFromLocation("Atlanta, Georgia")).toBeNull();
    expect(countryFromLocation("Savannah, Georgia")).toBeNull();
    expect(countryFromLocation("123 Peachtree St, Atlanta, Georgia 30301")).toBeNull();
    expect(countryFromLocation("Lebanon, New Hampshire")).toBeNull();
    expect(countryFromLocation("Holland, Michigan")).toBeNull();
    expect(countryFromLocation("Panama City, Florida")).toBeNull();
    expect(countryFromLocation("123 Main St, Holland, MI")).toBeNull();
    expect(countryFromLocation("123 Main St, Holland, MI 49423")).toBeNull();
    expect(countryFromLocation("Panama City Florida")).toBeNull();
    // Genuine country matches still resolve.
    expect(countryFromLocation("Tbilisi, Georgia")).toBe("GE");
    expect(countryFromLocation("Georgia")).toBe("GE");
    expect(countryFromLocation("Atlanta, Georgia, United States")).toBe("US");
    expect(countryFromLocation("Amsterdam, Holland")).toBe("NL");
    expect(countryFromLocation("Beirut, Lebanon")).toBe("LB");
    expect(countryFromLocation("Panama City, Panama")).toBe("PA");
  });

  it("resolves top-level address_country from CSV import payloads", () => {
    expect(
      resolveCountryFromPayload({
        name: "Hans",
        email: "hans@acme.example",
        address_country: "Germany",
      }),
    ).toEqual({ country: "DE", source: "company" });
    expect(
      resolveCountryFromPayload({
        name: "Alex",
        email: "alex@acme.example",
        location: "Atlanta, Georgia",
        companyLocation: "Atlanta, Georgia, United States",
      }),
    ).toEqual({ country: "US", source: "company" });
  });

  it("never guesses a country from a name, language, or email domain ending", () => {
    const resolved = resolveCountryFromPayload({
      name: "Hans Müller",
      email: ["hans", "firma.de"].join("@"),
      company: "Firma GmbH",
      companyDomain: "firma.co.uk",
      language: "de",
    });
    expect(resolved).toEqual({ country: null, source: null });
  });

  it("uses person profile location before company location, even when they differ", () => {
    const diff = resolveCountryFromRecord({
      profileLocation: "Berlin, Germany",
      companyLocation: "Austin, Texas, United States",
    });
    expect(diff).toEqual({ country: "DE", source: "profile" });

    const fallback = resolveCountryFromRecord({
      profileLocation: "Houston",
      companyLocation: "Austin, Texas, United States",
    });
    expect(fallback).toEqual({ country: "US", source: "company" });

    const kept = mergeCountry(
      { country: "DE", source: "profile" },
      { country: "US", source: "company" },
      { companyChanged: true },
    );
    expect(kept).toEqual({ country: "DE", source: "profile" });
  });
});

describe("countries config and sort rank", () => {
  it("defaults to empty lists and never skips unknown", () => {
    expect(countriesOf({})).toEqual({ first: [], skip: [] });
    expect(currentCountries()).toEqual({ first: [], skip: [] });
    expect(isCountrySkipped(null, { first: ["US"], skip: ["DE"] })).toBe(false);
    expect(isCountrySkipped("DE", { first: ["US"], skip: ["DE"] })).toBe(true);
    expect(isCountrySkipped("US", { first: ["US"], skip: ["DE"] })).toBe(false);
  });

  it("ranks first countries 0, other known countries 1, and unknown 2 — or 0 for all when unset", () => {
    expect(countrySortRank("US", [])).toBe(0);
    expect(countrySortRank("DE", [])).toBe(0);
    expect(countrySortRank(null, [])).toBe(0);

    expect(countrySortRank("US", ["US", "GB"])).toBe(0);
    expect(countrySortRank("DE", ["US", "GB"])).toBe(1);
    expect(countrySortRank(null, ["US", "GB"])).toBe(2);
  });

  it("prioritizeCountrySlots orders interleaved prioritized slots transitively and keeps other slots fixed", () => {
    const items = [
      { id: "inv-unknown", isInvite: true, country: null, dueAt: "2000-01-01T00:00:00.000Z" },
      { id: "email-fr", isInvite: false, country: "FR", dueAt: "2000-01-02T00:00:00.000Z" },
      { id: "inv-us-new", isInvite: true, country: "US", dueAt: "2000-01-04T00:00:00.000Z" },
      { id: "email-de", isInvite: false, country: "DE", dueAt: "2000-01-01T12:00:00.000Z" },
      { id: "inv-us-null", isInvite: true, country: "US", dueAt: null },
      { id: "inv-us-old", isInvite: true, country: "US", dueAt: "2000-01-03T00:00:00.000Z" },
    ];
    const opts = {
      isPrioritized: (x: (typeof items)[number]) => x.isInvite,
      countryOf: (x: (typeof items)[number]) => x.country,
      dueAtOf: (x: (typeof items)[number]) => x.dueAt,
    };

    expect(prioritizeCountrySlots(items, [], opts).map((x) => x.id)).toEqual(
      items.map((x) => x.id),
    );
    expect(prioritizeCountrySlots(items, ["US"], opts).map((x) => x.id)).toEqual([
      "inv-us-old",
      "email-fr",
      "inv-us-new",
      "email-de",
      "inv-us-null",
      "inv-unknown",
    ]);
  });
});

describe("ledger country persistence, skip and LinkedIn ordering", () => {
  let ledger: Ledger;

  beforeEach(() => {
    ledger = new Ledger(join(home, "ledger.sqlite"));
  });

  afterEach(() => {
    ledger.close();
  });

  it("saves country and source on queue rows, skips skipped countries, and keeps unknown", () => {
    writeWorkspaceConfig({ countries: { skip: ["DE"] } });

    const skipped = ledger.enqueueTarget({
      playName: "show-hn",
      dedupeKey: "k-de",
      source: "find:show-hn",
      payload: {
        name: "Klaus Weber",
        email: "klaus@acme.example",
        location: "Berlin, Germany",
      },
    });
    expect(skipped).toBeNull();
    // Skipped person leaves a dedupe auto-reject row so finders do not re-research them on every run.
    expect(ledger.isQueueDuplicate("show-hn", "k-de")).toBe(true);
    const rejectedRows = ledger.listQueue({ playName: "show-hn", status: "rejected" });
    expect(rejectedRows).toHaveLength(1);
    expect(rejectedRows[0]?.dedupe_key).toBe("k-de");
    expect(rejectedRows[0]?.decision).toBe("auto_reject");
    expect(rejectedRows[0]?.country).toBe("DE");
    expect(rejectedRows[0]?.notes).toContain("auto: country");
    expect(ledger.listQueue({ playName: "show-hn", status: "pending" })).toHaveLength(0);

    const unknownId = ledger.enqueueTarget({
      playName: "show-hn",
      dedupeKey: "k-unknown",
      source: "find:show-hn",
      payload: {
        name: "Sam Rivera",
        email: "sam@acme.de",
        location: "Houston",
      },
    });
    expect(unknownId).not.toBeNull();
    const unknownRow = ledger.getQueueRow(unknownId!);
    expect(unknownRow?.country).toBeNull();
    expect(unknownRow?.country_source).toBeNull();

    // Person in GB at a US company saves GB with source "profile".
    const diffId = ledger.enqueueTarget({
      playName: "show-hn",
      dedupeKey: "k-gb",
      source: "find:show-hn",
      payload: {
        name: "Alex Patel",
        email: "alex@usco.example",
        location: "London, United Kingdom",
        companyLocation: "Austin, Texas, United States",
      },
    });
    const diffRow = ledger.getQueueRow(diffId!);
    expect(diffRow?.country).toBe("GB");
    expect(diffRow?.country_source).toBe("profile");

    // Unknown profile location falls back to company country with source "company".
    const coId = ledger.enqueueTarget({
      playName: "show-hn",
      dedupeKey: "k-co",
      source: "find:show-hn",
      payload: {
        name: "Jamie Cho",
        email: "jamie@usco.example",
        companyLocation: "Austin, Texas, United States",
      },
    });
    const coRow = ledger.getQueueRow(coId!);
    expect(coRow?.country).toBe("US");
    expect(coRow?.country_source).toBe("company");
  });

  it("orders approved LinkedIn queue rows by first countries (oldest first), other known, then unknown last — unchanged when unset", () => {
    const addLinkedIn = (key: string, country: string | null) => {
      const id = ledger.enqueueTarget({
        playName: "repo-interest",
        dedupeKey: key,
        source: "find:github-stars",
        channel: "linkedin",
        payload: { name: `Person ${key}` },
        ...(country ? { country, countrySource: "profile" as const } : {}),
      });
      if (id == null) throw new Error(`enqueue failed for ${key}`);
      ledger.setQueueStatus({ id, status: "approved" });
      return id;
    };

    const idUnknown = addLinkedIn("1-unknown", null);
    const idFr = addLinkedIn("2-fr", "FR");
    const idUsOld = addLinkedIn("3-us-old", "US");
    const idGb = addLinkedIn("4-gb", "GB");
    const idUsNew = addLinkedIn("5-us-new", "US");

    // With no countries set, dequeue order is unchanged (pure FIFO).
    const plain = ledger.dequeueApproved({ playName: "repo-interest", limit: 10 });
    expect(plain.map((r) => r.id)).toEqual([idUnknown, idFr, idUsOld, idGb, idUsNew]);

    // Configure first: ["US", "GB"] on a fresh set of LinkedIn rows.
    const addLinkedIn2 = (key: string, country: string | null) => {
      const id = ledger.enqueueTarget({
        playName: "show-hn",
        dedupeKey: key,
        source: "find:show-hn",
        channel: "linkedin",
        payload: { name: `Person ${key}` },
        ...(country ? { country, countrySource: "profile" as const } : {}),
      });
      if (id == null) throw new Error(`enqueue failed for ${key}`);
      ledger.setQueueStatus({ id, status: "approved" });
      return id;
    };
    const pUnknown = addLinkedIn2("p1-unknown", null);
    const pFr = addLinkedIn2("p2-fr", "FR");
    const pUsOld = addLinkedIn2("p3-us-old", "US");
    const pGb = addLinkedIn2("p4-gb", "GB");
    const pUsNew = addLinkedIn2("p5-us-new", "US");

    writeWorkspaceConfig({ countries: { first: ["US", "GB"] } });

    const prioritized = ledger.dequeueApproved({ playName: "show-hn", limit: 10 });
    expect(prioritized.map((r) => r.id)).toEqual([pUsOld, pGb, pUsNew, pFr, pUnknown]);
  });

  it("keeps listActiveCadences and listAllCadences due-date order unchanged when first countries are set, while returning prospect country", () => {
    const enroll = (email: string, country: string | null, dueAt: string) => {
      const pid = ledger.upsertProspect({
        name: email,
        email,
        country,
        country_source: country ? "profile" : null,
      });
      ledger.enrollCadence({ prospectId: pid, playName: "show-hn", nextDueAt: dueAt });
      return pid;
    };

    const pUnknown = enroll("u@x.example", null, "2026-10-01 00:00:00");
    const pDe = enroll("de@x.example", "DE", "2026-10-02 00:00:00");
    const pUsOld = enroll("us1@x.example", "US", "2026-10-03 00:00:00");
    const pUsNew = enroll("us2@x.example", "US", "2026-10-04 00:00:00");

    // Empty countries config: pure next_due_at ASC.
    expect(ledger.listActiveCadences().map((c) => c.prospect_id)).toEqual([
      pUnknown,
      pDe,
      pUsOld,
      pUsNew,
    ]);

    // Configuring countries.first does not reorder running non-request cadences globally.
    writeWorkspaceConfig({ countries: { first: ["US"] } });
    const active = ledger.listActiveCadences();
    expect(active.map((c) => c.prospect_id)).toEqual([pUnknown, pDe, pUsOld, pUsNew]);
    expect(active.map((c) => [c.prospect_country, c.prospect_country_source])).toEqual([
      [null, null],
      ["DE", "profile"],
      ["US", "profile"],
      ["US", "profile"],
    ]);
    expect(ledger.listAllCadences().map((c) => c.prospect_id)).toEqual([
      pUnknown,
      pDe,
      pUsOld,
      pUsNew,
    ]);
  });

  it("persists prospect country with profile-over-company precedence", () => {
    const pid = ledger.upsertProspect({
      name: "Dana Lee",
      email: "dana@acme.example",
      country: "US",
      country_source: "company",
    });
    expect(ledger.getProspectById(pid)?.country).toBe("US");
    expect(ledger.getProspectById(pid)?.country_source).toBe("company");

    // Profile country overrides company country.
    ledger.setProspectCountry(pid, "GB", "profile");
    expect(ledger.getProspectById(pid)?.country).toBe("GB");
    expect(ledger.getProspectById(pid)?.country_source).toBe("profile");

    // Later company update never overwrites a profile-sourced country.
    ledger.setProspectCountry(pid, "CA", "company");
    expect(ledger.getProspectById(pid)?.country).toBe("GB");
    expect(ledger.getProspectById(pid)?.country_source).toBe("profile");
  });

  it("keeps country columns consistent when updateQueuePayload replaces a payload", () => {
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      dedupeKey: "k-replace",
      source: "find:show-hn",
      payload: { name: "Klaus", email: "klaus@acme.example", location: "Berlin, Germany" },
    })!;
    expect(ledger.getQueueRow(id)?.country).toBe("DE");
    expect(ledger.getQueueRow(id)?.country_source).toBe("profile");

    ledger.updateQueuePayload({
      id,
      payload: {
        name: "Alex",
        email: "alex@acme.example",
        companyLocation: "Austin, Texas, United States",
      },
    });
    expect(ledger.getQueueRow(id)?.country).toBe("US");
    expect(ledger.getQueueRow(id)?.country_source).toBe("company");

    ledger.updateQueuePayload({
      id,
      payload: { name: "Sam", email: "sam@acme.example" },
    });
    expect(ledger.getQueueRow(id)?.country).toBeNull();
    expect(ledger.getQueueRow(id)?.country_source).toBeNull();
  });

  it("backfills pre-migration target_queue and prospects country columns and ranks them by countries.first", () => {
    const legacyPath = join(home, "legacy-v73.sqlite");
    const seeded = new Ledger(legacyPath);
    const qUnknown = seeded.enqueueTarget({
      playName: "show-hn",
      dedupeKey: "leg-unknown",
      source: "find:show-hn",
      channel: "linkedin",
      payload: { name: "No Geo" },
    })!;
    const qFr = seeded.enqueueTarget({
      playName: "show-hn",
      dedupeKey: "leg-fr",
      source: "find:show-hn",
      channel: "linkedin",
      payload: { name: "Claire", location: "Paris, France" },
    })!;
    const qUs = seeded.enqueueTarget({
      playName: "show-hn",
      dedupeKey: "leg-us",
      source: "find:show-hn",
      channel: "linkedin",
      payload: { name: "Alex", companyLocation: "Austin, Texas, United States" },
    })!;
    seeded.setQueueStatus({ id: qUnknown, status: "approved" });
    seeded.setQueueStatus({ id: qFr, status: "approved" });
    seeded.setQueueStatus({ id: qUs, status: "approved" });
    const pid = seeded.upsertProspect({
      name: "Anna",
      email: "anna@acme.example",
      dossier_json: JSON.stringify({ person: { location: "Berlin, Germany" } }),
    });
    seeded.close();

    // Simulate a pre-migration-74 database by clearing country columns and rolling user_version back to 73.
    const raw = new Database(legacyPath);
    raw.exec("UPDATE target_queue SET country = NULL, country_source = NULL");
    raw.exec("UPDATE prospects SET country = NULL, country_source = NULL");
    raw.exec("PRAGMA user_version = 73");
    raw.close();

    writeWorkspaceConfig({ countries: { first: ["US"] } });
    const upgraded = new Ledger(legacyPath);
    try {
      expect(upgraded.getQueueRow(qFr)?.country).toBe("FR");
      expect(upgraded.getQueueRow(qFr)?.country_source).toBe("profile");
      expect(upgraded.getQueueRow(qUs)?.country).toBe("US");
      expect(upgraded.getQueueRow(qUs)?.country_source).toBe("company");
      expect(upgraded.getProspectById(pid)?.country).toBe("DE");
      expect(upgraded.getProspectById(pid)?.country_source).toBe("profile");

      const dequeued = upgraded.dequeueApproved({ playName: "show-hn", limit: 10 });
      expect(dequeued.map((r) => r.id)).toEqual([qUs, qFr, qUnknown]);
    } finally {
      upgraded.close();
    }
  });

  it("includes skipped-country email (pass verdict) and unflagged LinkedIn rows in the held filter SQL", () => {
    const liDe = ledger.enqueueTarget({
      playName: "show-hn",
      dedupeKey: "held-li-de",
      source: "find:show-hn",
      channel: "linkedin",
      payload: { name: "Klaus", linkedinUrl: "https://www.linkedin.com/in/klaus-held" },
      country: "DE",
      countrySource: "profile",
    })!;
    const emailDe = ledger.enqueueTarget({
      playName: "show-hn",
      dedupeKey: "held-email-de",
      source: "find:show-hn",
      channel: "email",
      payload: { name: "Anna", email: "anna@acme.example", icpVerdict: "pass" },
      country: "DE",
      countrySource: "profile",
    })!;
    const emailUs = ledger.enqueueTarget({
      playName: "show-hn",
      dedupeKey: "clean-email-us",
      source: "find:show-hn",
      channel: "email",
      payload: { name: "Alex", email: "alex@acme.example", icpVerdict: "pass" },
      country: "US",
      countrySource: "profile",
    })!;

    writeWorkspaceConfig({ countries: { skip: ["DE"] } });
    const held = ledger.listQueue({ show: { show: "held", noOfferPlays: [] } });
    const heldIds = held.map((r) => r.id);
    expect(heldIds).toContain(liDe);
    expect(heldIds).toContain(emailDe);
    expect(heldIds).not.toContain(emailUs);
  });

  it("does not starve non-first LinkedIn rows behind newer email rows in a mixed-channel play", () => {
    const addRow = (key: string, channel: "email" | "linkedin", country: string | null) => {
      const id = ledger.enqueueTarget({
        playName: "mixed-play",
        dedupeKey: key,
        source: "find:mixed",
        channel,
        payload:
          channel === "email"
            ? { name: key, email: `${key}@acme.example` }
            : { name: key, linkedinUrl: `https://www.linkedin.com/in/${key}` },
        ...(country ? { country, countrySource: "profile" as const } : {}),
      })!;
      ledger.setQueueStatus({ id, status: "approved" });
      return id;
    };

    const liFr = addRow("1-li-fr", "linkedin", "FR");
    const email1 = addRow("2-email", "email", "US");
    const email2 = addRow("3-email", "email", "US");
    const email3 = addRow("4-email", "email", "US");
    const liUs = addRow("5-li-us", "linkedin", "US");

    writeWorkspaceConfig({ countries: { first: ["US"] } });
    const batch = ledger.dequeueApproved({ playName: "mixed-play", limit: 3 });
    // Slot 0 was LinkedIn (filled by US LinkedIn), slots 1-2 stay the oldest emails.
    expect(batch.map((r) => r.id)).toEqual([liUs, email1, email2]);
    // Next drain still claims the older FR LinkedIn row ahead of the newer remaining email.
    const rest = ledger.dequeueApproved({ playName: "mixed-play", limit: 3 });
    expect(rest.map((r) => r.id)).toEqual([liFr, email3]);
  });
});

describe("LinkedIn invite guard — country skip", () => {
  it("refuses skipped countries, allows unknown, and leaves empty config unchanged", () => {
    const ledger = new Ledger(join(home, "guard-ledger.sqlite"));
    const shared = new SharedDb(join(home, "shared.sqlite"));
    const inboxStore = new LinkedInInboxStore(join(home, "inbox.sqlite"));
    try {
      const base = {
        name: "Dana Lee",
        company: "Acme",
        email: "dana@acme.example",
        linkedinUrl: "https://www.linkedin.com/in/dana-lee",
      };
      const stores = {
        ledger,
        shared,
        inbox: {
          hasConversationWith: (url: string) => linkedInHasConversationWith(url, inboxStore),
        },
      };

      // Empty config: allowed.
      expect(canInviteOnLinkedIn({ ...base, country: "DE" }, stores)).toEqual({ ok: true });

      // Configure skip: ["DE"].
      writeWorkspaceConfig({ countries: { skip: ["DE"] } });

      const skipped = canInviteOnLinkedIn({ ...base, country: "DE" }, stores);
      expect(skipped.ok).toBe(false);
      if (!skipped.ok) expect(skipped.reason).toBe("skipped-country");

      // Unknown is never skipped.
      expect(canInviteOnLinkedIn({ ...base, country: null }, stores)).toEqual({ ok: true });

      // Non-skipped country is allowed.
      expect(canInviteOnLinkedIn({ ...base, country: "US" }, stores)).toEqual({ ok: true });

      // Profile country takes precedence over company country in both directions.
      const pidDeProfile = ledger.upsertProspect({
        name: "Klaus Profile",
        email: "klaus-prof@acme.example",
        linkedin_url: "https://www.linkedin.com/in/klaus-prof",
        country: "DE",
        country_source: "profile",
      });
      const deProfileVsUsCo = canInviteOnLinkedIn(
        {
          prospectId: pidDeProfile,
          name: "Klaus Profile",
          company: "Acme US",
          email: "klaus-prof@acme.example",
          linkedinUrl: "https://www.linkedin.com/in/klaus-prof",
          country: "US",
          countrySource: "company",
        },
        stores,
      );
      expect(deProfileVsUsCo.ok).toBe(false);
      if (!deProfileVsUsCo.ok) expect(deProfileVsUsCo.reason).toBe("skipped-country");

      const pidUsProfile = ledger.upsertProspect({
        name: "Alex Profile",
        email: "alex-prof@acme.example",
        linkedin_url: "https://www.linkedin.com/in/alex-prof",
        country: "US",
        country_source: "profile",
      });
      expect(
        canInviteOnLinkedIn(
          {
            prospectId: pidUsProfile,
            name: "Alex Profile",
            company: "Acme DE",
            email: "alex-prof@acme.example",
            linkedinUrl: "https://www.linkedin.com/in/alex-prof",
            country: "DE",
            countrySource: "company",
          },
          stores,
        ),
      ).toEqual({ ok: true });
    } finally {
      inboxStore.close();
      shared.close();
      ledger.close();
    }
  });
});
