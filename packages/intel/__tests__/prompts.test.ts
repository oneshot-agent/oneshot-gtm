import { describe, expect, it, vi } from "vitest";

// Pass-through node:fs mock that counts readFileSync calls so the
// memoization tests can observe cache hits vs. disk reads.
const fsReads = vi.hoisted(() => ({ count: 0, crlf: false }));
vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      fsReads.count++;
      const read = actual.readFileSync(...args);
      // A checkout that converted line endings, for the one test that sets it.
      return fsReads.crlf && typeof read === "string" ? read.replace(/\r?\n/g, "\r\n") : read;
    }) as typeof actual.readFileSync,
  };
});

const { _resetPromptCache, loadPrompt } = await import("../src/prompts.ts");

describe("loadPrompt — name validation", () => {
  it("rejects path traversal", () => {
    expect(() => loadPrompt("../secret")).toThrow(/invalid prompt name/);
    expect(() => loadPrompt("../../etc/passwd")).toThrow(/invalid prompt name/);
  });

  it("rejects absolute paths", () => {
    expect(() => loadPrompt("/etc/passwd")).toThrow(/invalid prompt name/);
  });

  it("rejects names with spaces or special chars", () => {
    expect(() => loadPrompt("name with space")).toThrow(/invalid prompt name/);
    expect(() => loadPrompt("name.md")).toThrow(/invalid prompt name/);
    expect(() => loadPrompt("name$bad")).toThrow(/invalid prompt name/);
  });

  it("throws a 'not found' error (not an 'invalid name' error) for valid-format unknown names", () => {
    expect(() => loadPrompt("definitely_not_a_real_prompt_xyz")).toThrow(/prompt not found/);
  });

  it("accepts hyphens, underscores, and digits", () => {
    // All of these will either load (if present) or throw 'not found': neither throws 'invalid name'.
    const unknowns = ["a-b", "a_b", "prompt123", "P", "x-y_z-1"];
    for (const name of unknowns) {
      try {
        loadPrompt(name);
      } catch (err) {
        expect((err as Error).message).not.toMatch(/invalid prompt name/);
      }
    }
  });

  it("loads a known prompt file and returns its text", () => {
    const body = loadPrompt("icp-filter");
    expect(typeof body).toBe("string");
    expect(body.length).toBeGreaterThan(0);
  });
});

describe("loadPrompt — humanizer inlining", () => {
  it("keeps email structure out of the phone script", () => {
    const script = loadPrompt("call-brief");
    expect(script).toContain("ask permission for 30 seconds");
    expect(script).toContain("Door Opener Sequence");
    expect(script).toContain("verbal disfluencies");
    expect(script).toContain("postBookQuestion");
    expect(script).toContain("tentative placeholder");
    expect(script).not.toContain("First-touch substance and voice");
    expect(loadPrompt("call-outcome")).toContain("A tentative hold");
  });

  it("replaces the [See _humanizer.md ...] reference with the doc's content", () => {
    _resetPromptCache();
    const out = loadPrompt("competitor-switch-email");
    // The bracketed marker line should be gone…
    expect(out).not.toMatch(/^\[See _humanizer\.md/m);
    // …and replaced with the humanizer body (sample a few canonical lines).
    expect(out).toMatch(/Anti-AI-slop rules/);
    expect(out).toMatch(/Banned vocabulary/);
    expect(out).toMatch(/Banned email openers/);
    expect(out).toMatch(/I noticed/);
  });

  it("leaves prompts without a humanizer reference unchanged", () => {
    _resetPromptCache();
    const out = loadPrompt("vendor-stack-extract");
    // Sanity: the extract prompt doesn't include any humanizer content.
    expect(out).not.toMatch(/Anti-AI-slop rules/);
    expect(out).not.toMatch(/Banned vocabulary/);
  });

  it("memoizes the humanizer read across calls", () => {
    _resetPromptCache();
    const a = loadPrompt("competitor-switch-email");
    const b = loadPrompt("competitor-switch-email");
    expect(a).toEqual(b);
  });
});

describe("loadPrompt — per-prompt memoization", () => {
  it("hits the disk once per prompt; repeat calls are served from cache", () => {
    _resetPromptCache();
    loadPrompt("vendor-stack-extract");
    const after1 = fsReads.count;
    expect(after1).toBeGreaterThan(0);
    const a = loadPrompt("vendor-stack-extract");
    const b = loadPrompt("vendor-stack-extract");
    expect(fsReads.count).toBe(after1);
    expect(a).toEqual(b);
  });

  it("_resetPromptCache forces a re-read", () => {
    _resetPromptCache();
    loadPrompt("vendor-stack-extract");
    const after1 = fsReads.count;
    _resetPromptCache();
    loadPrompt("vendor-stack-extract");
    expect(fsReads.count).toBeGreaterThan(after1);
  });

  it("caches the post-inline result for humanizer-referencing prompts", () => {
    _resetPromptCache();
    const first = loadPrompt("competitor-switch-email");
    const afterFirst = fsReads.count;
    const second = loadPrompt("competitor-switch-email");
    expect(fsReads.count).toBe(afterFirst);
    expect(second).toEqual(first);
    expect(second).toMatch(/Anti-AI-slop rules/);
  });
});

/** Every line ending as CRLF, whatever the checkout's own endings are. */
const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");

describe("loadPrompt — optional sections", () => {
  const SECTIONED = [
    ["prospect-offer", "named-offers", "## With NAMED OFFERS or APPROVED TERMS"],
    ["prospect-offer", "commitment", "## A job the founder takes over"],
    ["prospect-offer-judge", "named-offers", "## Scores"],
    ["call-brief", "call-guide", "- discovery:"],
  ] as const;

  for (const [name, section, marker] of SECTIONED) {
    it(`${name} leaves its ${section} section out unless asked for it`, async () => {
      const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
      const path = await import("node:path");
      const raw = fs.readFileSync(
        path.join(import.meta.dirname, "..", "..", "prompts", `${name}.md`),
        "utf8",
      );
      // The file with each marked block cut out whole, by other means than the loader's.
      const without = raw.replace(/<!-- when:[a-z-]+ -->\r?\n[^]*?<!-- end -->\r?\n/g, "");
      expect(without).not.toContain(marker);
      expect(loadPrompt(name)).toBe(without);
      const withSection = loadPrompt(name, { sections: [section] });
      expect(withSection).toContain(marker);
      // With every section it has: the whole file, less only its marker lines.
      const every = [...raw.matchAll(/<!-- when:([a-z-]+) -->/g)].map((m) => m[1]!);
      expect(loadPrompt(name, { sections: every })).toBe(
        raw.replace(/^<!-- (?:when:[a-z-]+|end) -->\r?\n/gm, ""),
      );
      // Cached apart: asking for the section never changes the plain read.
      expect(loadPrompt(name)).toBe(without);
      expect(loadPrompt(name, { sections: ["no-such-section"] })).toBe(without);
    });
  }

  it("reads the section markers of a file saved with CRLF line endings", () => {
    const plain = loadPrompt("call-brief");
    const guided = loadPrompt("call-brief", { sections: ["call-guide"] });
    fsReads.crlf = true;
    _resetPromptCache();
    try {
      // The section stays out unless asked for, no marker is left, and kept lines keep their endings.
      expect(loadPrompt("call-brief")).toBe(crlf(plain));
      expect(loadPrompt("call-brief", { sections: ["call-guide"] })).toBe(crlf(guided));
    } finally {
      fsReads.crlf = false;
      _resetPromptCache();
    }
  });

  it("a prompt with no sections reads the same with or without the option", () => {
    expect(loadPrompt("vendor-stack-extract", { sections: ["named-offers"] })).toBe(
      loadPrompt("vendor-stack-extract"),
    );
  });
});

describe("follow-up prompt isolation", () => {
  it("keeps first-touch guidance out of follow-ups regardless of cache order", () => {
    _resetPromptCache();
    const initial = loadPrompt("repo-interest-followup");
    const followup = loadPrompt("repo-interest-followup", { humanizer: "followup" });
    expect(initial).toContain("## First-touch substance and voice");
    expect(followup).not.toContain("## First-touch substance and voice");
    expect(followup).toContain("≤ 45 words");
    expect(followup).toContain("Never transfer a prior claim");
    expect(followup.match(/# Anti-AI-slop rules/g)).toHaveLength(1);
    expect(loadPrompt("repo-interest-followup")).toBe(initial);
    expect(loadPrompt("repo-interest-followup", { humanizer: "followup" })).toBe(followup);
  });
});

describe("last-touch prompts", () => {
  const lastTouch = [
    "breakup-email",
    "breakup-revive-email",
    "new-business-followup",
    "free-pilot-followup",
    "pilot-close-followup",
    "design-partner-loi-pilot-followup",
  ];

  it.each(lastTouch)("%s never opens by announcing the sequence is ending", (name) => {
    const text = loadPrompt(name);
    // No body rule asks for the sign-off; the phrases only appear as banned.
    expect(text).not.toMatch(/Hook \(1 sentence\):[^\n]*(?:closing|moving on|the move)/i);
    expect(text).toContain('any sentence announcing that the sequence is ending ("moving on"');
    expect(text).not.toContain("restate the same offer once, in a clause, then close");
  });

  it("the offer-first rule puts the offer first on the last touch", () => {
    expect(loadPrompt("breakup-email")).toContain(
      "The last touch opens on the offer, restated once, gives its reason it pays back, and closes; it never opens by announcing that the sequence is ending.",
    );
  });
});

describe("founder cold email guidance", () => {
  it("keeps claims grounded and avoids extracting process research", () => {
    const intro = loadPrompt("design-partner-loi-email");
    expect(intro).toContain("Never invent demand");
    expect(intro).toContain("decision about the specific benefit");
    expect(intro).not.toContain("Shape without an OFFER");
  });

  it.each(["design-partner-loi-offer-followup", "design-partner-loi-pilot-followup"])(
    "%s keeps the topic without prescribing a stock closing line",
    (name) => {
      const prompt = loadPrompt(name, { humanizer: "followup" });
      expect(prompt).toContain("original subject and outcome");
      expect(prompt).not.toMatch(
        /Worth a short call to scope it|one-word no|Always give the product a sentence/i,
      );
    },
  );
});
