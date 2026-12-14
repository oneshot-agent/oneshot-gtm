import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Ledger } from "@oneshot-gtm/core";

// The Calls page as the demo server reads it: the real listCalls and
// callBriefFor over a freshly seeded home's ledger and config.

let ledger: Ledger;
let cfg: Record<string, unknown> = {};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return { ...actual, getLedger: () => ledger, loadConfig: () => cfg, logEvent: () => {} };
});

const { listCalls, callBriefFor } = await import("@oneshot-gtm/plays");
const { seedDemoHome } = await import("../src/demo/seed.ts");
const { DEMO_CALLS, demoCallStartedAt } = await import("../src/demo/calls.ts");

const ANCHOR = new Date("2026-08-17T09:00:00.000Z");
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "oneshot-gtm-demo-calls-"));
  const home = join(dir, "demo");
  seedDemoHome({ home, anchor: ANCHOR });
  ledger = new Ledger(join(home, "ledger.sqlite"));
  cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown>;
}, 60_000);

afterAll(() => {
  ledger.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("lists exactly the seeded people on their seeded numbers, as tel: calls", () => {
  const res = listCalls(ANCHOR);
  expect(res).toMatchObject({ enabled: true, dialMode: "tel", due: [] });
  const listed = res.list.map((r) => ({ id: r.prospectId, phone: r.phone }));
  expect(listed.toSorted((a, b) => a.id - b.id)).toEqual(
    DEMO_CALLS.map((c) => ({ id: c.prospectId, phone: c.phone })),
  );
  for (const c of DEMO_CALLS) {
    const row = res.list.find((r) => r.prospectId === c.prospectId)!;
    expect(row.lastCall).toEqual(
      c.call ? { outcome: c.call.outcome, at: demoCallStartedAt(ANCHOR, c.call) } : null,
    );
  }
  expect(res.readOnly).toBeUndefined();
});

it("tells any dashboard reading a demo server never to dial", () => {
  vi.stubEnv("ONESHOT_GTM_DEMO", "1");
  expect(listCalls(ANCHOR).readOnly).toBe(true);
});

it("serves each seeded brief for a list row, which names no play", async () => {
  vi.stubEnv("ONESHOT_GTM_DEMO", "1");
  for (const c of DEMO_CALLS)
    expect(await callBriefFor({ prospectId: c.prospectId }), c.email).toEqual(c.brief);
});
