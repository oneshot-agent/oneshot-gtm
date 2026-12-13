import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// One place decides when OneShot itself is failing (2026-11-02: an hour of
// `settlement_pending` with successes in between) and stops lookups, while
// sends always go through. The event log is captured to check what is kept
// for the OneShot team.

const events = vi.hoisted(() => [] as Array<{ kind: string; ctx: Record<string, unknown> }>);
vi.mock("../src/events.ts", () => ({
  logEvent: (kind: string, ctx: Record<string, unknown>) => events.push({ kind, ctx }),
}));

const {
  _resetPlatformHealth,
  classifyPlatformError,
  inPlatformScope,
  isPlatformPaused,
  newPlatformScope,
  PLATFORM_COOLDOWN_MS,
  PlatformUnavailableError,
  platformPauseReason,
  runOutage,
  watchAgent,
} = await import("../src/platform-health.ts");
const { isNegativeCacheable } = await import("../src/paid-cache.ts");
const { isTransientToolError } = await import("../src/send-routing.ts");

const { PaymentHeldError } = await import("../src/payment-holds.ts");

const SETTLEMENT =
  "payment rejected: settlement_pending: transaction did not confirm in time: context deadline exceeded — expected $0.01 (The payment did not settle) [payment attempt pa_123]";

class PaymentError extends Error {
  override name = "PaymentError";
  constructor(
    message: string,
    readonly reason: string,
    readonly expected?: { amount?: string; network?: string },
    readonly quoteId?: string,
    readonly paymentAttemptId?: string,
    readonly stage?: string,
  ) {
    super(message);
  }
}

function settlementError(): PaymentError {
  return new PaymentError(
    SETTLEMENT,
    "settlement_pending: transaction did not confirm in time: context deadline exceeded",
    { amount: "0.01", network: "base" },
    "q_9",
    "pa_123",
    "settle",
  );
}

function fakeAgent(fail: () => boolean) {
  return {
    companyFind: vi.fn(async () => {
      if (fail()) throw settlementError();
      return { results: [] };
    }),
    email: vi.fn(async () => ({ id: "sent" })),
    personPosts: vi.fn(async () => {
      throw new Error("Job failed: This tool is temporarily unavailable. Contact support");
    }),
    personFollowers: vi.fn(async () => {
      throw new Error("Job failed: This tool is temporarily unavailable. Contact support");
    }),
    address: "0xabc",
  };
}

beforeEach(() => {
  _resetPlatformHealth();
  events.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("classifyPlatformError", () => {
  it("reads the payment rail failure and keeps the ids the OneShot team asks for", () => {
    expect(classifyPlatformError(settlementError())).toEqual({
      kind: "payment",
      reason: "settlement_pending: transaction did not confirm in time: context deadline exceeded",
      paymentAttemptId: "pa_123",
      quoteId: "q_9",
      stage: "settle",
      amount: "0.01",
      network: "base",
    });
  });

  it("parses a serialized message when the fields are gone", () => {
    expect(classifyPlatformError(new Error(SETTLEMENT))).toMatchObject({
      kind: "payment",
      reason: "settlement_pending",
      paymentAttemptId: "pa_123",
      amount: "0.01",
    });
  });

  it("calls an empty wallet a wallet problem", () => {
    const err = new Error("payment rejected: invalid_payload — expected $0.02, signed $0.02");
    expect(classifyPlatformError(err)?.kind).toBe("wallet");
  });

  it("calls one tool's outage a tool outage, and 5xx or no network unreachable", () => {
    expect(
      classifyPlatformError(new Error("Job failed: Upstream service temporarily unavailable.")),
    ).toEqual({ kind: "tool", reason: "tool temporarily unavailable" });
    expect(classifyPlatformError(Object.assign(new Error("bad"), { statusCode: 503 }))?.kind).toBe(
      "unavailable",
    );
    expect(classifyPlatformError(new TypeError("fetch failed"))?.kind).toBe("unavailable");
  });

  it("leaves answers about the input alone", () => {
    expect(
      classifyPlatformError(
        new Error("Job failed: insufficient information to research this person"),
      ),
    ).toBeNull();
    expect(
      classifyPlatformError(
        new Error("Job failed: Could not find data for this person or company."),
      ),
    ).toBeNull();
    expect(
      classifyPlatformError(Object.assign(new Error("name required"), { name: "ValidationError" })),
    ).toBeNull();
    expect(classifyPlatformError(null)).toBeNull();
  });
});

describe("watchAgent", () => {
  it("does not count local hold refusals as successes or failures", async () => {
    const raw = {
      companyFind: vi
        .fn()
        .mockRejectedValue(new PaymentHeldError("held", "st", { localRefusal: true })),
    };
    const agent = watchAgent(raw);
    for (let i = 0; i < 10; i++) await agent.companyFind().catch(() => {});
    expect(isPlatformPaused()).toBe(false);
    expect(events).toEqual([]);
    raw.companyFind.mockRejectedValue(new PaymentHeldError("held", "st"));
    for (let i = 0; i < 6; i++) await agent.companyFind().catch(() => {});
    expect(isPlatformPaused()).toBe(true);
  });
  it("a locally refused probe frees its slot without ending the pause", async () => {
    vi.useFakeTimers();
    const raw = fakeAgent(() => true);
    const agent = watchAgent(raw);
    for (let i = 0; i < 6; i++) await agent.companyFind().catch(() => {});
    vi.setSystemTime(Date.now() + PLATFORM_COOLDOWN_MS + 1);
    raw.companyFind.mockRejectedValueOnce(
      new PaymentHeldError("held", "st", { localRefusal: true }),
    );
    await expect(agent.companyFind()).rejects.toBeInstanceOf(PaymentHeldError);
    expect(events.some((e) => e.kind === "oneshot.platform_resumed")).toBe(false);
    await expect(agent.companyFind()).rejects.toThrow(/settlement_pending/);
    expect(raw.companyFind).toHaveBeenCalledTimes(8);
  });
  it("passes results and errors through and logs each failure in full", async () => {
    const agent = watchAgent(fakeAgent(() => true));
    await expect(agent.companyFind()).rejects.toThrow(/settlement_pending/);
    const failed = events.find((e) => e.kind === "oneshot.call_failed");
    expect(failed?.ctx).toMatchObject({
      method: "companyFind",
      kind: "payment",
      paymentAttemptId: "pa_123",
      quoteId: "q_9",
      amount: "0.01",
    });
    expect(String(failed?.ctx["message_500"])).toContain("[payment attempt pa_123]");
    expect(agent.address).toBe("0xabc");
  });

  it("pauses on a bad patch even with successes in between", async () => {
    let n = 0;
    // fail, fail, ok, fail, fail, ok, fail, fail: six failures in eight calls.
    const agent = watchAgent(fakeAgent(() => ++n % 3 !== 0));
    for (let i = 0; i < 8; i++) await agent.companyFind().catch(() => {});
    expect(isPlatformPaused()).toBe(true);
    expect(platformPauseReason()).toBe("OneShot payments not settling");
    expect(events.some((e) => e.kind === "oneshot.platform_paused")).toBe(true);
  });

  it("stays running when failures are the minority", async () => {
    let n = 0;
    const agent = watchAgent(fakeAgent(() => ++n % 2 === 0));
    for (let i = 0; i < 10; i++) await agent.companyFind().catch(() => {});
    expect(isPlatformPaused()).toBe(false);
  });

  it("skips lookups while paused but still sends", async () => {
    const raw = fakeAgent(() => true);
    const agent = watchAgent(raw);
    for (let i = 0; i < 6; i++) await agent.companyFind().catch(() => {});
    expect(raw.companyFind).toHaveBeenCalledTimes(6);
    const skipped = await agent.companyFind().catch((e: unknown) => e);
    expect(skipped).toBeInstanceOf(PlatformUnavailableError);
    expect(raw.companyFind).toHaveBeenCalledTimes(6);
    expect(isTransientToolError(skipped)).toBe(true);
    await expect(agent.email()).resolves.toEqual({ id: "sent" });
    expect(raw.email).toHaveBeenCalledTimes(1);
  });

  it("probes after the cooldown and resumes when the probe works", async () => {
    vi.useFakeTimers();
    let failing = true;
    const raw = fakeAgent(() => failing);
    const agent = watchAgent(raw);
    for (let i = 0; i < 6; i++) await agent.companyFind().catch(() => {});
    expect(isPlatformPaused()).toBe(true);
    vi.setSystemTime(Date.now() + PLATFORM_COOLDOWN_MS + 1);
    expect(isPlatformPaused()).toBe(false);
    failing = false;
    await agent.companyFind();
    expect(events.some((e) => e.kind === "oneshot.platform_resumed")).toBe(true);
    // The window was cleared: one more failure does not pause again.
    failing = true;
    await agent.companyFind().catch(() => {});
    expect(isPlatformPaused()).toBe(false);
  });

  it("a success inside the cooldown does not end the pause", async () => {
    vi.useFakeTimers();
    const agent = watchAgent(fakeAgent(() => true));
    for (let i = 0; i < 6; i++) await agent.companyFind().catch(() => {});
    await agent.email();
    expect(isPlatformPaused()).toBe(true);
  });

  it("lets one probe out after the cooldown and holds the rest until it answers", async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    let slow = false;
    const raw = {
      companyFind: vi.fn(async () => {
        if (slow) {
          await new Promise<void>((r) => (release = r));
          return { results: [] };
        }
        throw settlementError();
      }),
    };
    const agent = watchAgent(raw);
    for (let i = 0; i < 6; i++) await agent.companyFind().catch(() => {});
    vi.setSystemTime(Date.now() + PLATFORM_COOLDOWN_MS + 1);
    slow = true;
    const probe = agent.companyFind();
    await expect(agent.companyFind()).rejects.toBeInstanceOf(PlatformUnavailableError);
    expect(raw.companyFind).toHaveBeenCalledTimes(7);
    release?.();
    await probe;
    expect(isPlatformPaused()).toBe(false);
    slow = false;
    await expect(agent.companyFind()).rejects.toThrow(/settlement_pending/);
    expect(raw.companyFind).toHaveBeenCalledTimes(8);
  });

  it("a probe that fails pauses for another cooldown", async () => {
    vi.useFakeTimers();
    const agent = watchAgent(fakeAgent(() => true));
    for (let i = 0; i < 6; i++) await agent.companyFind().catch(() => {});
    vi.setSystemTime(Date.now() + PLATFORM_COOLDOWN_MS + 1);
    await agent.companyFind().catch(() => {});
    expect(isPlatformPaused()).toBe(true);
  });

  it.each(["personPosts", "personFollowers"] as const)(
    "pauses only %s when it is down, not OneShot",
    async (method) => {
      const raw = fakeAgent(() => false);
      const agent = watchAgent(raw);
      for (let i = 0; i < 6; i++) await agent[method]().catch(() => {});
      expect(isPlatformPaused()).toBe(false);
      await expect(agent[method]()).rejects.toBeInstanceOf(PlatformUnavailableError);
      expect(raw[method]).toHaveBeenCalledTimes(6);
      await expect(agent.companyFind()).resolves.toEqual({ results: [] });
    },
  );
});

describe("probes", () => {
  it("a tool outage answering the platform probe ends the platform pause", async () => {
    vi.useFakeTimers();
    const raw = fakeAgent(() => true);
    const agent = watchAgent(raw);
    for (let i = 0; i < 6; i++) await agent.companyFind().catch(() => {});
    vi.setSystemTime(Date.now() + PLATFORM_COOLDOWN_MS + 1);
    await agent.personPosts().catch(() => {});
    expect(isPlatformPaused()).toBe(false);
  });

  it("an answer about the input ends the tool pause too", async () => {
    vi.useFakeTimers();
    let unavailable = true;
    const raw = {
      personPosts: vi.fn(async () => {
        throw new Error(
          unavailable
            ? "Job failed: This tool is temporarily unavailable."
            : "Job failed: Could not find data for this person or company.",
        );
      }),
    };
    const agent = watchAgent(raw);
    for (let i = 0; i < 6; i++) await agent.personPosts().catch(() => {});
    vi.setSystemTime(Date.now() + PLATFORM_COOLDOWN_MS + 1);
    unavailable = false;
    await agent.personPosts().catch(() => {});
    await agent.personPosts().catch(() => {});
    expect(raw.personPosts).toHaveBeenCalledTimes(8);
  });
});

describe("probe ownership", () => {
  it("a call that started before the pause cannot end it or free the probe slot", async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    let mode: "fail" | "hold" | "ok" = "fail";
    const raw = {
      companyFind: vi.fn(async () => {
        if (mode === "hold") {
          await new Promise<void>((r) => (release = r));
          return { results: [] };
        }
        if (mode === "ok") return { results: [] };
        throw settlementError();
      }),
    };
    const agent = watchAgent(raw);
    // A slow call goes out before the pause...
    mode = "hold";
    const stale = agent.companyFind();
    const releaseStale = release;
    mode = "fail";
    for (let i = 0; i < 6; i++) await agent.companyFind().catch(() => {});
    vi.setSystemTime(Date.now() + PLATFORM_COOLDOWN_MS + 1);
    // ...the probe goes out after the cooldown...
    mode = "hold";
    const probe = agent.companyFind();
    // ...and the stale call answers first: the pause and the slot stay.
    releaseStale?.();
    await stale;
    expect(isPlatformPaused()).toBe(true);
    await expect(agent.companyFind()).rejects.toBeInstanceOf(PlatformUnavailableError);
    release?.();
    await probe;
    expect(isPlatformPaused()).toBe(false);
    mode = "ok";
    await expect(agent.companyFind()).resolves.toEqual({ results: [] });
  });
});

describe("run scope", () => {
  it("marks a run hit when OneShot paused during it", async () => {
    const agent = watchAgent(fakeAgent(() => true));
    const scope = newPlatformScope();
    await inPlatformScope(scope, async () => {
      for (let i = 0; i < 8; i++) await agent.companyFind().catch(() => {});
    });
    expect(scope).toMatchObject({ errors: 8, paused: true, kind: "payment" });
    expect(runOutage(scope)).toBe("OneShot payments not settling");
  });

  it("does not mark a run for a few failures or for one tool being down", async () => {
    let n = 0;
    const agent = watchAgent(fakeAgent(() => ++n <= 2));
    const scope = newPlatformScope();
    await inPlatformScope(scope, async () => {
      for (let i = 0; i < 5; i++) await agent.companyFind().catch(() => {});
      for (let i = 0; i < 8; i++) await agent.personPosts().catch(() => {});
    });
    expect(scope.errors).toBe(2);
    expect(runOutage(scope)).toBeNull();
  });
});

describe("paid cache", () => {
  it("never remembers a OneShot outage as an answer about the input", () => {
    expect(
      isNegativeCacheable(
        new Error("Job failed: This tool is temporarily unavailable. Contact support with the ref"),
      ),
    ).toBe(false);
    expect(
      isNegativeCacheable(new Error("Job failed: Upstream service temporarily unavailable.")),
    ).toBe(false);
    expect(
      isNegativeCacheable(new Error("Job failed: Could not find data for this person or company.")),
    ).toBe(true);
  });
});

const jobError = (code: string) =>
  Object.assign(new Error("unhelpful provider message"), {
    name: "JobError",
    code,
    jobId: "job-reference",
  });

describe("structured upstream failures", () => {
  it("uses codes before wording and never negative-caches account failures", () => {
    const error = Object.assign(jobError("service_auth"), { message: "insufficient credits" });
    expect(classifyPlatformError(error)).toEqual({
      kind: "tool",
      reason: "service_auth",
      requestId: "job-reference",
    });
    expect(isTransientToolError(error)).toBe(true);
    expect(isNegativeCacheable(error)).toBe(false);
    const miss = Object.assign(jobError("enrichment_exhausted"), {
      message: "temporarily unavailable",
    });
    expect(classifyPlatformError(miss)).toBeNull();
    expect(isTransientToolError(miss)).toBe(false);
  });

  it("pauses only the affected tool for 30 minutes after a service_auth streak, then admits one recovery probe", async () => {
    vi.useFakeTimers();
    let recover = false;
    let release: (() => void) | undefined;
    const raw = {
      personFind: vi.fn(async () => {
        if (!recover) throw jobError("service_auth");
        await new Promise<void>((r) => {
          release = r;
        });
        return { results: [] };
      }),
      companyFind: vi.fn(async () => ({ results: [] })),
    };
    const agent = watchAgent(raw);
    for (let i = 0; i < 3; i++) await agent.personFind().catch(() => {});
    const paused = (await agent.personFind().catch((e: unknown) => e)) as InstanceType<
      typeof PlatformUnavailableError
    >;
    expect(paused.requestId).toBe("job-reference");
    expect(paused.retryAt).toBe(Date.now() + 30 * 60_000);
    expect(paused.message).toContain("support required");
    expect(raw.personFind).toHaveBeenCalledTimes(3);
    await agent.companyFind();
    expect(isPlatformPaused()).toBe(false);
    vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
    recover = true;
    const probe = agent.personFind();
    await expect(agent.personFind()).rejects.toBeInstanceOf(PlatformUnavailableError);
    expect(raw.personFind).toHaveBeenCalledTimes(4);
    release?.();
    await probe;
    expect(events.some((e) => e.kind === "oneshot.platform_resumed")).toBe(true);
  });

  it("a recognized code outranks payment wording in the message", () => {
    const verdict = Object.assign(new Error("payment rejected: insufficient_funds"), {
      code: "invalid_input",
    });
    expect(classifyPlatformError(verdict)).toBeNull();
    const auth = Object.assign(new Error("payment rejected: insufficient_funds"), {
      code: "service_auth",
    });
    expect(classifyPlatformError(auth)).toMatchObject({ kind: "tool", reason: "service_auth" });
  });

  it("a service_auth failure from before an outage pause starts the 30-minute pause", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let fail: ((e: unknown) => void) | undefined;
    const raw = {
      webRead: vi.fn(async () => {
        calls++;
        if (calls === 1)
          return new Promise<never>((_, reject) => {
            fail = reject;
          });
        throw jobError("service_unavailable");
      }),
    };
    const agent = watchAgent(raw);
    const stale = agent.webRead().catch(() => {});
    for (let i = 0; i < 6; i++) await agent.webRead().catch(() => {});
    const outage = (await agent.webRead().catch((e: unknown) => e)) as InstanceType<
      typeof PlatformUnavailableError
    >;
    expect(outage.retryAt).toBe(Date.now() + 60_000);
    vi.setSystemTime(Date.now() + 10_000);
    fail?.(jobError("service_auth"));
    await stale;
    const paused = (await agent.webRead().catch((e: unknown) => e)) as InstanceType<
      typeof PlatformUnavailableError
    >;
    expect(paused.retryAt).toBe(Date.now() + 30 * 60_000);
    expect(paused.message).toContain("support required");
  });

  it("a late failure that does not change the pause keeps the pause's reason", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let fail: ((e: unknown) => void) | undefined;
    const raw = {
      personFind: vi.fn(async () => {
        calls++;
        if (calls === 1)
          return new Promise<never>((_, reject) => {
            fail = reject;
          });
        throw Object.assign(jobError("service_auth"), { jobId: "auth-job" });
      }),
    };
    const agent = watchAgent(raw);
    const stale = agent.personFind().catch(() => {});
    for (let i = 0; i < 3; i++) await agent.personFind().catch(() => {});
    vi.setSystemTime(Date.now() + 10_000);
    fail?.(Object.assign(jobError("service_unavailable"), { jobId: "late-job" }));
    await stale;
    const paused = (await agent.personFind().catch((e: unknown) => e)) as InstanceType<
      typeof PlatformUnavailableError
    >;
    expect(paused.reason).toBe("service_auth");
    expect(paused.requestId).toBe("auth-job");
  });

  it("a call that started before a service_auth pause cannot end it early", async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    let calls = 0;
    const raw = {
      personFind: vi.fn(async () => {
        calls++;
        if (calls > 1) throw jobError("service_auth");
        await new Promise<void>((r) => {
          release = r;
        });
        return { results: [] };
      }),
    };
    const agent = watchAgent(raw);
    const stale = agent.personFind();
    for (let i = 0; i < 3; i++) await agent.personFind().catch(() => {});
    const before = (await agent.personFind().catch((e: unknown) => e)) as InstanceType<
      typeof PlatformUnavailableError
    >;
    vi.setSystemTime(Date.now() + 90_000);
    release?.();
    await stale;
    const after = await agent.personFind().catch((e: unknown) => e);
    expect(after).toBeInstanceOf(PlatformUnavailableError);
    expect((after as typeof before).retryAt).toBe(before.retryAt);
    expect(raw.personFind).toHaveBeenCalledTimes(4);
  });

  it("one service_auth failure fails only that call; the next goes through", async () => {
    let calls = 0;
    const raw = {
      personFind: vi.fn(async () => {
        if (++calls === 1) throw jobError("service_auth");
        return { results: [] };
      }),
    };
    const agent = watchAgent(raw);
    await expect(agent.personFind()).rejects.toMatchObject({ code: "service_auth" });
    await expect(agent.personFind()).resolves.toEqual({ results: [] });
    expect(raw.personFind).toHaveBeenCalledTimes(2);
    expect(events.some((e) => e.kind === "oneshot.platform_paused")).toBe(false);
  });

  it("a success between service_auth failures resets the streak", async () => {
    const outcomes = ["auth", "auth", "ok", "auth", "auth", "ok"];
    const raw = {
      personFind: vi.fn(async () => {
        if (outcomes.shift() === "auth") throw jobError("service_auth");
        return { results: [] };
      }),
    };
    const agent = watchAgent(raw);
    for (let i = 0; i < 6; i++) await agent.personFind().catch(() => {});
    expect(raw.personFind).toHaveBeenCalledTimes(6);
    expect(events.some((e) => e.kind === "oneshot.platform_paused")).toBe(false);
  });

  it("service_auth failures spread past the window do not pause the tool", async () => {
    vi.useFakeTimers();
    const raw = {
      personFind: vi.fn(async () => {
        throw jobError("service_auth");
      }),
    };
    const agent = watchAgent(raw);
    for (let i = 0; i < 3; i++) {
      await agent.personFind().catch(() => {});
      vi.setSystemTime(Date.now() + 6 * 60_000);
    }
    expect(raw.personFind).toHaveBeenCalledTimes(3);
    await agent.personFind().catch(() => {});
    expect(raw.personFind).toHaveBeenCalledTimes(4);
  });

  it("logs a failed people search's filter shape, never its values", async () => {
    const raw = {
      personFind: vi.fn(async (_opts: Record<string, unknown>) => {
        throw jobError("service_auth");
      }),
    };
    await watchAgent(raw)
      .personFind({
        industry: ["Dentists"],
        job_titles: ["Owner", "Practice Manager"],
        company_domains: ["clinic.example"],
        limit: 25,
        offset: 25,
        memo: "dental-metro research.people",
      })
      .catch(() => {});
    const failed = events.find((e) => e.kind === "oneshot.call_failed");
    expect(failed?.ctx.params).toEqual({
      filters: ["company_domains", "job_titles", "industry"],
      domains: 1,
      titles: 2,
      industry: true,
      offset: true,
      limit: 25,
    });
    expect(JSON.stringify(failed?.ctx)).not.toMatch(/clinic|Dentists|Owner|dental-metro/);
  });

  it("backs off failed transient probes to 15 minutes and resets on success", async () => {
    vi.useFakeTimers();
    let fail = true;
    const raw = {
      webRead: vi.fn(async () => {
        if (fail) throw jobError("service_unavailable");
        return {};
      }),
    };
    const agent = watchAgent(raw);
    for (let i = 0; i < 6; i++) await agent.webRead().catch(() => {});
    let cooldown = 60_000;
    for (let i = 0; i < 6; i++) {
      vi.setSystemTime(Date.now() + cooldown + 1);
      await agent.webRead().catch(() => {});
      cooldown = Math.min(cooldown * 2, 15 * 60_000);
      const paused = (await agent.webRead().catch((e: unknown) => e)) as InstanceType<
        typeof PlatformUnavailableError
      >;
      expect(paused.retryAt).toBe(Date.now() + cooldown);
    }
    vi.setSystemTime(Date.now() + cooldown + 1);
    fail = false;
    await agent.webRead();
    fail = true;
    for (let i = 0; i < 6; i++) await agent.webRead().catch(() => {});
    const paused = (await agent.webRead().catch((e: unknown) => e)) as InstanceType<
      typeof PlatformUnavailableError
    >;
    expect(paused.retryAt).toBe(Date.now() + 60_000);
  });
});
