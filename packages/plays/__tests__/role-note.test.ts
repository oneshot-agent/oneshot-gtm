import { describe, expect, it } from "vitest";
import { roleNoteLine } from "../src/_run-play.ts";

describe("roleNoteLine", () => {
  it("tells the writer a role the finder inferred, and nothing otherwise", () => {
    const line = roleNoteLine({ nameSourceNote: "Listed first on their team page: inferred." });
    expect(line).toBe(
      "ROLE NOTE: Listed first on their team page: inferred. Do not say they own or run it.",
    );
    expect(roleNoteLine({ name: "Jane" })).toBeNull();
    expect(roleNoteLine({ nameSourceNote: "  " })).toBeNull();
    expect(roleNoteLine(null)).toBeNull();
  });
});
