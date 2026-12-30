import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractBusinessAddress, type Ledger as LedgerType } from "@oneshot-gtm/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What the paid lookups answer: where the person is, where they work, where that company is.
let person: { location?: string; employer?: string; formerly?: string };
let company: { location?: string } | null;
let icpResponse = '{"verdict":"pass","reason":"Founder."}';
let icpCalls = 0;
let ledger: LedgerType;
let home: string;
let priorConfig: string | null;

function org(name: string, current: boolean) {
  return {
    name,
    title: "Founder",
    startDate: "Jan 2024",
    endDate_formatted: { is_current: current },
  };
}

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    logEvent: () => {},
    deepResearchPerson: async () => ({
      result: {
        status: "completed",
        cost: 0.05,
        result: {
          enrichment: {
            ...(person.location ? { location: person.location } : {}),
            organizations: [
              ...(person.employer ? [org(person.employer, true)] : []),
              ...(person.formerly ? [org(person.formerly, false)] : []),
            ],
          },
        },
      },
      receiptId: 1,
    }),
    enrichCompany: async () => ({
      result: {
        status: "completed",
        cost: 0.01,
        company: { name: person.employer, ...company },
      },
      receiptId: 2,
    }),
  };
});

vi.mock("@oneshot-gtm/intel", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel")),
  complete: async () => {
    icpCalls++;
    return { content: icpResponse };
  },
}));

const { _resetConfigCacheForTests, configDir, Ledger, loadConfig, saveConfig } =
  await import("@oneshot-gtm/core");
const { applyPersonResearch, applyPersonResearchToProspect, researchNewQueueRowPeople } =
  await import("../src/_person-research.ts");
const { researchPerson } = await import("../src/_person-research.ts");
const { importCsv } = await import("../src/csv-import.ts");
const { runBreakupReviveFinder } = await import("../src/breakup-revive.ts");
const { resolveQueueTarget } = await import("../src/queue-target.ts");

const configPath = () => join(configDir(), "config.json");
const skip = (...codes: string[]) => saveConfig({ ...loadConfig(), countries: { skip: codes } });

beforeEach(() => {
  priorConfig = existsSync(configPath()) ? readFileSync(configPath(), "utf8") : null;
  home = mkdtempSync(join(tmpdir(), "oneshot-person-country-"));
  ledger = new Ledger(join(home, "ledger.sqlite"));
  person = { employer: "Acme" };
  company = null;
  icpResponse = '{"verdict":"pass","reason":"Founder."}';
  icpCalls = 0;
  skip();
});

afterEach(() => {
  ledger.close();
  if (priorConfig === null) rmSync(configPath(), { force: true });
  else writeFileSync(configPath(), priorConfig);
  _resetConfigCacheForTests();
  rmSync(home, { recursive: true, force: true });
});

function addRow(payload: Record<string, unknown> = {}): number {
  const base = { name: "Ada Low", email: "ada@acme.test", company: "Acme" };
  const id = ledger.enqueueTarget({
    playName: "show-hn",
    payload: { ...base, ...payload },
    dedupeKey: "ada",
    source: "find:show-hn",
  });
  return id!;
}

const lookUp = () =>
  researchPerson({
    seed: { url: null, email: "ada@acme.test", name: "Ada Low", company: "Acme" } as never,
    playName: "show-hn",
    subject: {},
    remainingUsd: 1,
    liveProfile: false,
  });

async function research(
  id: number,
): Promise<[string | null | undefined, string | null | undefined]> {
  const { dossier } = await lookUp();
  await applyPersonResearch(ledger, ledger.getQueueRow(id)!, dossier, {
    rejudge: false,
    remainingUsd: 0,
  });
  const row = ledger.getQueueRow(id)!;
  return [row.country, row.country_source];
}

describe("the country research saves", () => {
  it("is the person's when it differs from their company's, and the company's when they have none", async () => {
    company = { location: "Austin, Texas, United States" };
    const id = addRow();
    person.location = "Houston";
    expect(await research(id)).toEqual(["US", "company"]);
    person.location = "Berlin, Germany";
    expect(await research(id)).toEqual(["DE", "profile"]);
    delete person.location;
    expect(await research(id)).toEqual(["DE", "profile"]);
  });

  it("is saved when the lookup finds a location and no history", async () => {
    person = { location: "Berlin, Germany" };
    expect(await research(addRow())).toEqual(["DE", "profile"]);
  });

  it("becomes unknown when the person moves to a company with no known country", async () => {
    company = { location: "Berlin, Germany" };
    const id = addRow({ address_country: "Germany" });
    expect(await research(id)).toEqual(["DE", "company"]);
    person = { employer: "Globex", formerly: "Acme" };
    company = {};
    expect(await research(id)).toEqual([null, null]);
    expect(JSON.parse(ledger.getQueueRow(id)!.payload_json)).toMatchObject({ company: "Globex" });
    skip("DE");
    expect(ledger.skippedCountry({ queueId: id })).toBeNull();
  });

  it("ignores another employer's location when the row keeps its own company", async () => {
    person.employer = "Stealth Startup";
    company = { location: "Berlin, Germany" };
    expect(await research(addRow())).toEqual([null, null]);
    person.location = "Paris, France";
    ledger.removePendingQueueTarget(1);
    expect(await research(addRow())).toEqual(["FR", "profile"]);
  });

  it("goes to an existing prospect and its row", async () => {
    const prospectId = ledger.upsertProspect({ email: "ada@acme.test", company: "Acme" });
    const id = addRow();
    ledger.setQueueProspectId(id, prospectId);
    person.location = "Berlin, Germany";
    const { dossier } = await lookUp();
    await applyPersonResearchToProspect(ledger, ledger.getProspectById(prospectId)!, dossier, {
      rejudge: false,
    });
    expect(ledger.getProspectById(prospectId)).toMatchObject({ country: "DE" });
    expect(ledger.getQueueRow(id)).toMatchObject({ country: "DE", country_source: "profile" });
  });

  it("stays out of the payload, so the offer input and the postal address do not change", async () => {
    const mailing = {
      address_line1: "1 Main St",
      address_city: "Austin",
      address_state: "TX",
      address_zip: "78701",
    };
    const id = addRow(mailing);
    person.location = "Toronto, Canada";
    expect(await research(id)).toEqual(["CA", "profile"]);
    const row = ledger.getQueueRow(id)!;
    expect(resolveQueueTarget(row)).toEqual(JSON.parse(row.payload_json));
    expect(JSON.parse(row.payload_json)).not.toHaveProperty("country");
    expect(extractBusinessAddress(JSON.parse(row.payload_json))).toMatchObject(mailing);
  });
});

describe("a finder run", () => {
  const run = async () => {
    const result = { source: "find:show-hn", enqueued: 1, costUsd: 0 };
    await researchNewQueueRowPeople({ afterId: 0, result: result as never, enabled: true });
    return result.enqueued;
  };

  it("takes a person out of the queue when research puts them in a skipped country", async () => {
    skip("DE");
    person.location = "Berlin, Germany";
    const id = addRow();
    expect(await run()).toBe(0);
    expect(ledger.getQueueRow(id)).toBeNull();
    expect(ledger.isQueueDuplicate("show-hn", "ada")).toBe(false);
  });

  it("removes a skipped-country finder row completely even when re-judging marks it off-ICP", async () => {
    saveConfig({ ...loadConfig(), icpOneLiner: "B2B SaaS founders", countries: { skip: ["DE"] } });
    person.location = "Berlin, Germany";
    icpResponse = '{"verdict":"reject","reason":"Intern, not ICP."}';
    const id = addRow();
    expect(await run()).toBe(0);
    expect(icpCalls).toBe(1);
    expect(ledger.getQueueRow(id)).toBeNull();
    expect(ledger.isQueueDuplicate("show-hn", "ada")).toBe(false);
  });

  it("keeps an unknown person, and everyone when nothing is skipped", async () => {
    person.location = "Berlin, Germany";
    const id = addRow();
    expect(await run()).toBe(1);
    ledger.removePendingQueueTarget(id);
    skip("DE");
    person.location = "Berlin";
    addRow();
    expect(await run()).toBe(1);
  });

  it("does not import a CSV row whose Country column is skipped", async () => {
    skip("DE");
    const text =
      "email,name,company,country\nk@a.test,Karl Low,A,Germany\nj@b.test,Jo Low,B,Canada";
    expect(await importCsv({ text, playName: "show-hn" })).toMatchObject({ imported: 1 });
    expect(ledger.listQueue({}).map((r) => [r.dedupe_key, r.country])).toEqual([
      ["email:j@b.test", "CA"],
    ]);
  });

  it("does not revive a cold prospect in a skipped country", () => {
    skip("DE");
    for (const country of ["DE", "FR"]) {
      const email = `${country}@acme.test`;
      const prospectId = ledger.upsertProspect({ name: "Ada Low", email, company: "Acme" });
      ledger.saveCountry({ prospectId }, { country, source: "profile" });
      ledger.recordSequenceEvent({
        prospectId,
        playName: "show-hn",
        stepIndex: 0,
        channel: "email",
        status: "sent",
        createdAt: new Date(Date.now() - 70 * 86_400_000).toISOString(),
      });
    }
    expect(runBreakupReviveFinder({ minDays: 60, maxDays: 90 } as never).enqueued).toBe(1);
  });
});
