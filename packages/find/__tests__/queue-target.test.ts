import { beforeEach, describe, expect, it, vi } from "vitest";

const getTrigger = vi.fn();
const noOfferPlays = new Set<string>();
vi.mock("@oneshot-gtm/plays", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays")),
  playMakesOffer: (play: string) => !noOfferPlays.has(play),
}));
vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return { ...actual, getLedger: () => ({ getTrigger }) };
});
const { resolveQueueTarget } = await import("../src/queue-target.ts");
const payload_json = JSON.stringify({
  email: "a@example.com",
  yourEdge: "old comparison",
  dossier: "facts",
});
beforeEach(() => {
  getTrigger.mockReset();
  noOfferPlays.clear();
});

it("refreshes edges on each generation while preserving saved facts and payload", () => {
  const row = { source: "find:luma-events", payload_json };
  getTrigger.mockReturnValue({
    config_json: JSON.stringify({ yourEdge: "the product is the playbook" }),
  });
  expect(resolveQueueTarget(row)).toEqual({
    email: "a@example.com",
    yourEdge: "the product is the playbook",
    dossier: "facts",
  });
  getTrigger.mockReturnValue({ config_json: JSON.stringify({ yourEdge: "new angle" }) });
  expect(resolveQueueTarget(row)).toHaveProperty("yourEdge", "new angle");
  expect(row.payload_json).toBe(payload_json);
});

it.each(["", null])("honors a cleared edge (%s)", (yourEdge) => {
  getTrigger.mockReturnValue({ config_json: JSON.stringify({ yourEdge }) });
  expect(resolveQueueTarget({ source: "find:luma-events", payload_json })).toHaveProperty(
    "yourEdge",
    "",
  );
});

it("resolves source suffixes and does not conflate finders sharing a play", () => {
  getTrigger.mockImplementation((name: string) => ({
    config_json: JSON.stringify({ yourEdge: name }),
  }));
  for (const name of ["github-stars", "github-topics", "accelerator-batch"]) {
    expect(resolveQueueTarget({ source: `find:${name}:owner/repo`, payload_json })).toHaveProperty(
      "yourEdge",
      name,
    );
  }
});

it("refreshes yourClaim", () => {
  getTrigger.mockReturnValue({ config_json: JSON.stringify({ yourClaim: "current claim" }) });
  expect(resolveQueueTarget({ source: "find:hiring-signal", payload_json })).toHaveProperty(
    "yourClaim",
    "current claim",
  );
});

it.each([null, { config_json: null }, { config_json: "{}" }])(
  "retains saved edges when unavailable (%j)",
  (trigger) => {
    getTrigger.mockReturnValue(trigger);
    expect(resolveQueueTarget({ source: "find:luma-events", payload_json })).toEqual(
      JSON.parse(payload_json),
    );
  },
);

it.each(["", "{", "[]", "null", '{"yourEdge":123}'])(
  "rejects malformed configuration (%s)",
  (config_json) => {
    getTrigger.mockReturnValue({ config_json });
    expect(() => resolveQueueTarget({ source: "find:luma-events", payload_json })).toThrow(
      /Invalid/,
    );
  },
);

it.each(["csv:import", "manual", ""])(
  "preserves targets without finder provenance (%s)",
  (source) => {
    expect(resolveQueueTarget({ source, payload_json })).toEqual(JSON.parse(payload_json));
    expect(getTrigger).not.toHaveBeenCalled();
  },
);

it("carries the trigger's first-touch format settings onto the target at generation time", () => {
  getTrigger.mockReturnValue({
    config_json: JSON.stringify({
      yourEdge: "e",
      firstTouchFormat: "split",
      firstTouchSplit: 0.25,
    }),
  });
  expect(resolveQueueTarget({ source: "find:luma-events", payload_json })).toMatchObject({
    firstTouchFormat: "split",
    firstTouchSplit: 0.25,
  });
  getTrigger.mockReturnValue({ config_json: JSON.stringify({ firstTouchFormat: "tiny" }) });
  expect(resolveQueueTarget({ source: "find:luma-events", payload_json })).not.toHaveProperty(
    "firstTouchFormat",
  );
  getTrigger.mockReturnValue({ config_json: JSON.stringify({ yourEdge: "e" }) });
  expect(resolveQueueTarget({ source: "find:luma-events", payload_json })).not.toHaveProperty(
    "firstTouchFormat",
  );
});

it("drops format settings copied onto the payload once the trigger no longer sets them", () => {
  const stale = JSON.stringify({
    email: "a@example.com",
    firstTouchFormat: "brief",
    firstTouchSplit: 1,
  });
  getTrigger.mockReturnValue({ config_json: JSON.stringify({ yourEdge: "e" }) });
  const out = resolveQueueTarget({ source: "find:luma-events", payload_json: stale });
  expect(out).not.toHaveProperty("firstTouchFormat");
  expect(out).not.toHaveProperty("firstTouchSplit");
  getTrigger.mockReturnValue({ config_json: JSON.stringify({ firstTouchFormat: "split" }) });
  const split = resolveQueueTarget({ source: "find:luma-events", payload_json: stale });
  expect(split).toHaveProperty("firstTouchFormat", "split");
  expect(split).not.toHaveProperty("firstTouchSplit");
});

describe("a row moved in from another workspace", () => {
  const moved_json = JSON.stringify({
    email: "a@example.com",
    yourEdge: "edge derived here on import",
    movedFrom: { workspace: "other", queueId: 7, at: "2026-10-05T00:00:00Z" },
  });

  it.each(["", null, "   "])(
    "keeps its own edge when this trigger's edge is empty (%j)",
    (yourEdge) => {
      getTrigger.mockReturnValue({ config_json: JSON.stringify({ yourEdge }) });
      expect(
        resolveQueueTarget({ source: "find:list-page:runs-x", payload_json: moved_json }),
      ).toHaveProperty("yourEdge", "edge derived here on import");
    },
  );

  it("still takes a non-empty edge from this workspace's trigger", () => {
    getTrigger.mockReturnValue({ config_json: JSON.stringify({ yourEdge: "configured here" }) });
    expect(
      resolveQueueTarget({ source: "find:list-page:runs-x", payload_json: moved_json }),
    ).toHaveProperty("yourEdge", "configured here");
  });

  it("leaves a normal row's cleared-edge behaviour alone", () => {
    getTrigger.mockReturnValue({ config_json: JSON.stringify({ yourEdge: "" }) });
    expect(resolveQueueTarget({ source: "find:list-page:runs-x", payload_json })).toHaveProperty(
      "yourEdge",
      "",
    );
  });
});

describe("a stored offer", () => {
  const withOffer = JSON.stringify({
    email: "a@example.com",
    yourEdge: "trigger edge",
    offer: { offer: "clear every stale issue", steps: "s", angles: ["angle one", "angle two"] },
    offerCandidates: [{ offer: "clear every stale issue", steps: "s" }],
  });

  it("supplies the angle pool for a play that makes offers", () => {
    getTrigger.mockReturnValue(null);
    const t = resolveQueueTarget({
      source: "find:github-stars",
      payload_json: withOffer,
      play_name: "repo-interest",
    }) as Record<string, unknown>;
    expect(t["yourEdge"]).toBe("angle one // angle two");
  });

  it("is dropped, angles and all, for a play the workspace lists in noOfferPlays", () => {
    getTrigger.mockReturnValue(null);
    noOfferPlays.add("repo-interest");
    const t = resolveQueueTarget({
      source: "find:github-stars",
      payload_json: withOffer,
      play_name: "repo-interest",
    }) as Record<string, unknown>;
    expect(t["yourEdge"]).toBe("trigger edge");
    expect(t).not.toHaveProperty("offer");
    expect(t).not.toHaveProperty("offerCandidates");
  });
});

describe("saved queue-row country propagation", () => {
  it("carries a column-only country onto the resolved drain target", () => {
    getTrigger.mockReturnValue(null);
    const t = resolveQueueTarget({
      source: "find:local-business",
      payload_json: JSON.stringify({ email: "klaus@acme.example", name: "Klaus" }),
      country: "DE",
      country_source: "profile",
    }) as Record<string, unknown>;
    expect(t["country"]).toBe("DE");
    expect(t["countrySource"]).toBe("profile");
  });
});
