import { afterEach, expect, it, vi } from "vitest";
import { captureBody } from "../scripts/capture-fixtures.ts";

const DEMO = { home: "/home/founder/demo", anchor: new Date("2026-08-17T09:00:00.000Z") };

afterEach(() => vi.unstubAllGlobals());

it("captures only fictional members without reading a reused demo home's roster", async () => {
  const fetch = vi.fn().mockResolvedValue(
    Response.json({
      members: [{ email: "operator@example.com", name: "Private operator", role: "owner" }],
      allowedHosts: ["private.example.com"],
      currentMember: { email: "operator@example.com", name: "Private operator", role: "owner" },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  const body = await captureBody("/members", DEMO);
  expect(body).toEqual({
    members: [
      {
        email: "mira@tracepoint.dev",
        name: "Mira Vance",
        role: "owner",
        addedAt: expect.any(String),
      },
    ],
    allowedHosts: [],
    currentMember: { email: "mira@tracepoint.dev", name: "Mira Vance", role: "owner" },
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("never captures the operator's current identity", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await captureBody("/me", DEMO)).toEqual({
    email: "mira@tracepoint.dev",
    name: "Mira Vance",
    role: "owner",
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("publishes no member phone", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await captureBody("/calls/me", DEMO)).toMatchObject({
    bridgeReady: false,
    phone: { phone: null, status: "none" },
  });
  expect(fetch).not.toHaveBeenCalled();
});
