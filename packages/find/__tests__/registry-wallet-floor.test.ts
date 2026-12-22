import { beforeEach, describe, expect, it, vi } from "vitest";

const REASON = "wallet at $3.00, under the $50.00 finder floor";
const reserve = vi.fn();

vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  finderWalletFloorReason: async () => REASON,
  tryReserveDailySpend: reserve,
}));

const { getLedger } = await import("@oneshot-gtm/core");
const { runDueTriggers, runTriggerNow, TRIGGERS } = await import("../src/registry.ts");
const NAME = "hiring-signal";
const run = vi.spyOn(TRIGGERS.find((t) => t.name === NAME)!, "run");

beforeEach(() => {
  vi.clearAllMocks();
  getLedger().upsertTrigger({
    name: NAME,
    configJson: JSON.stringify({ roles: ["CTO"], yourClaim: "x" }),
    enabled: true,
  });
});

/** Refused before any spend was reserved, claim released, still due. */
function expectRefused(): void {
  expect(run).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
  const row = getLedger().getTrigger(NAME)!;
  expect(row.running_started_at).toBeNull();
  expect(row.last_polled_at).toBeNull();
  expect(row.last_run_summary).toContain(REASON);
}

describe("a wallet under the finder floor", () => {
  it("refuses a run started by hand, with the reason", async () => {
    expect(await runTriggerNow(NAME)).toMatchObject({ fired: false, error: REASON });
    expectRefused();
  });

  it("refuses a scheduled run", async () => {
    await runDueTriggers();
    expectRefused();
  });
});
