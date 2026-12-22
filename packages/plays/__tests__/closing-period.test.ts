import { afterEach, describe, expect, it, vi } from "vitest";
import { lintEmail, mentionsClosingPeriod } from "../src/_lib.ts";

const at = (iso: string) => new Date(`${iso}T12:00:00`);

describe("mentionsClosingPeriod", () => {
  it("flags quarter and year deadlines in the last two weeks of the year", () => {
    for (const text of [
      "Worth a pilot this quarter?",
      "We could have it live by quarter-end.",
      "We can close the backlog before the end of the year.",
      "Done by year end.",
    ]) {
      expect(mentionsClosingPeriod(text, at("2030-12-22"))).toBe(true);
      expect(mentionsClosingPeriod(text, at("2030-11-22"))).toBe(false);
    }
  });

  it("flags only the quarter when another quarter closes", () => {
    expect(mentionsClosingPeriod("Live this quarter.", at("2030-03-25"))).toBe(true);
    expect(mentionsClosingPeriod("Live by year end.", at("2030-03-25"))).toBe(false);
  });

  it("starts 14 local calendar days before the quarter ends", () => {
    const text = "Live this quarter.";
    expect(mentionsClosingPeriod(text, new Date(2027, 2, 17, 23, 59))).toBe(false);
    expect(mentionsClosingPeriod(text, new Date(2027, 2, 18, 0, 0))).toBe(true);
    expect(mentionsClosingPeriod("Live this\nquarter.", new Date(2027, 2, 18))).toBe(true);
  });

  it("allows the new period, other uses of the words, and statistics", () => {
    const now = at("2030-12-22");
    for (const text of [
      "Worth a pilot next quarter?",
      "Not this quarter",
      "Your year-end statements go out in January.",
      "Only 47% of treatment plans are finished by year end.",
      "Only 47% of treatment plans are finished\nby year end.",
      "Only 47 % are finished by year end.",
      "Only 47 percent are finished by year end.",
      "A quarter of your calls go unanswered.",
    ]) {
      expect(mentionsClosingPeriod(text, now)).toBe(false);
    }
  });
});

describe("lintEmail", () => {
  afterEach(() => vi.useRealTimers());
  it("flags the deadline by today's date", () => {
    vi.useFakeTimers({ now: at("2030-12-22") });
    expect(lintEmail("s", "Worth a pilot this quarter?", 100)).toContain("closing-period");
    vi.setSystemTime(at("2030-10-22"));
    expect(lintEmail("s", "Worth a pilot this quarter?", 100)).not.toContain("closing-period");
  });
});
