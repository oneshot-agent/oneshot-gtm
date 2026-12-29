import { describe, expect, it, vi } from "vitest";
import type { CountriesConfig, OneShotConfig } from "@oneshot-gtm/core";
import { mergeSetupConfig, publicCfg, SetupValidationError } from "../src/api/setup.ts";

let countriesCfg: CountriesConfig | undefined;
let rows: Array<Record<string, unknown>> = [];

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    loadConfig: () => ({
      ...actual.loadConfig(),
      ...(countriesCfg ? { countries: countriesCfg } : {}),
    }),
    getLedger: () => ({
      findProspectByEmail: () => null,
      getTrigger: () => null,
      listQueue: () => rows,
      getQueueRowsByIds: (ids: number[]) =>
        new Map(rows.filter((r) => ids.includes(r["id"] as number)).map((r) => [r["id"], r])),
      countQueue: () => rows.length,
      queueCountsByPlay: () => ({}),
      queueCounts: () => ({ pending: rows.length, approved: 0, rejected: 0, sent: 0, expired: 0 }),
      approvedCountsByPlay: () => ({}),
      queueIdsWithPendingMoves: () => new Set<number>(),
      countPendingOfferSkips: () => 0,
      queueRevision: () => 1,
    }),
  };
});

const { listQueueRoute } = await import("../src/api/queue.ts");

const BASE_CFG: OneShotConfig = {
  walletMode: "cdp",
  llmProvider: "openrouter",
  llmModel: "anthropic/claude-sonnet-5.5",
  telemetryEnabled: false,
  founderName: "Jane",
  founderEmail: "jane@acme.dev",
  productOneLiner: "x",
  productDomain: "acme.dev",
  sendingDomain: "mail.acme.dev",
  emailProvider: "oneshot",
  emailIdentities: null,
  icpOneLiner: "y",
  cadenceOverrides: null,
  queueReviewOrder: "newest",
  founderCredentials: null,
  productPortfolio: null,
  partners: null,
  founderAdmission: null,
  productBrief: null,
  mobileSignature: false,
  timezone: "UTC",
  clientId: null,
  slackWebhookUrl: null,
  dailySpendCeilingUsd: null,
  calendarIdentityId: null,
  calendarId: "primary",
};

describe("setup countries validation and persistence", () => {
  it("normalizes country names/codes into canonical ISO-2 lists and exposes them in publicCfg", () => {
    const next = mergeSetupConfig(
      BASE_CFG,
      {
        countries: {
          first: ["United States", "uk", "US"],
          skip: ["Germany", "de"],
        },
      },
      BASE_CFG.emailIdentities,
    );
    expect(next.countries).toEqual({ first: ["US", "GB"], skip: ["DE"] });
    expect(publicCfg(next).countries).toEqual({ first: ["US", "GB"], skip: ["DE"] });
  });

  it("normalizes hand-edited country names and lone strings in publicCfg and mergeSetupConfig", () => {
    const handEdited = {
      ...BASE_CFG,
      countries: {
        first: ["United States"],
        skip: "India",
      },
    } as unknown as OneShotConfig;
    expect(publicCfg(handEdited).countries).toEqual({ first: ["US"], skip: ["IN"] });

    // Editing first to add India must detect overlap against hand-edited lone-string skip.
    expect(() =>
      mergeSetupConfig(
        handEdited,
        { countries: { first: ["US", "IN"] } },
        BASE_CFG.emailIdentities,
      ),
    ).toThrow(SetupValidationError);
  });

  it("rejects unknown country names and overlap between first and skip", () => {
    expect(() =>
      mergeSetupConfig(BASE_CFG, { countries: { first: ["Atlantis"] } }, BASE_CFG.emailIdentities),
    ).toThrow(SetupValidationError);

    expect(() =>
      mergeSetupConfig(
        BASE_CFG,
        { countries: { first: ["US"], skip: ["United States"] } },
        BASE_CFG.emailIdentities,
      ),
    ).toThrow(SetupValidationError);
  });

  it("clears countries when both lists are emptied", () => {
    const withCountries = mergeSetupConfig(
      BASE_CFG,
      {
        countries: { first: ["US"], skip: ["DE"] },
      },
      BASE_CFG.emailIdentities,
    );
    const cleared = mergeSetupConfig(
      withCountries,
      { countries: { first: [], skip: [] } },
      BASE_CFG.emailIdentities,
    );
    expect(cleared.countries).toBeUndefined();
  });
});

describe("queue row view — country display and skipped-country hold", () => {
  it("returns country + source, null for unknown, and skipped-country hold only for skipped rows", async () => {
    countriesCfg = { skip: ["DE"] };
    rows = [
      {
        id: 1,
        play_name: "show-hn",
        status: "pending",
        channel: "email",
        found_at: "2026-10-01 00:00:00",
        dedupe_key: "k1",
        source: "find:show-hn",
        notes: null,
        country: "DE",
        country_source: "profile",
        payload_json: JSON.stringify({ name: "Klaus", email: "klaus@acme.example" }),
      },
      {
        id: 2,
        play_name: "show-hn",
        status: "pending",
        channel: "email",
        found_at: "2026-10-01 00:00:01",
        dedupe_key: "k2",
        source: "find:show-hn",
        notes: null,
        country: null,
        country_source: null,
        payload_json: JSON.stringify({ name: "Sam", email: "sam@acme.de" }),
      },
    ];
    const res = listQueueRoute(new Request("http://x/api/queue"));
    const data = (await res.json()) as {
      rows: Array<{
        id: number;
        country: string | null;
        countrySource: string | null;
        sendHold?: { code: string } | null;
      }>;
    };
    const r1 = data.rows.find((r) => r.id === 1);
    const r2 = data.rows.find((r) => r.id === 2);
    expect(r1?.country).toBe("DE");
    expect(r1?.countrySource).toBe("profile");
    expect(r1?.sendHold?.code).toBe("skipped-country");
    expect(r2?.country).toBeNull();
    expect(r2?.countrySource).toBeNull();
    expect(r2?.sendHold).toBeNull();
  });
});
