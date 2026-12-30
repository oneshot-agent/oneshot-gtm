import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ledger as LedgerType, OneShotConfig } from "@oneshot-gtm/core";
import type { CadencesResult } from "@oneshot-gtm/shared-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let ledger: LedgerType;
let home: string;
let priorConfig: string | null;

vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  isDraining: () => false,
  getLedger: () => ledger,
}));
vi.mock("../src/telemetry.ts", () => ({ reportServerExecution: () => {} }));

const {
  _resetConfigCacheForTests,
  configDir,
  KNOWN_CONNECTION_VIA,
  Ledger,
  loadConfig,
  saveConfig,
} = await import("@oneshot-gtm/core");
const { listCadences } = await import("../src/api/cadences.ts");
const { mergeSetupConfig, publicCfg, SetupValidationError } = await import("../src/api/setup.ts");
const { sendDraftRoute, toView } = await import("../src/api/queue.ts");
const { enrollInCadence, queueDraftConfigKey } = await import("@oneshot-gtm/plays");

const configPath = () => join(configDir(), "config.json");

beforeEach(() => {
  priorConfig = existsSync(configPath()) ? readFileSync(configPath(), "utf8") : null;
  home = mkdtempSync(join(tmpdir(), "oneshot-setup-countries-"));
  ledger = new Ledger(join(home, "ledger.sqlite"));
});
afterEach(() => {
  ledger.close();
  if (priorConfig === null) rmSync(configPath(), { force: true });
  else writeFileSync(configPath(), priorConfig);
  _resetConfigCacheForTests();
  rmSync(home, { recursive: true, force: true });
});

describe("the two country lists", () => {
  const base = loadConfig();
  const merge = (countries: unknown, current: OneShotConfig = base) =>
    mergeSetupConfig(current, { countries } as never, null).countries;

  it("stores names and codes as codes, one list at a time, and drops them when both are empty", () => {
    const first = merge({ first: ["United States", "gb", "US"] });
    expect(first).toEqual({ first: ["US", "GB"], skip: [] });
    const both = merge({ skip: ["Germany"] }, { ...base, countries: first });
    expect(both).toEqual({ first: ["US", "GB"], skip: ["DE"] });
    expect(merge(undefined, { ...base, countries: both })).toEqual(both);
    expect(merge({ first: [], skip: null }, { ...base, countries: both })).toBeUndefined();
    expect(merge(null, { ...base, countries: both })).toBeUndefined();
  });

  it.each([
    ["Germany", "must be an object"],
    [["US"], "must be an object"],
    [42, "must be an object"],
    [{ first: ["Atlantis"] }, "Atlantis"],
    [{ skip: "Germany" }, "must be a list"],
    [{ first: ["DE"], skip: ["Germany"] }, "both country lists"],
  ])("refuses %j", (countries, message) => {
    expect(() => merge(countries)).toThrow(SetupValidationError);
    expect(() => merge(countries)).toThrow(message);
  });

  it("shows a hand-edited config as codes", () => {
    const edited = { ...base, countries: { first: ["usa"], skip: "Germany" } } as never;
    expect(publicCfg(edited).countries).toEqual({ first: ["US"], skip: ["DE"] });
    expect(publicCfg(base)).not.toHaveProperty("countries");
  });
});

describe("a queue row", () => {
  it("shows the country the send check uses, and the refusal names that one", async () => {
    saveConfig({
      ...loadConfig(),
      founderName: "Founder",
      productOneLiner: "x",
      countries: { skip: ["DE", "US"] },
    });
    const email = "jo@acme.example";
    const prospectId = ledger.upsertProspect({ email, name: "Jo Low" });
    ledger.saveCountry({ prospectId }, { country: "DE", source: "profile" });
    const add = (dedupeKey: string) =>
      ledger.enqueueTarget({
        playName: "show-hn",
        payload: { email, name: "Jo Low" },
        dedupeKey,
        source: "manual",
        initialStatus: "approved",
      })!;
    const country = (rowId: number) => toView(ledger.getQueueRow(rowId)!).country;
    const linked = add("linked");
    expect(country(linked)).toBeNull();
    ledger.setQueueProspectId(linked, prospectId);
    expect(country(linked)).toBe("DE");
    const id = add("jo");
    ledger.saveCountry({ queueId: id }, { country: "US", source: "company" });
    expect(country(id)).toBe("US");

    const draft = {
      subject: "Hello",
      body: "A reviewed draft",
      flags: [],
      sent: false,
      receiptIds: [],
      dryRun: true,
      configKey: queueDraftConfigKey("show-hn", "email"),
    };
    ledger.setQueueDraft({ id, draft } as never);
    const res = await sendDraftRoute(
      new Request(`http://localhost/api/queue/${id}/send-draft`, { method: "POST" }),
      { id: String(id) },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Send held: United States is on this workspace's list of skipped countries.",
      held: true,
      reason: "skipped-country",
    });
    const row = ledger.getQueueRow(id)!;
    expect(row.status).toBe("pending");
    expect(JSON.parse(row.last_draft_json!).flags).toEqual([
      "skipped-country: United States is on this workspace's list of skipped countries",
    ]);
  });
});

describe("listCadences country order", () => {
  it("orders active LinkedIn invites by countries.first and keeps direct-mail overrides in place", async () => {
    saveConfig({
      ...loadConfig(),
      linkedinContinuation: true,
      countries: { first: ["US"] },
    });
    const playName = "repo-interest";
    const addDue = (slug: string, country: string | null, day: number) => {
      const prospectId = ledger.upsertProspect({
        name: slug,
        email: `${slug}@acme.example`,
        company: "Acme",
        linkedin_url: `https://www.linkedin.com/in/${slug}-test`,
      });
      if (country) ledger.saveCountry({ prospectId }, { country, source: "profile" });
      ledger.recordSequenceEvent({
        prospectId,
        playName,
        stepIndex: 0,
        channel: "email",
        status: "sent",
        metadata: { subject: "Intro", body: "Body." },
      });
      enrollInCadence({ prospectId, playName });
      ledger.advanceCadence({
        prospectId,
        playName,
        newStep: 1,
        nextDueAt: `2000-01-0${day}T00:00:00.000Z`,
      });
      return prospectId;
    };

    const fr = addDue("fr-invite", "FR", 1);
    const mail = addDue("mail-override", "FR", 2);
    const us = addDue("us-invite", "US", 3);
    const mailCadence = ledger.getCadence(mail, playName)!;
    ledger.saveDirectMail({
      id: "dm-1",
      prospectId: mail,
      playName,
      enrollment: mailCadence.enrolled_at,
      stepIndex: 2,
      kind: "letter",
      status: "draft",
      body: "Hello by mail",
      to: {
        name: "mail-override",
        addressLine1: "1 Main St",
        city: "Austin",
        state: "TX",
        zip: "78701",
      },
      createdAt: "2000-01-02T00:00:00.000Z",
      updatedAt: "2000-01-02T00:00:00.000Z",
    } as never);

    const res = listCadences(new Request("http://localhost/api/cadences"));
    const body = (await res.json()) as CadencesResult;
    expect(body.cadences.map((c) => c.prospectId)).toEqual([us, mail, fr]);
    const mailView = body.cadences.find((c) => c.prospectId === mail)!;
    expect(mailView.nextStepChannel).toBe("direct_mail");
    expect(mailView.inviteCountryRank).toBeUndefined();
  });

  it("ranks voided-connection replacement steps alongside continuation invites", async () => {
    saveConfig({
      ...loadConfig(),
      linkedinContinuation: true,
      countries: { first: ["US"] },
    });
    const playName = "repo-interest";
    const frReplacement = ledger.upsertProspect({
      name: "fr-replacement",
      email: "fr-replacement@acme.example",
      company: "Acme",
      linkedin_url: "https://www.linkedin.com/in/fr-replacement",
    });
    ledger.saveCountry({ prospectId: frReplacement }, { country: "FR", source: "profile" });
    ledger.recordLinkedInInviteEvent({
      prospectId: frReplacement,
      playName,
      stepIndex: 0,
      status: "sent",
      metadata: { via: KNOWN_CONNECTION_VIA, inviteStatus: "already_connected" },
    });
    ledger.recordLinkedInInviteEvent({
      prospectId: frReplacement,
      playName,
      stepIndex: 0,
      status: "withdrawn",
      metadata: { reason: "not-connected" },
    });
    enrollInCadence({ prospectId: frReplacement, playName, channel: "linkedin" });
    ledger.advanceCadence({
      prospectId: frReplacement,
      playName,
      newStep: 0,
      nextDueAt: "2000-01-01T00:00:00.000Z",
    });

    const usInvite = ledger.upsertProspect({
      name: "us-invite",
      email: "us-invite@acme.example",
      company: "Acme",
      linkedin_url: "https://www.linkedin.com/in/us-invite",
    });
    ledger.saveCountry({ prospectId: usInvite }, { country: "US", source: "profile" });
    ledger.recordSequenceEvent({
      prospectId: usInvite,
      playName,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      metadata: { subject: "Intro", body: "Body." },
    });
    enrollInCadence({ prospectId: usInvite, playName });
    ledger.advanceCadence({
      prospectId: usInvite,
      playName,
      newStep: 1,
      nextDueAt: "2000-01-02T00:00:00.000Z",
    });

    const res = listCadences(new Request("http://localhost/api/cadences"));
    const body = (await res.json()) as CadencesResult;
    expect(body.cadences.map((c) => c.prospectId)).toEqual([usInvite, frReplacement]);
    expect(body.cadences.find((c) => c.prospectId === frReplacement)?.inviteCountryRank).toBe(1);
    expect(body.cadences.find((c) => c.prospectId === usInvite)?.inviteCountryRank).toBe(0);
  });

  it("ranks a cadence by its linked queue row country ahead of the prospect's country", async () => {
    saveConfig({
      ...loadConfig(),
      linkedinContinuation: true,
      countries: { first: ["US"] },
    });
    const playName = "repo-interest";
    const rowCountryProspect = ledger.upsertProspect({
      name: "row-country",
      email: "row-country@acme.example",
      company: "Acme",
      linkedin_url: "https://www.linkedin.com/in/row-country",
    });
    ledger.saveCountry({ prospectId: rowCountryProspect }, { country: "FR", source: "profile" });
    const queueId = ledger.enqueueTarget({
      playName,
      payload: { email: "row-country@acme.example", name: "row-country", company: "Acme" },
      dedupeKey: "row-country",
      source: "find:repo-interest",
    })!;
    ledger.saveCountry({ queueId }, { country: "US", source: "company" });
    ledger.setQueueProspectId(queueId, rowCountryProspect);
    ledger.recordSequenceEvent({
      prospectId: rowCountryProspect,
      playName,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      metadata: { subject: "Intro", body: "Body." },
    });
    enrollInCadence({ prospectId: rowCountryProspect, playName, queueId });
    ledger.advanceCadence({
      prospectId: rowCountryProspect,
      playName,
      newStep: 1,
      nextDueAt: "2000-01-02T00:00:00.000Z",
    });

    const frEarlier = ledger.upsertProspect({
      name: "fr-earlier",
      email: "fr-earlier@acme.example",
      company: "Acme",
      linkedin_url: "https://www.linkedin.com/in/fr-earlier",
    });
    ledger.saveCountry({ prospectId: frEarlier }, { country: "FR", source: "profile" });
    ledger.recordSequenceEvent({
      prospectId: frEarlier,
      playName,
      stepIndex: 0,
      channel: "email",
      status: "sent",
      metadata: { subject: "Intro", body: "Body." },
    });
    enrollInCadence({ prospectId: frEarlier, playName });
    ledger.advanceCadence({
      prospectId: frEarlier,
      playName,
      newStep: 1,
      nextDueAt: "2000-01-01T00:00:00.000Z",
    });

    const res = listCadences(new Request("http://localhost/api/cadences"));
    const body = (await res.json()) as CadencesResult;
    expect(body.cadences.map((c) => c.prospectId)).toEqual([rowCountryProspect, frEarlier]);
    expect(body.cadences.find((c) => c.prospectId === rowCountryProspect)?.inviteCountryRank).toBe(
      0,
    );
    expect(body.cadences.find((c) => c.prospectId === frEarlier)?.inviteCountryRank).toBe(1);
  });
});
