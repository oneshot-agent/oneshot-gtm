import { describe, expect, it, vi } from "vitest";
import { loadConfig, saveConfig } from "@oneshot-gtm/core";
import { configCalls } from "../src/commands/config.ts";

describe("config calls", () => {
  it("switches calls, sets and removes the step, sets the window, and keeps a bridge", async () => {
    const bridge = { provider: "oneshot" as const, maxMinutes: 10 };
    saveConfig({ ...loadConfig(), calls: { enabled: false, bridge } });
    await configCalls("on");
    expect(loadConfig().calls).toEqual({ enabled: true, bridge });

    await configCalls("step", ["3", "5"]);
    expect(loadConfig().calls?.cadenceStep).toEqual({ position: 3, delayDays: 5, holdDays: 3 });
    await configCalls("step", ["2", "1", "4"]);
    expect(loadConfig().calls?.cadenceStep).toEqual({ position: 2, delayDays: 1, holdDays: 4 });
    for (const bad of [["1"], ["2.5"], ["3abc"], ["3", "-1"], ["3", "2", "0"]]) {
      await expect(configCalls("step", bad)).rejects.toThrow(/invalid/);
    }
    await configCalls("step", ["off"]);
    expect(loadConfig().calls?.cadenceStep).toBeNull();

    await configCalls("window", ["10:00-16:00", "every-day"]);
    expect(loadConfig().calls?.window).toEqual({ start: "10:00", end: "16:00", weekdays: false });
    await expect(configCalls("window", ["17:00-09:00"])).rejects.toThrow(/invalid window/);
    await expect(configCalls("window", ["09:00-17:00", "sometimes"])).rejects.toThrow(
      /invalid days/,
    );
    await expect(configCalls("ring")).rejects.toThrow(/unknown action/);

    await configCalls();
    await configCalls("off");
    expect(loadConfig().calls).toMatchObject({ enabled: false, bridge });

    await configCalls("record", ["off"]);
    expect(loadConfig().calls?.bridge).toEqual({ ...bridge, record: false });
    await configCalls("record", ["always"]);
    expect(loadConfig().calls?.bridge).toEqual({ ...bridge, record: "always" });
    await configCalls("record", ["ask"]);
    expect(loadConfig().calls?.bridge).toEqual({ ...bridge, record: "ask" });
    await configCalls("minutes", ["30"]);
    expect(loadConfig().calls?.bridge).toEqual({
      provider: "oneshot",
      record: "ask",
      maxMinutes: 30,
    });
    for (const bad of [[], ["0"], ["1.5"], ["61"]])
      await expect(configCalls("minutes", bad)).rejects.toThrow(/invalid/);
    await expect(configCalls("record", ["on"])).rejects.toThrow(/invalid record/);
    saveConfig({ ...loadConfig(), calls: { enabled: true, bridge: null } });
    await expect(configCalls("record", ["ask"])).rejects.toThrow(/off for this workspace/);
  });

  it("takes decimal digits only for the step's numbers, zero where it is allowed", async () => {
    saveConfig({ ...loadConfig(), calls: { enabled: true } });
    for (const bad of [
      ["1e1"],
      ["0x10"],
      ["2.0"],
      ["+3"],
      ["3", "1e0"],
      ["9007199254740993"],
      ["3", "", "2"],
      ["3", "366"],
      ["3", "2", "100000"],
    ]) {
      await expect(configCalls("step", bad)).rejects.toThrow(/invalid/);
    }
    await configCalls("step", [" 4 ", "0", "1"]);
    expect(loadConfig().calls?.cadenceStep).toEqual({ position: 4, delayDays: 0, holdDays: 1 });
    await configCalls("step", ["4", "365", "365"]);
    expect(loadConfig().calls?.cadenceStep).toEqual({ position: 4, delayDays: 365, holdDays: 365 });
  });

  it("says bridging is inactive while calls are off, and never revives a disabled bridge", async () => {
    vi.stubEnv("AGENT_PRIVATE_KEY", "unused-test-wallet");
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      saveConfig({ ...loadConfig(), calls: { enabled: false } });
      await configCalls();
      const text = () => out.mock.calls.map((c) => String(c[0])).join("");
      expect(text()).toContain("set up but inactive while calls are off");
      expect(text()).not.toContain("Call rings");
      out.mockClear();
      saveConfig({ ...loadConfig(), calls: { enabled: true } });
      await configCalls();
      expect(text()).toContain("Others get a tel: link");
    } finally {
      out.mockRestore();
      vi.unstubAllEnvs();
    }
    const other = { provider: "other" } as unknown as { provider: "oneshot" };
    saveConfig({ ...loadConfig(), calls: { enabled: true, bridge: other } });
    await expect(configCalls("record", ["always"])).rejects.toThrow(/off for this workspace/);
    expect(loadConfig().calls?.bridge).toEqual(other);
  });

  it("configures call script style and split arms", async () => {
    saveConfig({ ...loadConfig(), calls: { enabled: true } });
    await configCalls("script", ["dos"]);
    expect(loadConfig().calls?.scriptStyle).toBe("dos");
    await configCalls("script", ["split"]);
    expect(loadConfig().calls?.scriptStyle).toBe("split");
    await expect(configCalls("script", ["unknown"])).rejects.toThrow(/invalid script style/);

    await configCalls("arms", ["dos,pbo,callout"]);
    expect(loadConfig().calls?.scriptArms).toEqual(["dos", "pbo", "callout"]);
    await expect(configCalls("arms", ["dos"])).rejects.toThrow(/at least two/);
    await expect(configCalls("arms", ["dos,bogus"])).rejects.toThrow(/unknown technique/);
  });

  it("sets the first touch of rows that have a phone, and shows it", async () => {
    saveConfig({ ...loadConfig(), calls: { enabled: true } });
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const text = () => out.mock.calls.map((c) => String(c[0])).join("");
    try {
      await configCalls();
      expect(text()).toContain("first touch: the intro email");
      await configCalls("first", ["call"]);
      expect(loadConfig().calls).toEqual({ enabled: true, firstTouch: "call" });
      out.mockClear();
      await configCalls();
      expect(text()).toContain("first touch: a call for a row with a phone");
      await configCalls("first", ["email"]);
      expect(loadConfig().calls?.firstTouch).toBe("email");
      for (const bad of [[], ["sms"]])
        await expect(configCalls("first", bad)).rejects.toThrow(/invalid first touch/);
      // With calls on, the confirmation names no further step.
      out.mockClear();
      await configCalls("first", ["call"]);
      expect(text()).not.toContain("config calls on");
      // With calls off or never set, the preference is saved and the message says what activates it.
      for (const calls of [{ enabled: false }, undefined]) {
        const { calls: _calls, ...rest } = loadConfig();
        saveConfig({ ...rest, ...(calls ? { calls } : {}) });
        out.mockClear();
        await configCalls("first", ["call"]);
        expect(loadConfig().calls).toMatchObject({ enabled: false, firstTouch: "call" });
        expect(text()).toContain("saved");
        expect(text()).toContain("oneshot-gtm config calls on");
      }
    } finally {
      out.mockRestore();
    }
  });
});
