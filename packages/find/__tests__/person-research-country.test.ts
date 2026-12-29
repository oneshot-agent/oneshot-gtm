import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CountriesConfig, Ledger } from "@oneshot-gtm/core";

let countriesCfg: CountriesConfig | undefined;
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
    getLedger: () => makeLedger(),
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
});
