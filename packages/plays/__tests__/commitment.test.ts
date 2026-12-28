import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commitmentOf, loadConfig, saveConfig } from "@oneshot-gtm/core";

const complete = vi.fn();
vi.mock("@oneshot-gtm/intel", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel")),
  complete: (...args: unknown[]) => complete(...args),
}));
const { commitmentRules } = await import("../src/_commitment.ts");
const { runDesignPartnerLoi } = await import("../src/design-partner-loi.ts");
const { draftConfigKey } = await import("../src/_draft-config.ts");
const { offerInputHash, offerProductHash } = await import("../src/_prospect-offer.ts");

const base = loadConfig();
const cfg = {
  ...base,
  founderName: "Ada",
  productOneLiner: "Chases overdue invoices",
  noOfferPlays: ["design-partner-loi"],
  followUpOfferPlays: ["design-partner-loi"],
};
const PROMISE = "Your team decides when it is done.  If it is late, you don't pay.";
const surface = { channel: "email", stage: "first_touch" } as const;

beforeEach(() => {
  complete.mockReset();
  complete.mockResolvedValue({
    content: JSON.stringify({ subject: "overdue invoices", body: "Hey Dana,\n\nA body.\n\nAda" }),
  });
});
afterEach(() => saveConfig(base));

const system = async (): Promise<string> => {
  await runDesignPartnerLoi({
    dryRun: true,
    targets: [
      {
        name: "Dana Lee",
        email: "dana@acme.example",
        company: "Acme",
        buyerType: "enterprise",
        yourEdge: "For a finance team: a quarter's invoices, each chased until paid.",
      },
    ],
  } as never);
  const calls = complete.mock.calls.map((c) => c[0].messages[0].content as string);
  return calls.at(-1)!;
};

describe("commitment", () => {
  it("reads on one line, and blank as none", () => {
    expect(commitmentOf({ commitment: PROMISE })).toBe(
      "Your team decides when it is done. If it is late, you don't pay.",
    );
    for (const commitment of [undefined, null, "  ", 3])
      expect(commitmentOf({ commitment })).toBeNull();
  });

  it("puts the rules and the promise in a first email's prompt, also when only its follow-ups make an offer", async () => {
    saveConfig(cfg);
    const without = await system();
    expect(without).not.toContain("COMMITMENT");
    saveConfig({ ...cfg, commitment: PROMISE });
    const withRules = await system();
    expect(withRules.startsWith(without)).toBe(true);
    expect(withRules).toContain("What the sender answers for");
    expect(withRules).toContain(`message): ${commitmentOf({ commitment: PROMISE })}`);
  });

  it("stays out of plays that sell nothing", () => {
    const own = { commitment: PROMISE };
    expect(commitmentRules(own, "pmf-survey")).toBe("");
    expect(commitmentRules(own, "influencer")).toBe("");
    expect(commitmentRules(own, "show-hn")).toContain("COMMITMENT");
    expect(commitmentRules(own)).toContain("COMMITMENT");
    expect(commitmentRules({}, "show-hn")).toBe("");
    // The workspace's own no-offer plays, unless their follow-ups offer.
    const none = { ...own, noOfferPlays: ["show-hn"] };
    expect(commitmentRules(none, "show-hn")).toBe("");
    expect(commitmentRules({ ...none, followUpOfferPlays: ["show-hn"] }, "show-hn")).toContain(
      "COMMITMENT",
    );
  });

  it("stales an unsent first email when its play stops or starts carrying it", () => {
    const key = (c: object) =>
      draftConfigKey(
        { ...cfg, followUpOfferPlays: [], ...c },
        { surface, playName: "design-partner-loi" },
        null,
      );
    const listed = { followUpOfferPlays: ["design-partner-loi"] };
    expect(key({ commitment: PROMISE, ...listed })).not.toBe(key({ commitment: PROMISE }));
    expect(key({ commitment: PROMISE })).toBe(key({}));
    expect(key(listed)).toBe(key({}));
  });

  it("stales drafts and offers when it changes, and changes no stored key while unset", () => {
    const key = (c: object) =>
      draftConfigKey({ ...cfg, ...c }, { surface, playName: "show-hn" }, null);
    expect(key({ commitment: null })).toBe(key({}));
    expect(key({ commitment: PROMISE })).not.toBe(key({}));
    expect(key({ commitment: PROMISE })).not.toBe(key({ commitment: "Another." }));
    for (const hash of [offerProductHash, (c: typeof cfg) => offerInputHash("r", c)]) {
      expect(hash({ ...cfg, commitment: null })).toBe(hash(cfg));
      expect(hash({ ...cfg, commitment: PROMISE })).not.toBe(hash(cfg));
    }
  });
});
