import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ledger as LedgerType, OneShotConfig } from "@oneshot-gtm/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let ledger: LedgerType;
let home: string;

vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  isDraining: () => false,
  getLedger: () => ledger,
}));
vi.mock("../src/telemetry.ts", () => ({ reportServerExecution: () => {} }));

const { Ledger, loadConfig, saveConfig } = await import("@oneshot-gtm/core");
const { mergeSetupConfig, publicCfg, SetupValidationError } = await import("../src/api/setup.ts");
const { sendDraftRoute, toView } = await import("../src/api/queue.ts");
const { queueDraftConfigKey } = await import("@oneshot-gtm/plays");

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "oneshot-setup-countries-"));
  ledger = new Ledger(join(home, "ledger.sqlite"));
});
afterEach(() => {
  ledger.close();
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
