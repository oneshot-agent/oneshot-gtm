import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  floor: null as number | null | undefined,
  getBalance: vi.fn(),
  logEvent: vi.fn(),
}));
vi.mock("../src/config.ts", () => ({
  loadConfig: () => ({ finderWalletFloorUsd: mocks.floor }),
}));
vi.mock("../src/oneshot.ts", () => ({ getBalance: mocks.getBalance }));
vi.mock("../src/events.ts", () => ({ logEvent: mocks.logEvent }));

const { _resetWalletFloor, finderWalletFloorReason } = await import("../src/wallet-floor.ts");
const NOW = 1_800_000_000_000;

beforeEach(() => {
  _resetWalletFloor();
  mocks.floor = 50;
  mocks.getBalance.mockReset().mockResolvedValue({ balance: "12.5", raw: null });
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
    mocks.getBalance.mockResolvedValue({ balance: "50", raw: null });
    expect(await finderWalletFloorReason(NOW)).toBeNull();
  });

  it("reuses one read for five minutes, then sees a top-up", async () => {
    await finderWalletFloorReason(NOW);
    mocks.getBalance.mockResolvedValue({ balance: "400", raw: null });
    expect(await finderWalletFloorReason(NOW + 60_000)).not.toBeNull();
    expect(mocks.getBalance).toHaveBeenCalledTimes(1);
    expect(await finderWalletFloorReason(NOW + 5 * 60_000)).toBeNull();
  });

  it("does not block on a balance it could not read, and asks again next time", async () => {
    mocks.getBalance.mockRejectedValueOnce(new Error("rpc down"));
    expect(await finderWalletFloorReason(NOW)).toBeNull();
    expect(mocks.logEvent).toHaveBeenCalledWith(
      "error.swallowed",
      expect.objectContaining({ kind: "wallet-floor" }),
      "warn",
    );
    mocks.getBalance.mockResolvedValueOnce({ balance: "n/a", raw: null });
    expect(await finderWalletFloorReason(NOW)).toBeNull();
    expect(await finderWalletFloorReason(NOW)).not.toBeNull();
  });
});
