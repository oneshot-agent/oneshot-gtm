import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CountriesConfig, Ledger } from "@oneshot-gtm/core";

let countriesCfg: CountriesConfig | undefined;
let overrideLedger: Ledger | null = null;
let profileLocation: string | null = "Berlin, Germany";
let companyLocation: string | null = "Austin, Texas, United States";
let enrichProfileLocation: string | null = "London, United Kingdom";
let enrichCompanyCountry: string | null = "United States";

const queueCountries: Array<{ id: number; country: string | null; source: string | null }> = [];
const prospectCountries: Array<{ id: number; country: string | null; source: string | null }> = [];
const statuses: Array<Record<string, unknown>> = [];
const patches: Array<{ id: number; patch: Record<string, unknown> }> = [];

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    loadConfig: () => ({
      ...actual.loadConfig(),
      icpOneLiner: "founders",
      ...(countriesCfg ? { countries: countriesCfg } : {}),
    }),
    getLedger: () => overrideLedger ?? makeLedger(),
    logEvent: () => {},
    enrichProfile: async () => ({
      result: {
        status: "completed",
        cost: 0.005,
        profile: {
          full_name: "Alex Patel",
          title: "CEO",
          location: enrichProfileLocation,
          company_address: enrichCompanyCountry ? { address_country: enrichCompanyCountry } : null,
        },
      },
      receiptId: 101,
    }),
    deepResearchPerson: async () => ({
      result: {
        status: "completed",
        cost: 0.05,
        result: {
          enrichment: {
            bio: "Founder building developer tools.",
            ...(profileLocation ? { location: profileLocation } : {}),
            organizations: [
              {
                name: "Acme Inc",
                title: "Founder & CEO",
                startDate: "Jan 2024",
                endDate_formatted: { is_current: true },
              },
            ],
          },
        },
      },
      receiptId: 102,
    }),
    enrichCompany: async () => ({
      result: {
        status: "completed",
        cost: 0.01,
        company: {
          name: "Acme Inc",
          domain: "acme.example",
          ...(companyLocation ? { location: companyLocation } : {}),
        },
      },
      receiptId: 103,
    }),
  };
});

vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    complete: async () => ({
      content: '{"verdict":"pass","reason":"Founder matches ICP."}',
    }),
  };
});

const { enrichVerifiedContact } = await import("../src/_enrich.ts");
const { applyPersonResearch, applyPersonResearchToProspect, researchPerson } =
  await import("../src/_person-research.ts");

function makeLedger(): Ledger {
  return {
    getCachedEnrichment: () => null,
    setCachedEnrichment: () => {},
    setCachedEnrichmentFailure: () => {},
    countCachedEnrichmentSince: () => 0,
    getProductResearchCache: () => null,
    setProductResearchCache: () => {},
    patchLiveQueuePayload: (input: { id: number; patch: Record<string, unknown> }) => {
      patches.push(input);
      return true;
    },
    setQueueNotes: () => {},
    setQueueStatus: (input: Record<string, unknown>) => {
      statuses.push(input);
    },
    setQueueCountry: (id: number, country: string | null, source: "profile" | "company" | null) => {
      queueCountries.push({ id, country, source });
    },
    setQueuePriority: () => {},
    getProspectById: () => null,
    listPendingQueueAfterId: () => [],
    mergeProspectDossierHalf: () => {},
    setProspectCurrentRole: () => {},
    setProspectCountry: (
      id: number,
      country: string | null,
      source: "profile" | "company" | null,
    ) => {
      prospectCountries.push({ id, country, source });
    },
    setProspectIcpVerdict: () => {},
    updateProspectIdentity: () => true,
  } as unknown as Ledger;
}

beforeEach(() => {
  countriesCfg = undefined;
  overrideLedger = null;
  profileLocation = "Berlin, Germany";
  companyLocation = "Austin, Texas, United States";
  enrichProfileLocation = "London, United Kingdom";
  enrichCompanyCountry = "United States";
  queueCountries.length = 0;
  prospectCountries.length = 0;
  statuses.length = 0;
  patches.length = 0;
});

describe("country extraction from enrich.profile and enrich.company", () => {
  it("enrichVerifiedContact uses person profile location over company address when they differ", async () => {
    const r = await enrichVerifiedContact("alex@acme.example", { playName: "show-hn" });
    expect(r.country).toBe("GB");
    expect(r.countrySource).toBe("profile");

    // When profile location has no country, falls back to company address with source "company".
    enrichProfileLocation = "Houston";
    const fallback = await enrichVerifiedContact("alex2@acme.example", { playName: "show-hn" });
    expect(fallback.country).toBe("US");
    expect(fallback.countrySource).toBe("company");
  });

  it("person research keeps person's profile country over a different company country and saves to queue row", async () => {
    const { dossier } = await researchPerson({
      seed: {
        url: "https://www.linkedin.com/in/klaus-weber",
        email: "klaus@acme.example",
        name: "Klaus Weber",
        company: "Acme Inc",
        title: null,
        domain: "acme.example",
      },
      playName: "show-hn",
      subject: {},
      remainingUsd: 1,
      liveProfile: false,
    });
    expect(dossier.country).toBe("DE");
    expect(dossier.countrySource).toBe("profile");
    expect(dossier.company?.country).toBe("US");

    const out = await applyPersonResearch(
      makeLedger(),
      {
        id: 11,
        play_name: "show-hn",
        status: "pending",
        source: "find:show-hn",
        prospect_id: null,
        payload_json: JSON.stringify({
          name: "Klaus Weber",
          email: "klaus@acme.example",
          company: "Acme Inc",
        }),
        notes: null,
      },
      dossier,
      { rejudge: false, icp: "founders", remainingUsd: 1 },
    );
    expect(out.outcome).toBe("patched");
    expect(queueCountries).toEqual([{ id: 11, country: "DE", source: "profile" }]);
    expect(statuses).toHaveLength(0);
  });

  it("auto-rejects a pending row whose researched country is skipped, but never rejects unknown", async () => {
    countriesCfg = { skip: ["DE"] };
    const { dossier } = await researchPerson({
      seed: {
        url: "https://www.linkedin.com/in/klaus-skip",
        email: "klaus@acme.example",
        name: "Klaus Weber",
        company: "Acme Inc",
        title: null,
        domain: "acme.example",
      },
      playName: "show-hn",
      subject: {},
      remainingUsd: 1,
      liveProfile: false,
    });

    const out = await applyPersonResearch(
      makeLedger(),
      {
        id: 12,
        play_name: "show-hn",
        status: "pending",
        source: "find:show-hn",
        prospect_id: null,
        payload_json: JSON.stringify({
          name: "Klaus Weber",
          email: "klaus@acme.example",
          company: "Acme Inc",
        }),
        notes: null,
      },
      dossier,
      { rejudge: false, icp: "founders", remainingUsd: 1 },
    );
    expect(out.outcome).toBe("rejected");
    expect(statuses[0]?.["status"]).toBe("rejected");
    expect(String(statuses[0]?.["notes"] ?? "")).toContain("auto: country");

    // Unknown country is never rejected.
    statuses.length = 0;
    profileLocation = null;
    companyLocation = null;
    const unknownRes = await researchPerson({
      seed: {
        url: "https://www.linkedin.com/in/unknown-geo",
        email: "sam@acme.de",
        name: "Sam Rivera",
        company: "Acme Inc",
        title: null,
        domain: "acme.example",
      },
      playName: "show-hn",
      subject: {},
      remainingUsd: 1,
      liveProfile: false,
    });
    expect(unknownRes.dossier.country).toBeUndefined();
    const outUnknown = await applyPersonResearch(
      makeLedger(),
      {
        id: 13,
        play_name: "show-hn",
        status: "pending",
        source: "find:show-hn",
        prospect_id: null,
        payload_json: JSON.stringify({
          name: "Sam Rivera",
          email: "sam@acme.de",
          company: "Acme Inc",
        }),
        notes: null,
      },
      unknownRes.dossier,
      { rejudge: false, icp: "founders", remainingUsd: 1 },
    );
    expect(outUnknown.outcome).toBe("patched");
    expect(statuses).toHaveLength(0);
  });

  it("saves country onto existing prospects without stopping running sequences even if country is skipped", async () => {
    countriesCfg = { skip: ["DE"] };
    profileLocation = null;
    companyLocation = "Berlin, Germany";
    const { dossier } = await researchPerson({
      seed: {
        url: "https://www.linkedin.com/in/running-seq",
        email: "anna@acme.example",
        name: "Anna Becker",
        company: "Acme Inc",
        title: null,
        domain: "acme.example",
      },
      playName: "show-hn",
      subject: {},
      remainingUsd: 1,
      liveProfile: false,
    });
    expect(dossier.country).toBe("DE");
    expect(dossier.countrySource).toBe("company");

    const out = await applyPersonResearchToProspect(
      makeLedger(),
      {
        id: 77,
        name: "Anna Becker",
        company: "Acme Inc",
        email: "anna@acme.example",
        source: "find:show-hn",
        source_profile_url: null,
        linkedin_url: "https://www.linkedin.com/in/running-seq",
        dossier_json: null,
      },
      dossier,
      { rejudge: false, icp: "founders", playName: "show-hn" },
    );
    expect(out.outcome).toBe("written");
    expect(prospectCountries).toEqual([{ id: 77, country: "DE", source: "company" }]);
  });

  it("does not save or auto-reject a researched other employer's country when keepRow keeps the row's own company", async () => {
    const { resolveCountryFromPayload } = await import("@oneshot-gtm/shared-types");
    countriesCfg = { skip: ["DE"] };
    const dossier = {
      version: 1 as const,
      status: "complete" as const,
      researchedAt: "2026-10-01T00:00:00.000Z",
      seed: { email: "alex@acme.example", name: "Alex", company: "Acme" },
      currentRole: { title: "Advisor", company: "Other GmbH" },
      organizations: [{ name: "Other GmbH", title: "Advisor", current: true }],
      country: "DE",
      countrySource: "company" as const,
      company: { name: "Other GmbH", location: "Berlin, Germany", country: "DE" },
      costUsd: 0,
      cached: false,
    };

    const out = await applyPersonResearch(
      makeLedger(),
      {
        id: 21,
        play_name: "show-hn",
        status: "pending",
        source: "find:show-hn",
        prospect_id: null,
        payload_json: JSON.stringify({
          name: "Alex",
          email: "alex@acme.example",
          company: "Acme",
        }),
        notes: null,
      },
      dossier,
      { rejudge: false, icp: "founders", remainingUsd: 1 },
    );

    expect(out.outcome).toBe("patched");
    expect(queueCountries).toEqual([]);
    expect(statuses).toEqual([]);
    const patchedPayload = {
      name: "Alex",
      email: "alex@acme.example",
      company: "Acme",
      ...patches[0]!.patch,
    };
    expect(resolveCountryFromPayload(patchedPayload)).toEqual({ country: null, source: null });
  });

  it("checks the retained row country after setQueueCountry and fresh pending status before auto-rejecting", async () => {
    countriesCfg = { skip: ["DE"] };
    const dossier = {
      version: 1 as const,
      status: "complete" as const,
      researchedAt: "2026-10-01T00:00:00.000Z",
      seed: { email: "alex@decorp.example", name: "Alex", company: "DE Corp" },
      currentRole: { title: "Founder", company: "DE Corp" },
      organizations: [{ name: "DE Corp", title: "Founder", current: true }],
      country: "DE",
      countrySource: "company" as const,
      company: { name: "DE Corp", location: "Berlin, Germany", country: "DE" },
      costUsd: 0,
      cached: false,
    };

    // Row retains US/profile in DB column -> DE/company from research must NOT auto-reject it.
    const ledgerWithUsProfile = {
      ...makeLedger(),
      getQueueRow: () => ({ id: 22, status: "pending", country: "US", country_source: "profile" }),
    } as unknown as Ledger;
    const kept = await applyPersonResearch(
      ledgerWithUsProfile,
      {
        id: 22,
        play_name: "show-hn",
        status: "pending",
        source: "find:show-hn",
        prospect_id: null,
        payload_json: JSON.stringify({
          name: "Alex",
          email: "alex@decorp.example",
          company: "DE Corp",
        }),
        notes: null,
      },
      dossier,
      { rejudge: false, icp: "founders", remainingUsd: 1 },
    );
    expect(kept.outcome).toBe("patched");
    expect(statuses).toEqual([]);

    // Row approved concurrently before status write -> must NOT auto-reject even for DE/profile.
    const ledgerApprovedMidFlight = {
      ...makeLedger(),
      getQueueRow: () => ({ id: 23, status: "approved", country: "DE", country_source: "profile" }),
    } as unknown as Ledger;
    const approved = await applyPersonResearch(
      ledgerApprovedMidFlight,
      {
        id: 23,
        play_name: "show-hn",
        status: "pending",
        source: "find:show-hn",
        prospect_id: null,
        payload_json: JSON.stringify({
          name: "Klaus",
          email: "klaus@decorp.example",
          company: "DE Corp",
        }),
        notes: null,
      },
      { ...dossier, countrySource: "profile" as const },
      { rejudge: false, icp: "founders", remainingUsd: 1 },
    );
    expect(approved.outcome).toBe("patched");
    expect(statuses).toEqual([]);
  });

  it("clears stale businessAddress and company country when company changes and new employer has no country", async () => {
    const { resolveCountryFromPayload } = await import("@oneshot-gtm/shared-types");
    const dossier = {
      version: 1 as const,
      status: "complete" as const,
      researchedAt: "2026-10-01T00:00:00.000Z",
      seed: { email: "alex@oldco.example", name: "Alex", company: "OldCo" },
      currentRole: { title: "VP Eng", company: "NewCo" },
      organizations: [
        { name: "NewCo", title: "VP Eng", current: true },
        { name: "OldCo", title: "Director", current: false },
      ],
      costUsd: 0,
      cached: false,
    };

    const payload = {
      name: "Alex",
      email: "alex@oldco.example",
      company: "OldCo",
      businessAddress: { address_country: "DE" },
    };
    const out = await applyPersonResearch(
      makeLedger(),
      {
        id: 24,
        play_name: "show-hn",
        status: "pending",
        source: "find:show-hn",
        prospect_id: null,
        payload_json: JSON.stringify(payload),
        notes: null,
      },
      dossier,
      { rejudge: false, icp: "founders", remainingUsd: 1 },
    );
    expect(out.outcome).toBe("patched");
    expect(queueCountries).toEqual([{ id: 24, country: null, source: null }]);
    expect(patches[0]!.patch["businessAddress"]).toBeNull();
    expect(resolveCountryFromPayload({ ...payload, ...patches[0]!.patch })).toEqual({
      country: null,
      source: null,
    });
  });

  it("breakup-revive passes stored prospect country so skipped prospects are not queued", async () => {
    const { runBreakupReviveFinder } = await import("../src/breakup-revive.ts");
    const enqueuedArgs: Array<Record<string, unknown>> = [];
    overrideLedger = {
      ...makeLedger(),
      listColdProspects: () => [
        {
          id: 50,
          name: "Klaus Cold",
          email: "klaus@acme.example",
          company: "Acme",
          last_event_at: "2026-06-01T00:00:00.000Z",
          linkedin_url: null,
          phone: null,
        },
      ],
      isQueueDuplicate: () => false,
      findProspectByEmail: () => null,
      isEmailPendingInQueue: () => false,
      getProspectById: () => ({
        id: 50,
        icp_verdict_reason: "Founder",
        country: "DE",
        country_source: "profile",
      }),
      enqueueTarget: (args: Record<string, unknown>) => {
        enqueuedArgs.push(args);
        return null;
      },
      setQueueProspectId: () => {},
    } as unknown as Ledger;

    const out = runBreakupReviveFinder({ dryRun: false });
    expect(out.enqueued).toBe(0);
    expect(out.droppedDuplicate).toBe(1);
    expect(enqueuedArgs).toHaveLength(1);
    expect(enqueuedArgs[0]).toMatchObject({
      country: "DE",
      countrySource: "profile",
      payload: expect.objectContaining({ country: "DE", countrySource: "profile" }),
    });
  });
});
