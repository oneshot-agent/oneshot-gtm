import { describe, expect, it, vi } from "vitest";
import { parseSince, commandSendsResolve } from "../src/commands/sends.ts";

describe("sends check --since", () => {
  const now = Date.parse("2026-09-30T12:00:00.000Z");
  it("reads day, hour and minute windows", () => {
    expect(parseSince("7d", now)).toBe("2026-09-23T12:00:00.000Z");
    expect(parseSince("48h", now)).toBe("2026-09-28T12:00:00.000Z");
    expect(parseSince("90m", now)).toBe("2026-09-30T10:30:00.000Z");
  });
  it("defaults to 7 days and accepts a date", () => {
    expect(parseSince(undefined, now)).toBe("2026-09-23T12:00:00.000Z");
    expect(parseSince("2026-09-28", now)).toBe("2026-09-28T00:00:00.000Z");
  });
  it("rejects nonsense", () => {
    expect(() => parseSince("soon", now)).toThrow(/--since/);
  });
});

const resolveSend = vi.hoisted(() => vi.fn());
vi.mock("@oneshot-gtm/core", async (original) => ({
  ...(await original<typeof import("@oneshot-gtm/core")>()),
  resolveLegacyOneShotSend: resolveSend,
}));

it("sends resolve requires a receipt id and forwards evidence refusals", () => {
  for (const receiptId of ["", "0", "NaN", "1.5"]) {
    expect(() => commandSendsResolve("legacy-send", { receiptId })).toThrow(/positive integer/);
  }
  expect(resolveSend).not.toHaveBeenCalled();
  resolveSend.mockImplementationOnce(() => {
    throw new Error("a matching accepted receipt is required");
  });
  expect(() => commandSendsResolve("legacy-send", { receiptId: "7" })).toThrow(/matching accepted/);
  expect(resolveSend).toHaveBeenCalledWith("legacy-send", 7);
});
