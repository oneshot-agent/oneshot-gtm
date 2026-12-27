import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8");
const root = "plugins/oneshot-gtm/";
describe("Claude GTM distribution", () => {
  it("uses only the scoped hosted connector and ships no credentials", () => {
    const listing = JSON.parse(read(".claude-plugin/marketplace.json")).plugins[0];
    const manifest = JSON.parse(read(root + ".claude-plugin/plugin.json"));
    expect(listing.source + "/").toBe("./" + root);
    expect(listing.name).toBe(manifest.name);
    expect(JSON.parse(read(root + ".mcp.json"))).toEqual({
      oneshot: { type: "http", url: "https://win.oneshotagent.com/mcp/claude" },
    });
  });
  it("keeps sending in a separate, user-invoked skill", () => {
    const skills = readdirSync(new URL("../../" + root + "skills", import.meta.url));
    expect(skills.toSorted()).toEqual([
      "draft-outreach",
      "find-customers",
      "qualify-prospects",
      "research-account",
      "send-approved",
    ]);
    for (const name of skills) {
      const text = read(root + "skills/" + name + "/SKILL.md");
      expect(text).toContain("name: " + name);
      if (name === "send-approved") {
        expect(text).toContain("disable-model-invocation: true");
        expect(text).toContain("oneshot_approval_get");
        expect(text).toContain("Never fall back");
        expect(text).toContain("approval_id");
      } else expect(text).not.toContain("oneshot_email");
    }
  });
});
