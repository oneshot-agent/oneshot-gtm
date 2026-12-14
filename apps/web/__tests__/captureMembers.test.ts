import { afterEach, expect, it, vi } from "vitest";
import { captureBody, NO_FIXTURE } from "../scripts/capture-fixtures.ts";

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
  const body = await captureBody("/members", "/home/founder/demo");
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
  expect(await captureBody("/me", "/home/founder/demo")).toEqual({
    email: "mira@tracepoint.dev",
    name: "Mira Vance",
    role: "owner",
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("skips a listed call with no saved brief and still fails on any other error", async () => {
  const missing = Response.json({ error: "No saved call brief in this demo." }, { status: 502 });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(missing));
  expect(await captureBody("/calls/brief?prospectId=7", "/home/founder/demo")).toBe(NO_FIXTURE);

  const broken = Response.json({ error: "prospect not found" }, { status: 404 });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(broken));
  await expect(captureBody("/calls/brief?prospectId=7", "/home/founder/demo")).rejects.toThrow(
    "404 /calls/brief?prospectId=7",
  );
});

it("publishes no stored call history and no member phone", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await captureBody("/prospects/7/calls", "/home/founder/demo")).toEqual({ calls: [] });
  expect(await captureBody("/calls/me", "/home/founder/demo")).toMatchObject({
    bridgeReady: false,
    phone: { phone: null, status: "none" },
  });
  expect(fetch).not.toHaveBeenCalled();
});
