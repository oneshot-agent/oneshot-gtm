import { describe, expect, it, vi } from "vitest";

// Unit-level proof that the safe wrappers never propagate a throw. A rejecting
// findEmail/verifyEmail (e.g. a OneShot backend "Job … timed out after N")
// resolves to a graceful "drop this candidate" sentinel instead of aborting
// the whole finder run.

let findThrow = false;
let verifyThrow = false;
let peopleSearchThrow = false;
let peopleHang = false;
let companySearchThrow = false;
let enrichCompanyThrow = false;
// When set, companySearch/enrichCompany never settle (a request that hangs).
let companyHang = false;
// When set, findEmail/verifyEmail reject with this instead (the paid cache's own answers).
let cacheError: Error | null = null;
// When set, every mocked call rejects with this (a payment hold).
let thrown: Error | null = null;
const cacheArgs: unknown[] = [];
const logged: string[] = [];

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    logEvent: (name: string) => {
      logged.push(name);
    },
    findEmail: async (_input: unknown, _ctx: unknown, cache?: unknown) => {
      if (thrown) throw thrown;
      cacheArgs.push(cache);
      if (cacheError) throw cacheError;
      if (findThrow) throw new Error("Job 035ebe1e timed out after 121");
      return { result: { status: "ok", email: "a@b.com", found: true, cost: 0.005 }, receiptId: 7 };
    },
    verifyEmail: async (_input: unknown, _ctx: unknown, cache?: unknown) => {
      if (thrown) throw thrown;
      cacheArgs.push(cache);
      if (cacheError) throw cacheError;
      if (verifyThrow) throw new Error("Job 035ebe1e timed out after 121");
      return {
        result: {
          status: "ok",
          email: "a@b.com",
          valid: true,
          deliverable: true,
          catch_all: false,
          disposable: false,
          cost: 0.005,
        },
        receiptId: 8,
      };
    },
    peopleSearch: async () => {
      if (peopleHang) return new Promise(() => {});
      if (thrown) throw thrown;
      if (peopleSearchThrow) throw new Error("Job 035ebe1e timed out after 121");
      return {
        result: {
          status: "ok",
          results: [{ full_name: "Pat Lee", best_work_email: "pat@b.com" }],
          total_found: 1,
          cost: 0.01,
        },
        receiptId: 11,
      };
    },
    companySearch: async () => {
      if (thrown) throw thrown;
      if (companyHang) return new Promise(() => {});
      if (companySearchThrow) throw new Error("Job 035ebe1e timed out after 121");
      return {
        result: {
          status: "ok",
          results: [{ name: "Acme", domain: "acme.com" }],
          total_found: 1,
          cost: 0.01,
        },
        receiptId: 12,
      };
    },
    enrichCompany: async () => {
      if (thrown) throw thrown;
      if (companyHang) return new Promise(() => {});
      if (enrichCompanyThrow) throw new Error("Job 035ebe1e timed out after 121");
      return {
        result: { status: "ok", company: { name: "Acme", domain: "acme.com" }, cost: 0.005 },
        receiptId: 13,
      };
    },
  };
});

const { safeFindEmail, safeVerifyEmail, safePeopleSearch, safeCompanySearch, safeEnrichCompany } =
  await import("../src/_sdk-safe.ts");
const { wasHeld } = await import("../src/_held.ts");

describe("safeFindEmail / safeVerifyEmail", () => {
  it("passes through the real result on success", async () => {
    findThrow = false;
    verifyThrow = false;
    const found = await safeFindEmail({ companyDomain: "b.com", fullName: "A" }, { playName: "t" });
    expect(found.result.found).toBe(true);
    expect(found.result.email).toBe("a@b.com");
    expect(found.receiptId).toBe(7);

    const verified = await safeVerifyEmail({ email: "a@b.com" }, { playName: "t" });
    expect(verified.result.deliverable).toBe(true);
    expect(verified.receiptId).toBe(8);
  });

  it("resolves to a found:false sentinel (no throw) when findEmail rejects", async () => {
    findThrow = true;
    const found = await safeFindEmail({ companyDomain: "b.com", fullName: "A" }, { playName: "t" });
    expect(found.result.found).toBe(false);
    expect(found.result.email).toBeNull();
    expect(found.result.cost).toBe(0);
    expect(found.receiptId).toBe(0);
  });

  it("resolves to a deliverable:false sentinel (no throw) when verifyEmail rejects", async () => {
    verifyThrow = true;
    const verified = await safeVerifyEmail({ email: "a@b.com" }, { playName: "t" });
    expect(verified.result.deliverable).toBe(false);
    expect(verified.result.email).toBe("a@b.com");
    expect(verified.result.cost).toBe(0);
    expect(verified.receiptId).toBe(0);
  });
});

describe("safePeopleSearch", () => {
  it("passes through the real result on success", async () => {
    peopleSearchThrow = false;
    const out = await safePeopleSearch({ jobTitles: ["Owner"] }, { playName: "t" });
    expect(out.result.total_found).toBe(1);
    expect(out.result.results[0]?.best_work_email).toBe("pat@b.com");
    expect(out.receiptId).toBe(11);
  });

  it("resolves to an empty result set (no throw) when peopleSearch rejects", async () => {
    peopleSearchThrow = true;
    const out = await safePeopleSearch({ jobTitles: ["Owner"] }, { playName: "t" });
    expect(out.result.results).toEqual([]);
    expect(out.result.total_found).toBe(0);
    expect(out.result.cost).toBe(0);
    expect(out.receiptId).toBe(0);
  });
});

describe("safeCompanySearch", () => {
  it("passes through the real result on success", async () => {
    companySearchThrow = false;
    const out = await safeCompanySearch({ domain: "acme.com" }, { playName: "t" });
    expect(out.result.total_found).toBe(1);
    expect(out.result.results[0]?.name).toBe("Acme");
    expect(out.receiptId).toBe(12);
  });

  it("resolves to an empty result set (no throw) when companySearch rejects", async () => {
    companySearchThrow = true;
    const out = await safeCompanySearch({ domain: "acme.com" }, { playName: "t" });
    expect(out.result.results).toEqual([]);
    expect(out.result.total_found).toBe(0);
    expect(out.result.cost).toBe(0);
    expect(out.receiptId).toBe(0);
  });
});

describe("safeEnrichCompany", () => {
  it("passes through the real result on success", async () => {
    enrichCompanyThrow = false;
    const out = await safeEnrichCompany({ domain: "acme.com" }, { playName: "t" });
    expect(out.result.company.name).toBe("Acme");
    expect(out.receiptId).toBe(13);
  });

  it("resolves to an empty company sentinel (no throw) when enrichCompany rejects", async () => {
    enrichCompanyThrow = true;
    const out = await safeEnrichCompany({ domain: "acme.com" }, { playName: "t" });
    expect(out.result.company).toEqual({});
    expect(out.result.cost).toBe(0);
    expect(out.receiptId).toBe(0);
  });
});

describe("a company lookup that never answers", () => {
  it("gives up after two minutes with the empty sentinel instead of stalling the run", async () => {
    vi.useFakeTimers();
    companyHang = true;
    try {
      const search = safeCompanySearch({ domain: "acme.com" }, { playName: "t" });
      const enrich = safeEnrichCompany({ domain: "acme.com" }, { playName: "t" });
      await vi.advanceTimersByTimeAsync(120_000);
      const searched = await search;
      const enriched = await enrich;
      expect(searched.result.results).toEqual([]);
      expect(enriched.result.company).toEqual({});
      // Still running and maybe charged: the run's cap counts the list price.
      expect(searched.result.cost).toBe(0.01);
      expect(enriched.result.cost).toBe(0.005);
    } finally {
      companyHang = false;
      vi.useRealTimers();
    }
  });
});

describe("the paid cache under the wrappers", () => {
  it("passes the caller's cache options through to the wrapper", async () => {
    cacheArgs.length = 0;
    await safeFindEmail(
      { companyDomain: "b.com", fullName: "A" },
      { playName: "t" },
      { cacheOnly: true },
    );
    await safeVerifyEmail({ email: "a@b.com" }, { playName: "t" }, { fresh: true });
    expect(cacheArgs).toEqual([{ cacheOnly: true }, { fresh: true }]);
  });

  it("a remembered failure or a cache-only miss is the drop sentinel, with no error logged", async () => {
    const { CachedPaidFailureError, PaidCacheMissError } = await import("@oneshot-gtm/core");
    try {
      for (const err of [
        new CachedPaidFailureError("no such person", new Date().toISOString()),
        new PaidCacheMissError("email.find"),
      ]) {
        cacheError = err;
        logged.length = 0;
        const found = await safeFindEmail(
          { companyDomain: "b.com", fullName: "A" },
          { playName: "t" },
        );
        expect(found).toMatchObject({ receiptId: 0, result: { found: false, cost: 0 } });
        const verified = await safeVerifyEmail({ email: "a@b.com" }, { playName: "t" });
        expect(verified).toMatchObject({ receiptId: 0, result: { deliverable: false, cost: 0 } });
        // A remembered failure is a verdict the spine drops, never a platform error it defers.
        if (err instanceof CachedPaidFailureError) {
          expect(found.result.status).toBe("invalid");
          expect(verified.result.status).toBe("invalid");
        }
        expect(logged).not.toContain("error.swallowed");
      }
    } finally {
      cacheError = null;
    }
  });

  it("a genuine throw is logged as swallowed", async () => {
    logged.length = 0;
    findThrow = true;
    try {
      await safeFindEmail({ companyDomain: "b.com", fullName: "A" }, { playName: "t" });
      expect(logged).toContain("error.swallowed");
    } finally {
      findThrow = false;
    }
  });
});

describe("a payment hold under the wrappers", () => {
  const ctx = { playName: "t" };
  const calls = () => [
    safeFindEmail({ companyDomain: "b.com", fullName: "A" }, ctx),
    safeVerifyEmail({ email: "a@b.com" }, ctx),
    safePeopleSearch({ jobTitles: ["Owner"] }, ctx),
    safeCompanySearch({ domain: "acme.com" }, ctx),
    safeEnrichCompany({ domain: "acme.com" }, ctx),
  ];

  it("a call already held is skipped: the drop sentinel, marked held, and a skip event", async () => {
    const { PaymentHeldError } = await import("@oneshot-gtm/core");
    thrown = new PaymentHeldError("k", undefined, { executionUncertain: true, localRefusal: true });
    logged.length = 0;
    try {
      const [found, verified, people, companies, company] = await Promise.all(calls());
      expect(found!.result).toMatchObject({ status: "invalid", found: false, cost: 0 });
      expect(verified!.result).toMatchObject({ status: "invalid", deliverable: false, cost: 0 });
      expect(people!.result).toMatchObject({ status: "error", results: [], cost: 0 });
      expect(companies!.result).toMatchObject({ status: "error", results: [], cost: 0 });
      expect(company!.result).toMatchObject({ status: "error", company: {}, cost: 0 });
      expect([found, verified, people].map((r) => wasHeld(r!))).toEqual([true, true, true]);
      expect(logged.filter((e) => e === "finder.skipped_held")).toHaveLength(5);
      expect(logged).not.toContain("error.swallowed");
    } finally {
      thrown = null;
    }
  });

  it("a new uncertain outcome still throws out of every wrapper", async () => {
    const { PaymentHeldError } = await import("@oneshot-gtm/core");
    const ambiguous = new Error("settlement did not confirm");
    ambiguous.name = "SettlementAmbiguousError";
    try {
      for (const err of [new PaymentHeldError("k", "st_1"), ambiguous]) {
        thrown = err;
        for (const call of calls()) await expect(call).rejects.toBe(err);
      }
    } finally {
      thrown = null;
    }
  });

  it("an ordinary failure is never marked held", async () => {
    findThrow = true;
    try {
      const found = await safeFindEmail({ companyDomain: "b.com", fullName: "A" }, ctx);
      expect(wasHeld(found)).toBe(false);
    } finally {
      findThrow = false;
    }
  });
});

it("surfaces an outstanding people purchase instead of a miss at the local deadline", async () => {
  vi.useFakeTimers();
  peopleHang = true;
  try {
    const pending = safePeopleSearch(
      { companyDomains: ["late.example"], limit: 10 },
      { playName: "test" },
      undefined,
      { stopOnDeadline: true },
    );
    const assertion = expect(pending).rejects.toThrow("peopleSearch is still outstanding");
    await vi.advanceTimersByTimeAsync(120_000);
    await assertion;
  } finally {
    peopleHang = false;
    vi.useRealTimers();
  }
});
