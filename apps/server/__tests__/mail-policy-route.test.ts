import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Ledger } from "../../../packages/core/src/ledger.ts";
import type { OneShotConfig } from "@oneshot-gtm/core";
let ledger: Ledger;
let config: OneShotConfig;
vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  getLedger: () => ledger,
  loadConfig: () => config,
  saveConfig: (value: OneShotConfig) => {
    config = value;
  },
}));
vi.mock("../src/server.ts", () => ({
  jsonResponse: (data: unknown, status = 200) => Response.json(data, { status }),
}));
const { setCadenceRoute, listPlays } = await import("../src/api/plays.ts");
beforeEach(() => {
  ledger = new Ledger(":memory:");
  config = {} as OneShotConfig;
});
afterEach(() => ledger.close());
const save = (directMail: unknown) =>
  setCadenceRoute(
    new Request("http://local/api/plays/new-business/cadence", {
      method: "POST",
      body: JSON.stringify({ directMail }),
    }),
    { name: "new-business" },
  );
it("persists off rather than reverting to the default, and allows automatic mode again", async () => {
  const play = async () => {
    const result = await listPlays(new Request("http://local/api/plays")).json();
    return result.plays.find((p: { name: string }) => p.name === "new-business");
  };
  expect((await play()).directMail.mode).toBe("automatic");
  expect((await save(null)).status).toBe(200);
  expect(config.directMailMotions?.["new-business"]).toBeNull();
  expect((await play()).directMail).toBeNull();
  expect((await save({ position: 2, delayDays: 3, mode: "automatic" })).status).toBe(200);
  expect((await play()).directMail.mode).toBe("automatic");
  expect((await save({ position: 2, delayDays: 3, mode: "invalid" })).status).toBe(400);
});

it("the influencer play's one follow-up takes no letter and no retiming", async () => {
  const letter = { position: 2, delayDays: 3, mode: "always" as const };
  config = {
    directMailMotions: { influencer: letter },
    cadenceOverrides: { influencer: [9] },
    linkedinContinuation: true,
    calls: { enabled: true, cadenceStep: { position: 2, delayDays: 1, holdDays: 3 } },
  } as unknown as OneShotConfig;
  const edit = (body: unknown) =>
    setCadenceRoute(
      new Request("http://local/api/plays/influencer/cadence", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      { name: "influencer" },
    );
  expect((await edit({ days: [9] })).status).toBe(400);
  expect((await edit({ directMail: letter })).status).toBe(400);
  const { plays } = await listPlays(new Request("http://local/api/plays")).json();
  expect(plays.find((p: { name: string }) => p.name === "influencer")).toMatchObject({
    channels: ["email", "x"],
    followupCount: 1,
    steps: [{ day: 5, channel: "email", label: "single follow-up" }],
    baseSteps: [{ day: 5, channel: "email" }],
    defaultDays: [5],
    directMail: null,
    mailEligible: false,
    timingFixed: true,
  });
});
