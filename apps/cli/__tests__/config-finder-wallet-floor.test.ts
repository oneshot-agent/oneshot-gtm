import { describe, expect, it } from "vitest";
import { loadConfig } from "@oneshot-gtm/core";
import { configFinderWalletFloor } from "../src/commands/config.ts";

describe("config finder-wallet-floor", () => {
  it("sets, shows and clears the floor, refusing anything but a positive number", async () => {
    await configFinderWalletFloor("75.5");
    for (const bad of ["0", "-3", "2usd", ""]) {
      await expect(configFinderWalletFloor(bad)).rejects.toThrow(/invalid amount/);
    }
    await configFinderWalletFloor();
    expect(loadConfig().finderWalletFloorUsd).toBe(75.5);
    await configFinderWalletFloor("off");
    expect(loadConfig().finderWalletFloorUsd).toBeNull();
  });
});
