import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  floor: null as number | null | undefined,
  getBalance: vi.fn(),
  logEvent: vi.fn(),
}));
vi.mock("../src/config.ts", () => ({
  loadConfig: () => ({ finderWalletFloorUsd: mocks.floor }),
}));
vi.mock("../src/oneshot.ts", () => ({
  oneshotStatusReads: async () => ({ balance: mocks.getBalance }),
}));
vi.mock("../src/events.ts", () => ({ logEvent: mocks.logEvent }));

const { _resetWalletFloor, finderWalletFloorReason } = await import("../src/wallet-floor.ts");
const NOW = 1_800_000_000_000;

beforeEach(() => {
  _resetWalletFloor();
  mocks.floor = 50;
  mocks.getBalance.mockReset().mockResolvedValue("12.5");
});
afterEach(() => vi.clearAllMocks());

describe("finderWalletFloorReason", () => {
  it("never reads the wallet without a floor", async () => {
    for (const floor of [null, undefined]) {
      mocks.floor = floor;
      expect(await finderWalletFloorReason(NOW)).toBeNull();
    }
    expect(mocks.getBalance).not.toHaveBeenCalled();
  });

  it("names the balance and the floor when the wallet is under it", async () => {
    expect(await finderWalletFloorReason(NOW)).toMatch(
      /wallet at \$12\.50, under the \$50\.00 finder floor/,
    );
  });

  it("lets a run start at exactly the floor", async () => {
    mocks.getBalance.mockResolvedValue("50");
    expect(await finderWalletFloorReason(NOW)).toBeNull();
  });

  it("reuses one read for five minutes, then sees a top-up", async () => {
    await finderWalletFloorReason(NOW);
    mocks.getBalance.mockResolvedValue("400");
    expect(await finderWalletFloorReason(NOW + 60_000)).not.toBeNull();
    expect(mocks.getBalance).toHaveBeenCalledTimes(1);
    expect(await finderWalletFloorReason(NOW + 5 * 60_000)).toBeNull();
  });

  it("shares one read between finders that start together", async () => {
    await Promise.all([finderWalletFloorReason(NOW), finderWalletFloorReason(NOW)]);
    expect(mocks.getBalance).toHaveBeenCalledTimes(1);
  });

  it("does not block on a balance it could not read, and asks again after five minutes", async () => {
    mocks.getBalance.mockRejectedValueOnce(new Error("rpc down"));
    expect(await finderWalletFloorReason(NOW)).toBeNull();
    expect(mocks.logEvent).toHaveBeenCalledWith(
      "error.swallowed",
      expect.objectContaining({ kind: "wallet-floor" }),
      "warn",
    );
    expect(await finderWalletFloorReason(NOW + 60_000)).toBeNull();
    expect(mocks.getBalance).toHaveBeenCalledTimes(1);
    mocks.getBalance.mockResolvedValueOnce("n/a");
    expect(await finderWalletFloorReason(NOW + 5 * 60_000)).toBeNull();
    expect(await finderWalletFloorReason(NOW + 10 * 60_000)).not.toBeNull();
  });

  it("stops waiting for a slow read after five seconds", async () => {
    vi.useFakeTimers();
    try {
      mocks.getBalance.mockReturnValueOnce(new Promise(() => {}));
      const reason = finderWalletFloorReason(NOW);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await reason).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
