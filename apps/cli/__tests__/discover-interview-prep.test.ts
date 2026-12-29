import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { note, generateInterviewPrep } = vi.hoisted(() => ({
  note: vi.fn(),
  generateInterviewPrep: vi.fn(async (_hypothesis: string) => "draft"),
}));

// Load the real helper without pulling in the Bun-only database modules.
vi.mock("@oneshot-gtm/core", () => import("../../../packages/core/src/text-slice.ts"));
vi.mock("@oneshot-gtm/plays", () => ({ generateInterviewPrep }));
vi.mock("../src/output.ts", () => ({
  bail: vi.fn(),
  box: vi.fn(),
  c: { cyan: (s: string) => s },
  header: vi.fn(),
  note,
  ok: vi.fn(),
  warn: vi.fn(),
}));

import { commandIcpInterviewPrep } from "../src/commands/discover.ts";

beforeEach(() => {
  note.mockClear();
  generateInterviewPrep.mockClear();
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => vi.restoreAllMocks());

describe("interview prep hypothesis preview", () => {
  it.each([
    ["short text", "A plain hypothesis", "A plain hypothesis"],
    ["at the limit", "x".repeat(118) + "😀", "x".repeat(118) + "😀"],
    ["plain text over the limit", "x".repeat(121), "x".repeat(119) + "…"],
    [
      "a pair ending at the cut",
      "x".repeat(117) + "😀" + "y".repeat(3),
      "x".repeat(117) + "😀…",
    ],
    [
      "a pair crossing the cut",
      "x".repeat(118) + "😀" + "y".repeat(3),
      "x".repeat(118) + "…",
    ],
    ["a distant tail", "x".repeat(118) + "😀" + "y".repeat(10000), "x".repeat(118) + "…"],
    ["spaces at the cut", "x".repeat(118) + "  tail", "x".repeat(118) + "…"],
  ])("preserves %s", async (_label, hypothesis, preview) => {
    await commandIcpInterviewPrep(hypothesis);
    expect(note).toHaveBeenCalledWith(`Hypothesis: ${preview}\n`);
    expect(generateInterviewPrep).toHaveBeenCalledWith(hypothesis);
  });
});
