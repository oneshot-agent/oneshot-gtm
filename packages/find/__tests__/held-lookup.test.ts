import { beforeEach, describe, expect, it, vi } from "vitest";

// A paid call whose input already has a payment hold is refused locally:
// nothing was sent or paid. The finder skips that one person and carries on.
// Inside a finder run a new uncertain outcome of one person's lookup is
// skipped the same way, up to the third in the run; outside a run, or for an
// ambiguous settlement, a search or during an outage, it stops spending.
// Measured 2026-11: one held verifyEmail failed 41 local-business runs in a
// row and queued nobody for four days.
//
// The real safe wrappers and contact spine run here; only the SDK calls, the
// gates and the ledger are stubbed.

const { held, events, enqueued, sdk } = vi.hoisted(() => ({
  held: {
    find: new Set<string>(),
    verify: new Set<string>(),
    fresh: null as Error | null,
    freshAll: false,
  },
  events: [] as Array<{ event: string; data: Record<string, unknown> }>,
  enqueued: [] as Array<{ payload: Record<string, unknown> }>,
  sdk: { findCalls: 0, verifyCalls: 0, enrich: null as Error | null, people: null as Error | null },
}));

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  const refusal = (key: string) =>
    new actual.PaymentHeldError(key, undefined, { executionUncertain: true, localRefusal: true });
  return {
    ...actual,
    logEvent: (event: string, data: Record<string, unknown>) => events.push({ event, data }),
    getLedger: () => ({
      isQueueDuplicate: () => false,
      getProductResearchCache: () => null,
      setProductResearchCache: () => {},
      isLinkedInProfileKnown: () => false,
      enqueueTarget: (row: { payload: Record<string, unknown> }) => {
        enqueued.push(row);
        return enqueued.length;
      },
    }),
    peopleSearch: async () => {
      if (sdk.people) throw sdk.people;
      return {
        result: {
          status: "ok",
          results: ["one", "held-find", "two", "held-verify", "three"].map((d) => ({
            full_name: `Owner ${d}`,
            title: "Owner",
            company: `Biz ${d}`,
            company_domain: `${d}.example`,
          })),
          total_found: 5,
          cost: 0.01,
        },
        receiptId: 1,
      };
    },
    findEmail: async ({ companyDomain }: { companyDomain: string }) => {
      sdk.findCalls++;
      if (held.find.has(companyDomain)) throw refusal(`find-${companyDomain}`);
      return {
        result: { status: "ok", email: `owner@${companyDomain}`, found: true, cost: 0.005 },
        receiptId: 2,
      };
    },
    verifyEmail: async ({ email }: { email: string }) => {
      sdk.verifyCalls++;
      if (held.freshAll)
        throw new actual.PaymentHeldError(`verify-${email}`, undefined, {
          executionUncertain: true,
        });
      if (held.fresh && email.endsWith("@two.example")) throw held.fresh;
      if (held.verify.has(email)) throw refusal(`verify-${email}`);
      return {
        result: {
          status: "ok",
          email,
          valid: true,
          deliverable: true,
          catch_all: false,
          disposable: false,
          cost: 0.006,
        },
        receiptId: 3,
      };
    },
    enrichProfile: async () => {
      if (sdk.enrich) throw sdk.enrich;
      return { result: { status: "completed", profile: {}, cost: 0.02 }, receiptId: 4 };
    },
  };
});
vi.mock("../src/_filter.ts", () => ({
  resolveIcp: () => "icp",
  icpFilter: async () => ({ match: true, reason: "fits" }),
  hasRoleText: (p: { roleText?: string | null }) => (p.roleText ?? "").trim().length > 0,
  qualifyPerson: async () => ({ verdict: "pass", reason: "stub" }),
}));
vi.mock("../src/_enrich.ts", () => ({
  enrichVerifiedContact: async () => ({
    phone: null,
    linkedinUrl: null,
    title: null,
    summary: null,
    costUsd: 0,
  }),
}));
vi.mock("../src/_dedupe.ts", () => ({ isDuplicate: () => false }));

const { PaymentHeldError } = await import("@oneshot-gtm/core");
const { runLocalBusinessFinder } = await import("../src/local-business.ts");
const { resolveAndVerifyContact, resolveViaProfileFallback } = await import("../src/_contact.ts");
const { _resetBreaker, isCircuitOpen, recordResolutionOutcome } =
  await import("../src/_breaker.ts");
const { heldDecision, stampHeld, withHoldBudget } = await import("../src/_held.ts");
const { safeFindEmail, safePeopleSearch } = await import("../src/_sdk-safe.ts");

const run = () =>
  runLocalBusinessFinder({ dryRun: false, jobTitles: ["Owner"], yourEdge: "free setup" });
const skipped = () => events.filter((e) => e.event === "finder.skipped_held").map((e) => e.data);
const queued = () => enqueued.map((r) => r.payload["email"]);

beforeEach(() => {
  held.find.clear();
  held.verify.clear();
  held.fresh = null;
  held.freshAll = false;
  sdk.people = null;
  events.length = 0;
  enqueued.length = 0;
  sdk.findCalls = 0;
  sdk.verifyCalls = 0;
  sdk.enrich = null;
  _resetBreaker();
});

describe("a finder run meeting a held lookup", () => {
  it("skips the person whose findEmail or verifyEmail is held and queues everyone else", async () => {
    held.find.add("held-find.example");
    held.verify.add("owner@held-verify.example");
    const out = await run();
    expect(queued()).toEqual(["owner@one.example", "owner@two.example", "owner@three.example"]);
    expect(out.enqueued).toBe(3);
    expect(out.halted).toBeUndefined();
    expect(skipped()).toEqual([
      { name: "free-pilot", method: "find_email", key: "find-held-find.example" },
      { name: "free-pilot", method: "verify_email", key: "verify-owner@held-verify.example" },
    ]);
    expect(events.map((e) => e.event)).not.toContain("error.swallowed");
  });

  it("outside a finder run, still stops on a new uncertain outcome", async () => {
    held.fresh = new PaymentHeldError("fresh", undefined, { executionUncertain: true });
    await expect(run()).rejects.toThrow(/Paid call outcome unresolved/);
    // The two people before it were queued; nobody after it was tried.
    expect(queued()).toEqual(["owner@one.example", "owner@held-find.example"]);
    expect(sdk.verifyCalls).toBe(3);
  });

  it("still stops the run on an ambiguous settlement", async () => {
    const ambiguous = new Error("settlement did not confirm");
    ambiguous.name = "SettlementAmbiguousError";
    held.fresh = ambiguous;
    await expect(run()).rejects.toBe(ambiguous);
    expect(skipped()).toEqual([]);
  });
});

describe("a held lookup and the circuit breaker", () => {
  const call = () =>
    resolveAndVerifyContact({
      playName: "t",
      fullName: "Ada Byron",
      companyDomain: "held-find.example",
    });

  it("is a skip, not an outage: any number of them never opens the breaker", async () => {
    held.find.add("held-find.example");
    for (let i = 0; i < 8; i++) {
      expect(await call()).toEqual({ ok: false, reason: "held", costUsd: 0 });
    }
    expect(sdk.findCalls).toBe(8);
    expect(isCircuitOpen()).toBe(false);
    expect(events.map((e) => e.event)).not.toContain("finder.circuit_open");
  });

  it("does not end a run of platform errors either: it never reached OneShot", async () => {
    sdk.enrich = new Error("Job failed: Tool execution failed.");
    const fallback = () =>
      resolveViaProfileFallback(
        {
          playName: "t",
          fullName: "A",
          companyDomain: null,
          linkedinUrlHint: "https://www.linkedin.com/in/someone",
        },
        { ok: false, reason: "no-domain", costUsd: 0 },
      );
    for (let i = 0; i < 4; i++)
      expect(await fallback()).toMatchObject({ reason: "platform-error" });
    sdk.enrich = new PaymentHeldError("held", undefined, { localRefusal: true });
    // A held profile lookup ends this person's fallbacks.
    expect(await fallback()).toEqual({ ok: false, reason: "held", costUsd: 0 });
    expect(skipped()).toEqual([{ name: "t", method: "no_domain_enrich", key: "held" }]);
    sdk.enrich = new Error("Job failed: Tool execution failed.");
    await fallback();
    expect(isCircuitOpen()).toBe(true);
  });

  it("a new uncertain outcome in the profile fallback still throws", async () => {
    sdk.enrich = new PaymentHeldError("fresh", undefined, { executionUncertain: true });
    await expect(
      resolveViaProfileFallback(
        {
          playName: "t",
          fullName: "A",
          companyDomain: null,
          linkedinUrlHint: "https://www.linkedin.com/in/someone",
        },
        { ok: false, reason: "no-domain", costUsd: 0 },
      ),
    ).rejects.toBe(sdk.enrich);
  });
});

describe("a finder run's hold budget", () => {
  const inRun = () => withHoldBudget(async () => stampHeld(await run()));
  const stops = () => events.filter((e) => e.event === "finder.held_stop").map((e) => e.data);
  const fresh = () => new PaymentHeldError("fresh", undefined, { executionUncertain: true });

  it("skips the one person whose lookup left a new hold and queues the others", async () => {
    held.fresh = fresh();
    const out = await inRun();
    expect(queued()).toEqual([
      "owner@one.example",
      "owner@held-find.example",
      "owner@held-verify.example",
      "owner@three.example",
    ]);
    expect(out).toMatchObject({ enqueued: 4, droppedEnrichment: 1, skippedHeld: 1 });
    expect(out.halted).toBeUndefined();
    expect(out.stopPaid).toBeUndefined();
    expect(skipped()).toEqual([
      { name: "free-pilot", method: "verify_email", key: "fresh", fresh: true, holds: 1 },
    ]);
  });

  it("ends the run at the third new hold, before any later person is tried", async () => {
    held.freshAll = true;
    await expect(inRun()).rejects.toMatchObject({ holdKey: "verify-owner@two.example" });
    expect(sdk.verifyCalls).toBe(3);
    expect(queued()).toEqual([]);
    expect(skipped()).toHaveLength(2);
    expect(stops()).toEqual([
      expect.objectContaining({ method: "verify_email", reason: "hold_limit", holds: 3 }),
    ]);
  });

  it("does not count an input already held toward the limit", async () => {
    held.find.add("held-find.example");
    held.verify.add("owner@held-verify.example");
    held.fresh = fresh();
    const out = await inRun();
    expect(queued()).toEqual(["owner@one.example", "owner@three.example"]);
    expect(out).toMatchObject({ skippedHeld: 3 });
    expect(out.halted).toBeUndefined();
  });

  it("ends the run at once on an ambiguous settlement", async () => {
    const ambiguous = new Error("settlement did not confirm");
    ambiguous.name = "SettlementAmbiguousError";
    held.fresh = ambiguous;
    await expect(inRun()).rejects.toBe(ambiguous);
    expect(queued()).toEqual(["owner@one.example", "owner@held-find.example"]);
    expect(stops()).toEqual([expect.objectContaining({ reason: "settlement_ambiguous" })]);
  });

  it("ends the run when the run's own search is left unresolved", async () => {
    sdk.people = fresh();
    await expect(inRun()).rejects.toBe(sdk.people);
    expect(sdk.findCalls).toBe(0);
    expect(stops()).toEqual([
      expect.objectContaining({ method: "people_search", reason: "search_unresolved" }),
    ]);
  });

  it("skips one candidate's own domain search, which is not the run's source", async () => {
    sdk.people = fresh();
    await withHoldBudget(async () => {
      const people = await safePeopleSearch(
        { companyDomains: ["a.example"] },
        { playName: "t" },
        undefined,
        {
          scope: "candidate",
        },
      );
      expect(people.result.status).toBe("error");
    });
    expect(skipped()).toEqual([expect.objectContaining({ method: "people_search", fresh: true })]);
  });

  it("ends the run on a new hold while the outage breaker is open", async () => {
    for (let i = 0; i < 5; i++) recordResolutionOutcome(true);
    expect(isCircuitOpen()).toBe(true);
    await withHoldBudget(async () => {
      expect(heldDecision({ playName: "t" }, "find_email", fresh())).toBe("stop");
    });
    expect(stops()).toEqual([expect.objectContaining({ reason: "breaker_open" })]);
  });

  it("spends nothing more once a hold ended the run, and stops paid stages a finder caught it in", async () => {
    const ambiguous = new Error("settlement did not confirm");
    ambiguous.name = "SettlementAmbiguousError";
    const out = await withHoldBudget(async () => {
      expect(heldDecision({ playName: "t" }, "find_email", ambiguous)).toBe("stop");
      await expect(
        safeFindEmail({ companyDomain: "one.example", fullName: "A" }, { playName: "t" }),
      ).rejects.toBe(ambiguous);
      return stampHeld({
        source: "t",
        candidates: 1,
        droppedIcp: 0,
        droppedDuplicate: 0,
        droppedEnrichment: 1,
        enqueued: 0,
        costUsd: 0,
      });
    });
    expect(sdk.findCalls).toBe(0);
    expect(out.stopPaid).toBe(true);
    expect(out.halted).toMatch(/payment settlement is unresolved/);
  });

  it("decides a hold shared by two concurrent runs in each run's own budget", async () => {
    // Runs joined on one paid lookup get the same error object.
    const shared = fresh();
    const decide = () =>
      withHoldBudget(async () => {
        const first = heldDecision({ playName: "t" }, "find_email", shared);
        // Passing a second handler in the same run does not count it again.
        expect(heldDecision({ playName: "t" }, "candidate", shared)).toBe(first);
        return first;
      });
    expect(await Promise.all([decide(), decide()])).toEqual(["skip", "skip"]);
    expect(skipped()).toHaveLength(2);

    const ambiguous = new Error("settlement did not confirm");
    ambiguous.name = "SettlementAmbiguousError";
    const stopsBoth = () =>
      withHoldBudget(async () => {
        expect(heldDecision({ playName: "t" }, "find_email", ambiguous)).toBe("stop");
        await expect(
          safeFindEmail({ companyDomain: "one.example", fullName: "A" }, { playName: "t" }),
        ).rejects.toBe(ambiguous);
      });
    await Promise.all([stopsBoth(), stopsBoth()]);
    expect(stops()).toHaveLength(2);
    expect(sdk.findCalls).toBe(0);
  });

  it("a held verification of a known email ends that person's fallbacks", async () => {
    held.verify.add("ada@held.example");
    const out = await withHoldBudget(() =>
      resolveAndVerifyContact({
        playName: "t",
        fullName: "Ada Byron",
        knownEmail: "ada@held.example",
        companyDomain: "one.example",
        githubIdentity: { login: "ada" } as never,
      }),
    );
    expect(out).toEqual({ ok: false, reason: "held", costUsd: 0 });
    expect(sdk.findCalls).toBe(0);
  });
});
