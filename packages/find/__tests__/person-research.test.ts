import { beforeEach, describe, expect, it, vi } from "vitest";

// Person research on queue rows and prospects: the current role from the
// LinkedIn history, the finder's originals kept, the gate re-judged on real
// facts, guarded writes. The Nora fixture: the guest
// list said "| Curious Explorer" at D'oro Group; LinkedIn said Founder &
// Product Owner at BrightLoom.App since Mar 2026, D'ORO ended Oct 2025.

const calls = { research: 0, company: 0, classify: 0, webRead: 0, browser: 0 };
let lastClassifierInput = "";
let liveSession = false;
const patches: Array<{ id: number; patch: Record<string, unknown> }> = [];
const notes: Array<{ id: number; notes: string }> = [];
const statuses: Array<Record<string, unknown>> = [];
const priorities: Array<{ id: number; priority: unknown }> = [];
const prospectWrites: Array<Record<string, unknown>> = [];
const productCache = new Map<string, string>();
let liveRows = new Set<number>([1, 2]);
let icp: string | null = "founders who own their own customer acquisition";
let verdict = '{"verdict":"pass","reason":"Founder of a consumer app, owns acquisition."}';
let researchStatus = "completed";
// When set, the company lookup never answers.
let companyHang = false;
/** What the provider names the person for a URL seed / an email seed (null = no name field). */
let providerNameByUrl: string | null = null;
let providerNameByEmail: string | null = null;
let liveName = "Nora Halloran-Vey";
let pendingRows: unknown[] = [];
/** The provider's top-level `linkedin_url` (null = the field is absent). */
let providerLinkedIn: string | null = null;

const noraResearch = {
  status: "completed",
  result: {
    enrichment: {
      bio: "Solo-built consumer wellness app from 0 to first revenue.",
      location: "London",
      best_work_email: "nora@brightloom.example",
      organizations: [
        {
          name: "Nora's Consultancy",
          title: "Business Consultant",
          startDate: "Oct 2022",
          endDate: "Nov 2024",
          endDate_formatted: { is_current: false },
        },
        {
          name: "BrightLoom.App",
          title: "Founder & Product Owner",
          startDate: "Mar 2026",
          endDate_formatted: { is_current: true },
        },
        {
          name: "D'ORO Group",
          title: "Head of Product and Business Development Manager",
          startDate: "Nov 2024",
          endDate: "Oct 2025",
          endDate_formatted: { is_current: false },
        },
      ],
    },
  },
  cost: 0.05,
};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    loadConfig: () => ({
      ...actual.loadConfig(),
      icpOneLiner: icp,
      linkedinBrowserProfileId: liveSession ? "prof_1" : null,
      linkedinSessionCheckedAt: liveSession ? "2026-09-11T20:00:00.000Z" : null,
      linkedinSessionInvalidAt: null,
      linkedinReadsPerDay: 80,
    }),
    saveConfig: () => {},
    logEvent: () => {},
    getLedger: () => ({
      getCachedEnrichment: () => null,
      setCachedEnrichment: () => {},
      setCachedEnrichmentFailure: () => {},
      countCachedEnrichmentSince: () => 0,
      getProductResearchCache: (key: string) => productCache.get(key) ?? null,
      setProductResearchCache: (key: string, value: string) => productCache.set(key, value),
      patchLiveQueuePayload: (input: { id: number; patch: Record<string, unknown> }) => {
        if (!liveRows.has(input.id)) return false;
        patches.push(input);
        return true;
      },
      setQueueNotes: (input: { id: number; notes: string }) => notes.push(input),
      setQueueStatus: (input: Record<string, unknown>) => statuses.push(input),
      setQueuePriority: (id: number, priority: unknown) => priorities.push({ id, priority }),
      getProspectById: () => null,
      skippedCountry: () => null,
      listPendingQueueAfterId: () => pendingRows,
      mergeProspectDossierHalf: (id: number, half: string, value: unknown, slice?: number) =>
        prospectWrites.push({ kind: "dossier", id, half, value, slice }),
      setProspectCurrentRole: (id: number, patch: unknown) =>
        prospectWrites.push({ kind: "role", id, patch }),
      setProspectIcpVerdict: (id: number, v: string, reason: string | null) =>
        prospectWrites.push({ kind: "verdict", id, verdict: v, reason }),
      updateProspectIdentity: (id: number, patch: unknown) => {
        prospectWrites.push({ kind: "identity", id, patch });
        return true;
      },
    }),
    // The real paid cache sits under the mocked purchase, as it does under the wrapper.
    deepResearchPerson: (
      input: { socialMediaUrl?: string; email?: string },
      _ctx: unknown,
      cache?: Parameters<typeof actual.withPaidCache>[2],
    ) =>
      actual.withPaidCache("research.person", input, cache, async () => {
        calls.research++;
        const name = input.socialMediaUrl ? providerNameByUrl : providerNameByEmail;
        return {
          result: {
            ...noraResearch,
            status: researchStatus,
            result: {
              ...noraResearch.result,
              ...(name ? { full_name: name } : {}),
              ...(providerLinkedIn ? { linkedin_url: providerLinkedIn } : {}),
            },
          },
          receiptId: 7,
        };
      }),
    enrichCompany: (
      input: Record<string, unknown>,
      _ctx: unknown,
      cache?: Parameters<typeof actual.withPaidCache>[2],
    ) =>
      actual.withPaidCache("enrich.company", input, cache, async () => {
        calls.company++;
        if (companyHang) return new Promise<never>(() => {});
        return {
          result: {
            status: "completed",
            company: {
              name: "BrightLoom.App",
              domain: "brightloom.example",
              industry: "Software",
              employee_count: 3,
              founded: 2026,
              description: "Consumer wellness app.",
            },
            cost: 0.005,
          },
          receiptId: 8,
        };
      }),
    browserTask: async () => {
      calls.browser++;
      return {
        result: {
          output: {
            loggedIn: true,
            name: liveName,
            headline: "Founder & Product Owner at BrightLoom.App",
            experience: [
              {
                company: "BrightLoom.App",
                title: "Founder & Product Owner",
                period: "Mar 2026 - Present",
              },
              {
                company: "D'ORO Group",
                title: "Head of Product and Business Development Manager",
                period: "Nov 2024 - Oct 2025",
              },
            ],
          },
          steps: [],
          cost: 0.012,
        },
        receiptId: 11,
      };
    },
    webRead: async ({ url }: { url: string }) => {
      calls.webRead++;
      return { result: { markdown: `first-party ${url}`, cost: 0.01 }, receiptId: 9 };
    },
    deepResearch: async () => ({
      result: { answer: "Consumer wellness app.", sources: [], cost: 0.05 },
      receiptId: 10,
    }),
  };
});

vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: () => "system",
    complete: async (req: { messages: Array<{ role: string; content: string }> }) => {
      calls.classify++;
      lastClassifierInput = req.messages.find((m) => m.role === "user")?.content ?? "";
      return { content: verdict, provider: "t", model: "t" };
    },
  };
});

// Posts are captured on approval, never at row creation (newsfeed.test.ts
// covers that path); the mock records any call so a regression shows.
const newsfeedCalls: Array<{ id: number; remainingUsd?: number }> = [];
vi.mock("../src/_newsfeed.ts", () => ({
  NEWSFEED_COST_ESTIMATE_USD: 0.07,
  captureNewsfeedForQueueRow: async (
    id: number,
    _play: string,
    opts: { remainingUsd?: number },
  ) => {
    newsfeedCalls.push({
      id,
      ...(opts.remainingUsd !== undefined ? { remainingUsd: opts.remainingUsd } : {}),
    });
    return {
      outcome: {
        status: "captured",
        costUsd: 0.07,
        cached: false,
        feed: { url: "", fetchedAt: "", posts: [] },
      },
      attached: true,
    };
  },
}));

const {
  applyPersonResearch,
  applyPersonResearchToProspect,
  companyMatchesDomain,
  deriveCurrentRole,
  dossierFromProviderResult,
  emailMismatchOf,
  hasLiveProfile,
  isGroupHeader,
  normalizeCompany,
  organizationsFromResearch,
  parsePeriod,
  personPayloadPatch,
  personSeedFor,
  personSeedForProspect,
  reconcileOrganizations,
  rejudgePerson,
  researchNewQueueRowPeople,
  researchPerson,
  workEmailDomain,
} = await import("../src/_person-research.ts");
const { _resetLinkedInReadGate } = await import("../src/_linkedin-profile.ts");
const { cleanCompanyName, isPlaceholderCompanyName, isTenureLine, providerTopRole } =
  await import("../src/_linkedin-positions.ts");
const { _resetPaidCache, getSharedDb, paidCacheKey } = await import("@oneshot-gtm/core");

const NORA_URL = "https://www.linkedin.com/in/nora-halloran-vey-cv";
const NORA_EMAIL = "nora.halloran@dorocafe.example";
/** A research.person entry in the paid cache for Nora, under her profile URL and her email. */
function seedResearch(resultJson: string, status: "ok" | "failed" = "ok"): void {
  for (const input of [{ socialMediaUrl: NORA_URL }, { email: NORA_EMAIL }]) {
    getSharedDb().setPaidCache({
      key: paidCacheKey("research.person", input),
      callType: "research.person",
      status,
      resultJson,
      costUsd: 0.05,
    });
  }
}

const noraPayload = {
  name: "Nora Halloran",
  email: "nora.halloran@dorocafe.example",
  company: "D'oro Group",
  companyDomain: "dorocafe.example",
  title: "| Curious Explorer",
  attendeeBio: "Newbie in InfoSec.",
  linkedinUrl: "https://www.linkedin.com/in/nora-halloran-vey-cv/",
  eventTitle: "Builders Night #03",
  icpVerdict: "unclear",
  icpVerdictReason: "unclear-after-enrich: Role text is a personal-brand slogan.",
  fitReason: "Role text is a personal-brand slogan rather than a job function.",
  productResearch: { version: 1, status: "partial", researchedAt: "x", subject: {}, sources: [] },
};

const row = (id: number, status: "pending" | "approved") => ({
  id,
  play_name: "luma-events",
  source: "find:luma-events",
  notes: "Nora Halloran going to Builders Night #03",
  payload_json: JSON.stringify(noraPayload),
  status,
  prospect_id: null,
});

beforeEach(() => {
  calls.research = calls.company = calls.classify = calls.webRead = calls.browser = 0;
  companyHang = false;
  liveSession = false;
  delete process.env["LINKEDIN_SESSION_COOKIE"];
  _resetLinkedInReadGate();
  patches.length = notes.length = statuses.length = priorities.length = prospectWrites.length = 0;
  newsfeedCalls.length = 0;
  productCache.clear();
  _resetPaidCache();
  liveRows = new Set([1, 2]);
  icp = "founders who own their own customer acquisition";
  verdict = '{"verdict":"pass","reason":"Founder of a consumer app, owns acquisition."}';
  researchStatus = "completed";
  providerNameByUrl = null;
  providerNameByEmail = null;
  liveName = "Nora Halloran-Vey";
  pendingRows = [];
  providerLinkedIn = null;
});

const result = (linkedin_url: string) => ({
  status: "completed",
  result: { full_name: "Nora Halloran-Vey", linkedin_url },
});

describe("reconcileOrganizations", () => {
  const live = [
    { name: "New Co", title: "Engineer", startDate: "Jan 2025", current: true },
    { name: "Old Co", title: "Engineer", startDate: "2021", endDate: "2024", current: false },
  ];

  it("a provider's current job at a company the page does not list is not current", () => {
    // The provider's stale job started later than the page's real one, so
    // kept current it would win as the current role.
    const merged = reconcileOrganizations(live, [
      { name: "Left Co", title: "Staff Engineer", startDate: "Jun 2025", current: true },
      { name: "Old Co", title: "Developer", startDate: "2021", current: true },
    ]);
    expect(merged.map((o) => `${o.name}:${o.current}`)).toEqual([
      "New Co:true",
      "Old Co:false",
      "Left Co:false",
    ]);
    expect(deriveCurrentRole(merged).current?.name).toBe("New Co");
  });

  it("no live read leaves the provider's history as it is", () => {
    const provider = [{ name: "Left Co", startDate: "Jun 2025", current: true }];
    expect(reconcileOrganizations([], provider)).toEqual(provider);
  });
});

describe("deriveCurrentRole", () => {
  it("is_current wins, then the latest start among current entries; the history is current-first", () => {
    const { current, organizations } = deriveCurrentRole([
      { name: "Old", startDate: "2019", endDate: "2021", current: false },
      { name: "A", startDate: "2023-01", current: true },
      { name: "B", startDate: "Mar 2026", current: true },
    ]);
    expect(current?.name).toBe("B");
    expect(organizations.map((o) => o.name)).toEqual(["B", "A", "Old"]);
  });

  it("no current entry means no role: the last job someone left is not where they work", () => {
    expect(deriveCurrentRole([{ name: "X", endDate: "2024", current: false }]).current).toBeNull();
    expect(deriveCurrentRole([]).current).toBeNull();
  });

  it("unparseable dates keep the provider's order", () => {
    const { current } = deriveCurrentRole([
      { name: "First", startDate: "long ago", current: true },
      { name: "Second", startDate: "recently", current: true },
    ]);
    expect(current?.name).toBe("First");
  });
});

describe("the work email decides between current roles", () => {
  it("reads a work domain and ignores free mailboxes", () => {
    expect(workEmailDomain("Ana.Ruiz@Northbeam.example")).toBe("northbeam.example");
    expect(workEmailDomain("someone@gmail.com")).toBeNull();
    expect(workEmailDomain("no-at-sign")).toBeNull();
    expect(workEmailDomain(null)).toBeNull();
  });

  it("matches a company to its domain by name, not by suffix or case", () => {
    expect(companyMatchesDomain("Northbeam", "northbeam.example")).toBe(true);
    expect(companyMatchesDomain("Lumen Security", "lumen.example")).toBe(true);
    expect(companyMatchesDomain("Kestrel Group, Inc.", "kestrelgroup.example")).toBe(true);
    expect(companyMatchesDomain("Kestrel Group, Inc.", "northbeam.example")).toBe(false);
    expect(companyMatchesDomain("Stealth Startup", "lumen.example")).toBe(false);
    // Too short to tell apart: never a match.
    expect(companyMatchesDomain("AI", "ai.example")).toBe(false);
  });

  it("a board seat started later does not displace the job at the email's company", () => {
    const orgs = [
      {
        name: "Kestrel Group, Inc.",
        title: "Director Board of Directors",
        startDate: "Oct 2026",
        current: true,
      },
      { name: "Northbeam", title: "Chief AI Officer", startDate: "Aug 2026", current: true },
    ];
    expect(deriveCurrentRole(orgs).current?.name).toBe("Kestrel Group, Inc.");
    const { current, organizations } = deriveCurrentRole(orgs, {
      emailDomain: "northbeam.example",
    });
    expect(current?.name).toBe("Northbeam");
    expect(organizations.map((o) => o.name)).toEqual(["Northbeam", "Kestrel Group, Inc."]);
  });

  it("picks the email's company out of several current side roles", () => {
    const orgs = [
      { name: "Loopwise", startDate: "Aug 2026", current: true },
      { name: "ByteHarbor", startDate: "Feb 2026", current: true },
      { name: "Corvid", title: "Founder & CEO", startDate: "Nov 2025", current: true },
    ];
    expect(deriveCurrentRole(orgs, { emailDomain: "corvid.example" }).current?.name).toBe("Corvid");
    // No current role at the email's company: the latest start still wins.
    expect(deriveCurrentRole(orgs, { emailDomain: "elsewhere.example" }).current?.name).toBe(
      "Loopwise",
    );
  });

  const staleProfileDossier = {
    version: 1 as const,
    status: "complete" as const,
    researchedAt: "2026-10-28T00:00:00.000Z",
    seed: { email: "sam@lumen.example" },
    currentRole: { title: "Co-founder & CEO", company: "Stealth Startup", since: "Sep 2025" },
    organizations: [
      { name: "Stealth Startup", title: "Co-founder & CEO", startDate: "Sep 2025", current: true },
      {
        name: "Earlier Co",
        title: "VP Product",
        startDate: "2020",
        endDate: "2025",
        current: false,
      },
    ],
    company: { domain: "unrelated.example" },
    costUsd: 0,
    cached: true,
  };

  it("keeps the row's company when a stale profile names another and the email lands at the row's", () => {
    const patch = personPayloadPatch(
      {
        email: "sam@lumen.example",
        company: "Lumen Security",
        title: "CEO and co-founder",
      },
      staleProfileDossier,
    );
    expect(patch.company).toBeUndefined();
    expect(patch.title).toBeUndefined();
    expect(patch.companyDomain).toBeUndefined();
    expect(patch.currentRole).toBeUndefined();
    expect(patch.companyFacts).toBeUndefined();
    expect(patch.formerRoles).toContain("Earlier Co");
  });

  it("flags an email that lands at none of their current companies", () => {
    const dossier = {
      ...staleProfileDossier,
      company: { domain: "acme.example" },
      currentRole: { title: "CTO", company: "Acme" },
      organizations: [{ name: "Acme", title: "CTO", startDate: "2026", current: true }],
    };
    const payload = { email: "jo@northwind.example", company: "Globex", title: "VP Engineering" };
    expect(emailMismatchOf(payload, dossier)).toEqual({
      emailDomain: "northwind.example",
      companies: ["Acme"],
    });
    expect(personPayloadPatch(payload, dossier).emailMismatch).toEqual({
      emailDomain: "northwind.example",
      companies: ["Acme"],
    });
  });

  it("does not flag a match by the employer's own domain, a free mailbox, a former employer, or unknown work", () => {
    const meta = {
      ...staleProfileDossier,
      company: { domain: "www.hq-mail.example" },
      organizations: [{ name: "Halcyon", startDate: "2024", current: true }],
    };
    expect(emailMismatchOf({ email: "z@hq-mail.example", company: "Halcyon" }, meta)).toBeNull();
    expect(emailMismatchOf({ email: "z@gmail.com", company: "Halcyon" }, meta)).toBeNull();
    const left = {
      ...staleProfileDossier,
      organizations: [
        { name: "NewCo", startDate: "2026", current: true },
        { name: "OldCo", startDate: "2020", endDate: "2025", current: false },
      ],
    };
    expect(emailMismatchOf({ email: "z@oldco.example", company: "NewCo" }, left)).toBeNull();
    const nothingCurrent = { ...staleProfileDossier, organizations: [] };
    expect(
      emailMismatchOf({ email: "z@elsewhere.example", company: "X" }, nothingCurrent),
    ).toBeNull();
  });

  it("reads a company's own short domain as theirs, until they leave the company", () => {
    const at = (current: boolean) => ({
      ...staleProfileDossier,
      organizations: [
        { name: "Harbor View Dental Group", startDate: "2020", current },
        ...(current ? [] : [{ name: "Acme", startDate: "2026", current: true }]),
      ],
    });
    const row = {
      email: "jo@hvdg.example",
      company: "Harbor View Dental Group",
      companyDomain: "hvdg.example",
    };
    expect(emailMismatchOf(row, at(true))).toBeNull();
    expect(emailMismatchOf(row, at(false))).toMatchObject({ companies: ["Acme"] });
    const listing = { ...row, company: "Harbor View Dental - Austin" };
    expect(emailMismatchOf(listing, at(false))).toMatchObject({ companies: ["Acme"] });
    // Having left a business with a similar name says nothing about this one.
    expect(emailMismatchOf({ ...row, company: "Harbor View Dental Labs" }, at(false))).toBeNull();
    // A comma is part of a name: two firms can share its first word.
    const partners = {
      ...staleProfileDossier,
      organizations: [
        { name: "Baker, Smith & Associates", startDate: "2020", current: false },
        { name: "Baker, Jones & Partners", startDate: "2026", current: true },
      ],
    };
    const firm = { email: "jo@bsa.example", company: "Baker, Smith & Associates" };
    expect(emailMismatchOf({ ...firm, companyDomain: "bsa.example" }, partners)).not.toBeNull();
    // A namesake's address elsewhere is still held.
    expect(emailMismatchOf({ ...row, email: "jo@college.example" }, at(true))).toMatchObject({
      emailDomain: "college.example",
    });
  });

  it("clears a mismatch an earlier read left when the new read matches", () => {
    const patch = personPayloadPatch(
      {
        email: "sam@lumen.example",
        company: "Lumen Security",
        emailMismatch: { emailDomain: "lumen.example", companies: ["Stealth Startup"] },
      },
      staleProfileDossier,
    );
    expect(patch.emailMismatch).toBeNull();
    expect(personPayloadPatch({ name: "x" }, staleProfileDossier)).not.toHaveProperty(
      "emailMismatch",
    );
  });

  it("follows a job change: an ended role at the email's company means they moved", () => {
    const patch = personPayloadPatch(
      { email: "sam@lumen.example", company: "Lumen Security", title: "CEO" },
      {
        ...staleProfileDossier,
        organizations: [
          ...staleProfileDossier.organizations,
          { name: "Lumen Security", startDate: "2023", endDate: "Aug 2025", current: false },
        ],
      },
    );
    expect(patch.company).toBe("Stealth Startup");
  });
});

describe("organizationsFromResearch", () => {
  it("reads the enrich-style shape: period strings, and a dated experience entry beats the headline's dateless one", () => {
    // The shape row #9144's research actually returned (2026-09-11).
    const orgs = organizationsFromResearch({
      status: "completed",
      result: {
        title: "| Curious Explorer",
        company: "D'oro Group",
        experience: [
          {
            title: "Head of Product and Business Development Manager",
            company: "D'oro Group",
            period: "Nov 2024 - Present",
            company_website: "https://dorocafe.example",
          },
          {
            title: "Business Consultant",
            company: "Nora's Consultancy",
            period: "Oct 2022 - Nov 2024",
          },
        ],
        enrichment: {
          title: "| Curious Explorer",
          company: "D'oro Group",
          experience: [
            {
              title: "Head of Product and Business Development Manager",
              company: "D'oro Group",
              period: "Nov 2024 - Present",
            },
          ],
          organizations: [{ name: "D'oro Group", title: "| Curious Explorer" }],
        },
      },
    });
    expect(orgs).toEqual([
      {
        name: "D'oro Group",
        title: "Head of Product and Business Development Manager",
        startDate: "Nov 2024",
        current: true,
      },
      {
        name: "Nora's Consultancy",
        title: "Business Consultant",
        startDate: "Oct 2022",
        endDate: "Nov 2024",
        current: false,
      },
    ]);
    expect(deriveCurrentRole(orgs).current?.title).toBe(
      "Head of Product and Business Development Manager",
    );
    expect(parsePeriod("2019 - 2021")).toEqual({
      startDate: "2019",
      endDate: "2021",
      current: false,
    });
    expect(parsePeriod("Mar 2026 -")).toEqual({ startDate: "Mar 2026", current: true });
  });
});

describe("LinkedIn position strings", () => {
  it("parsePeriod drops the tenure and reads a Present end with anything after it as current", () => {
    expect(parsePeriod("Apr 2026 - Present · ")).toEqual({ startDate: "Apr 2026", current: true });
    expect(parsePeriod("Apr 2026 - Present · 7 mos")).toEqual({
      startDate: "Apr 2026",
      current: true,
    });
    expect(parsePeriod("Jun 2023 - Oct 2023 · 4 mos")).toEqual({
      startDate: "Jun 2023",
      endDate: "Oct 2023",
      current: false,
    });
    expect(parsePeriod("2021 - 2023 · 2 yrs")).toEqual({
      startDate: "2021",
      endDate: "2023",
      current: false,
    });
    expect(parsePeriod("Jan 2025 – Current")).toEqual({ startDate: "Jan 2025", current: true });
  });

  it.each([
    "Full-time",
    "Part-time",
    "Contract",
    "Freelance",
    "Permanent",
    "Self-employed",
    "Internship",
    "Seasonal",
    "Apprenticeship",
    "Temporary",
    "Work Study",
    "Co-op",
    "Casual",
    "undefined",
    "Permanent Full-time",
    "Contract Part-time",
  ])("cleanCompanyName drops a trailing ' · %s'", (type) => {
    expect(cleanCompanyName(`Acme Robotics · ${type}`)).toBe("Acme Robotics");
  });

  it("cleanCompanyName keeps real names and reads placeholders as none", () => {
    expect(cleanCompanyName("undefined")).toBeNull();
    expect(cleanCompanyName("Full-time · 1 yr 9 mos")).toBeNull();
    expect(cleanCompanyName("Acme Robotics · ")).toBe("Acme Robotics");
    // A dot inside a name is part of it.
    expect(cleanCompanyName("Studio · Nine")).toBe("Studio · Nine");
    expect(cleanCompanyName("Acme·Labs")).toBe("Acme·Labs");
    // Working for yourself is somewhere to work.
    expect(cleanCompanyName("Freelance")).toBe("Freelance");
    expect(isPlaceholderCompanyName("Freelance")).toBe(false);
    expect(isPlaceholderCompanyName("Self-employed")).toBe(false);
    expect(isPlaceholderCompanyName("Full-time")).toBe(true);
    expect(isPlaceholderCompanyName("undefined")).toBe(true);
    expect(isPlaceholderCompanyName("Globex")).toBe(false);
  });

  it("recognises a grouped header's tenure line, and nothing else", () => {
    for (const line of [
      "Full-time · 1 yr 9 mos",
      "Permanent Full-time · 3 yrs",
      "undefined · 2 yrs 1 mo",
      "Part-time · 5 mos",
      "Internship · less than a year",
      "4 mos",
    ]) {
      expect(isTenureLine(line)).toBe(true);
    }
    for (const name of ["Globex", "Acme Robotics · Full-time", "Freelance", "2 Sigma Labs"]) {
      expect(isTenureLine(name)).toBe(false);
    }
    expect(isGroupHeader({ title: "Globex", company: "Full-time · 1 yr 9 mos", period: "" })).toBe(
      true,
    );
    expect(isGroupHeader({ title: "", company: "Full-time · 1 yr 9 mos" })).toBe(false);
    expect(isGroupHeader({ title: "CTO", company: "Globex · Full-time" })).toBe(false);
  });

  it("providerTopRole reads a top-level header pair as the company with no title", () => {
    expect(providerTopRole("Globex", "Full-time · 1 yr 9 mos")).toEqual({
      title: null,
      company: "Globex",
    });
    expect(providerTopRole("CTO", "Globex · Full-time")).toEqual({
      title: "CTO",
      company: "Globex",
    });
    expect(providerTopRole("CTO", "undefined")).toEqual({ title: "CTO", company: null });
  });
});

/** Several roles at Initech show as one header, which is all the provider passes on. */
const groupedResult = (experience: unknown[]) => ({
  status: "completed",
  result: {
    title: "Initech",
    company: "Full-time · 1 yr 9 mos",
    experience,
    enrichment: { experience },
  },
});

describe("grouped LinkedIn positions", () => {
  const director = {
    title: "Director of AI",
    company: "Acme Robotics · Full-time",
    period: "Apr 2026 - Present · ",
  };
  const header = { title: "Initech", company: "Full-time · 1 yr 9 mos", period: "" };
  const globex = {
    title: "Staff Engineer",
    company: "Globex · undefined",
    period: "Jun 2023 - Oct 2023 · 4 mos",
  };
  const freelance = { title: "Consultant", company: "Freelance", period: "2021 - 2023 · 2 yrs" };

  it("a header after the current role is history under the company's own name", () => {
    const orgs = organizationsFromResearch(groupedResult([director, header, globex, freelance]));
    expect(orgs).toEqual([
      { name: "Acme Robotics", title: "Director of AI", startDate: "Apr 2026", current: true },
      { name: "Initech", current: false, grouped: true },
      {
        name: "Globex",
        title: "Staff Engineer",
        startDate: "Jun 2023",
        endDate: "Oct 2023",
        current: false,
      },
      // A bare "Freelance" with a period is a real role.
      {
        name: "Freelance",
        title: "Consultant",
        startDate: "2021",
        endDate: "2023",
        current: false,
      },
    ]);
    const { current, organizations } = deriveCurrentRole(orgs);
    expect(current).toMatchObject({ name: "Acme Robotics", title: "Director of AI" });
    expect(organizations.map((o) => o.name)).toEqual([
      "Acme Robotics",
      "Globex",
      "Freelance",
      "Initech",
    ]);
  });

  it("a header at the top is the current company; provider order decides against a later current role", () => {
    const advisor = {
      title: "Advisor",
      company: "Globex · Part-time",
      period: "Jan 2026 - Present",
    };
    const orgs = organizationsFromResearch(groupedResult([header, advisor, globex]));
    expect(orgs[0]).toEqual({ name: "Initech", current: true, grouped: true });
    expect(deriveCurrentRole(orgs).current?.name).toBe("Initech");
    // The work email still decides between current roles.
    expect(deriveCurrentRole(orgs, { emailDomain: "globex.example" }).current).toMatchObject({
      name: "Globex",
      title: "Advisor",
    });
    expect(deriveCurrentRole(orgs, { emailDomain: "initech.example" }).current?.name).toBe(
      "Initech",
    );
  });

  it("a header with its own ended period is history even at the top", () => {
    const ended = { ...header, period: "Jan 2020 - Dec 2021 · 2 yrs" };
    const orgs = organizationsFromResearch(groupedResult([ended, director]));
    expect(orgs).toContainEqual({
      name: "Initech",
      startDate: "Jan 2020",
      endDate: "Dec 2021",
      current: false,
      grouped: true,
    });
    expect(deriveCurrentRole(orgs).current?.name).toBe("Acme Robotics");
  });

  it("roles under a header replace it and take its company when they name none", () => {
    const orgs = organizationsFromResearch(
      groupedResult([
        { title: "Initech", company: "Full-time · 3 yrs", period: "" },
        { title: "Head of Data", company: "Initech", period: "Jan 2025 - Present · 1 yr" },
        { title: "Data Lead", company: "undefined", period: "2023 - 2025 · 2 yrs" },
        { title: "Analyst", company: "Globex · Contract", period: "2020 - 2023" },
      ]),
    );
    expect(orgs).toEqual([
      { name: "Initech", title: "Head of Data", startDate: "Jan 2025", current: true },
      { name: "Initech", title: "Data Lead", startDate: "2023", endDate: "2025", current: false },
      { name: "Globex", title: "Analyst", startDate: "2020", endDate: "2023", current: false },
    ]);
  });

  it("a current header stays when only ended roles follow it at the same company", () => {
    const orgs = organizationsFromResearch(
      groupedResult([
        { title: "Initech", company: "Full-time · 3 yrs", period: "" },
        { title: "Analyst", company: "Initech", period: "2016 - 2017" },
      ]),
    );
    expect(orgs).toEqual([
      { name: "Initech", title: "Analyst", startDate: "2016", endDate: "2017", current: false },
      { name: "Initech", current: true, grouped: true },
    ]);
    expect(deriveCurrentRole(orgs).current?.name).toBe("Initech");
  });

  it("a current header survives an old dated stint at the same company", () => {
    const orgs = organizationsFromResearch(
      groupedResult([
        header,
        { title: "Intern", company: "Globex", period: "2018 - 2019" },
        { title: "Analyst", company: "Initech · Internship", period: "2016 - 2017" },
      ]),
    );
    expect(orgs.map((o) => `${o.name}:${o.current}`)).toEqual([
      "Initech:true",
      "Globex:false",
      "Initech:false",
    ]);
  });

  it("never picks a role whose name is only an employment type or tenure", () => {
    const { current, organizations } = deriveCurrentRole([
      { name: "Full-time · 1 yr 9 mos", title: "Initech", current: true },
      { name: "Full-time", title: "Engineer", startDate: "2026", current: true },
      { name: "Acme Robotics", startDate: "2024", current: true },
    ]);
    expect(current?.name).toBe("Acme Robotics");
    expect(organizations.map((o) => o.name)).toEqual(["Acme Robotics"]);
  });

  const dossier = (seedEmail: string) =>
    dossierFromProviderResult(
      { url: null, email: seedEmail, name: "Jo Park", company: null },
      groupedResult([director, header, globex, freelance]),
      { costUsd: 0, billed: false },
    )!;

  it("no false wrong-company hold, no title overwrite, and former roles without LinkedIn's dots", () => {
    const d = dossier("jo@acmerobotics.example");
    const payload = {
      email: "jo@acmerobotics.example",
      company: "Acme Robotics",
      title: "Director of AI",
      emailMismatch: { emailDomain: "acmerobotics.example", companies: ["Full-time · 1 yr 9 mos"] },
    };
    expect(emailMismatchOf(payload, d)).toBeNull();
    const patch = personPayloadPatch(payload, d);
    expect(patch.emailMismatch).toBeNull();
    expect(patch.title).toBeUndefined();
    expect(patch.company).toBeUndefined();
    expect(patch.currentRole).toBe("Director of AI at Acme Robotics since Apr 2026");
    expect(patch.formerRoles).toBe(
      "Staff Engineer at Globex (Jun 2023–Oct 2023); Consultant at Freelance (2021–2023); Initech",
    );
    expect(patch.formerRoles).not.toContain("·");
  });

  it("moves a stale row to the current role, never to the header's company or tenure", () => {
    const patch = personPayloadPatch(
      { email: "jo@gmail.com", company: "Globex", title: "Staff Engineer" },
      dossier("jo@gmail.com"),
    );
    expect(patch.title).toBe("Director of AI");
    expect(patch.company).toBe("Acme Robotics");
    expect(patch.titleAtFinder).toBe("Staff Engineer");
  });
});

describe("normalizeCompany / personSeedFor", () => {
  it("ignores case, punctuation and legal suffixes", () => {
    expect(normalizeCompany("D'oro Group")).toBe(normalizeCompany("D'ORO"));
    expect(normalizeCompany("Acme, Inc.")).toBe(normalizeCompany("ACME"));
    expect(normalizeCompany("BrightLoom.App")).not.toBe(normalizeCompany("D'ORO Group"));
  });

  it("seeds from a normalised LinkedIn URL, else email + name, else nothing", () => {
    expect(personSeedFor(noraPayload)?.url).toBe("https://linkedin.com/in/nora-halloran-vey-cv");
    expect(personSeedFor({ email: "a@b.dev", name: "Ann" })).toMatchObject({
      url: null,
      email: "a@b.dev",
    });
    expect(personSeedFor({ email: "a@b.dev" })).toBeNull();
    expect(
      personSeedFor({ name: "Ann", sourceProfileUrl: "https://luma.com/user/ann" }),
    ).toBeNull();
  });

  it("seeds an X-sourced row from its twitterUrl (x-reposters, x-amplify-dm)", () => {
    expect(
      personSeedFor({ name: "Nick", handle: "nick_ships", twitterUrl: "https://x.com/nick_ships" })
        ?.url,
    ).toBe("https://x.com/nick_ships");
    expect(
      personSeedFor({
        name: "Nick",
        twitterUrl: "https://x.com/nick_ships",
        linkedinUrl: "https://www.linkedin.com/in/nick",
      })?.url,
    ).toBe("https://linkedin.com/in/nick");
    // a malformed value in one field does not hide the next
    expect(
      personSeedFor({ name: "Nick", twitterUrl: "not a url", githubUrl: "https://github.com/nick" })
        ?.url,
    ).toBe("https://github.com/nick");
  });
});

describe("namesAgree", () => {
  it("folds accents, accepts shared tokens and 4-letter prefixes, and never judges a company-named row", async () => {
    const { namesAgree } = await import("../src/_person-research.ts");
    expect(namesAgree("Matúš Pavliščák", "Matus Pavliscak")).toBe(true);
    expect(namesAgree("Mo Nasir", "Mohammed Nasir")).toBe(true);
    expect(namesAgree("Alex Meza", "Alexander Meza")).toBe(true);
    expect(namesAgree("Filip Kozera", "Rafael Lopez")).toBe(false);
    expect(namesAgree("Edvard Bakken", "Miriam Cameron")).toBe(false);
    expect(namesAgree("ability.ai", "Eugene Vyborov")).toBe(true);
    expect(namesAgree("Nora", "Rafael Lopez")).toBe(true);
    expect(namesAgree("Filip Kozera", null)).toBe(true);
  });
});

describe("researchPerson: the record must be about the person on the row", () => {
  it("retries by email when the profile URL's record names someone else, and uses that result", async () => {
    providerNameByUrl = "Rafael Lopez";
    providerNameByEmail = "Nora Halloran-Vey";
    const { dossier, costUsd } = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: Number.POSITIVE_INFINITY,
      liveProfile: false,
    });
    expect(calls.research).toBe(2);
    expect(dossier.status).toBe("complete");
    expect(dossier.currentRole?.company).toBe("BrightLoom.App");
    expect(costUsd).toBeGreaterThan(0.05);
  });

  it("stops without a patch when the URL names someone else and there is no email to fall back on", async () => {
    providerNameByUrl = "Rafael Lopez";
    const { dossier } = await researchPerson({
      seed: personSeedFor({ ...noraPayload, email: undefined }),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: Number.POSITIVE_INFINITY,
    });
    expect(calls.research).toBe(1);
    expect(calls.browser).toBe(0);
    expect(dossier.status).toBe("unavailable");
    expect(dossier.warning).toMatch(/different person \(Rafael Lopez\)/);
  });

  it("does not judge a business-named seed, and does not retry past the budget", async () => {
    const { seedNamesABusiness } = await import("../src/_person-research.ts");
    expect(
      seedNamesABusiness({ name: "Ridgeway Plumbing Ltd", company: "Ridgeway Plumbing, Ltd." }),
    ).toBe(true);
    expect(seedNamesABusiness({ name: "Nora Halloran", company: "D'oro Group" })).toBe(false);
    providerNameByUrl = "Rafael Lopez";
    const business = await researchPerson({
      seed: personSeedFor({
        name: "Ridgeway Plumbing Ltd",
        company: "Ridgeway Plumbing Ltd",
        linkedinUrl: "https://www.linkedin.com/in/rafa-lopes-x1/",
      }),
      playName: "local-business",
      subject: { queueId: 1 },
      remainingUsd: Number.POSITIVE_INFINITY,
      liveProfile: false,
    });
    expect(calls.research).toBe(1);
    expect(business.dossier.status).toBe("complete");

    calls.research = 0;
    const capped = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 0.06,
      liveProfile: false,
    });
    expect(calls.research).toBe(1);
    expect(capped.dossier.status).toBe("unavailable");
    expect(capped.dossier.warning).toMatch(/different person/);
  });

  it("discards a live page that names someone else and keeps the provider's record", async () => {
    liveSession = true;
    liveName = "Rafael Lopez";
    const { dossier, liveSkipped } = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: Number.POSITIVE_INFINITY,
    });
    expect(calls.browser).toBe(1);
    expect(liveSkipped).toBe("different-person");
    expect(dossier.liveProfile).toBeUndefined();
    expect(dossier.status).toBe("complete");
    expect(dossier.warning).toMatch(/different-person/);
  });
});

describe("researchPerson + personPayloadPatch", () => {
  it("resolves the current role, buys the company record, and corrects the row while keeping the finder's originals", async () => {
    const { dossier, costUsd } = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: Number.POSITIVE_INFINITY,
    });
    expect(dossier.status).toBe("complete");
    expect(dossier.currentRole).toEqual({
      title: "Founder & Product Owner",
      company: "BrightLoom.App",
      since: "Mar 2026",
    });
    expect(dossier.organizations.map((o) => o.name)).toEqual([
      "BrightLoom.App",
      "D'ORO Group",
      "Nora's Consultancy",
    ]);
    expect(dossier.company).toMatchObject({
      domain: "brightloom.example",
      employeeCount: 3,
      founded: 2026,
    });
    expect(dossier.workEmail).toBe("nora@brightloom.example");
    expect(costUsd).toBeCloseTo(0.055, 5);
    expect(calls).toMatchObject({ research: 1, company: 1 });

    const patch = personPayloadPatch(noraPayload, dossier);
    expect(patch.title).toBe("Founder & Product Owner");
    expect(patch.titleAtFinder).toBe("| Curious Explorer");
    expect(patch.company).toBe("BrightLoom.App");
    expect(patch.companyAtFinder).toBe("D'oro Group");
    expect(patch.companyDomain).toBe("brightloom.example");
    expect(patch.companyDomainAtFinder).toBe("dorocafe.example");
    expect(patch.productResearch).toBeNull();
    expect(patch.currentRole).toBe("Founder & Product Owner at BrightLoom.App since Mar 2026");
    expect(patch.companyFacts).toContain("founded 2026");
    expect(patch.formerRoles).toContain("D'ORO Group (Nov 2024–Oct 2025)");
  });

  it("counts a company lookup that ran past its deadline against the budget", async () => {
    companyHang = true;
    vi.useFakeTimers();
    try {
      const pending = researchPerson({
        seed: personSeedFor(noraPayload),
        playName: "luma-events",
        subject: { queueId: 1 },
        remainingUsd: Number.POSITIVE_INFINITY,
      });
      await vi.advanceTimersByTimeAsync(120_000);
      const { dossier, costUsd } = await pending;
      expect(dossier.company).toBeUndefined();
      // Research plus the lookup's list price: it may still be charged.
      expect(costUsd).toBeCloseTo(0.055, 5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a case-only company difference is not a change, and originals are never overwritten on refresh", async () => {
    const { dossier } = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 1,
    });
    const same = personPayloadPatch(
      {
        ...noraPayload,
        company: "BRIGHTLOOM.APP",
        title: "Founder & Product Owner",
        companyDomain: "brightloom.example",
      },
      dossier,
    );
    expect(same.company).toBeUndefined();
    expect(same.title).toBeUndefined();
    expect(same.companyAtFinder).toBeUndefined();
    const refreshed = personPayloadPatch(
      { ...noraPayload, titleAtFinder: "the original", companyAtFinder: "the original co" },
      dossier,
    );
    expect(refreshed.title).toBe("Founder & Product Owner");
    expect(refreshed.titleAtFinder).toBeUndefined();
    expect(refreshed.companyAtFinder).toBeUndefined();
  });

  it("the cost cap stops the paid call before it starts; a cache hit is free", async () => {
    const capped = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 0.01,
    });
    expect(capped.dossier.status).toBe("unavailable");
    expect(capped.dossier.warning).toContain("cost cap");
    expect(calls.research).toBe(0);

    seedResearch(JSON.stringify(noraResearch));
    const cached = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 1,
      enrichCompany: false,
    });
    expect(cached.cached).toBe(true);
    expect(cached.costUsd).toBe(0);
    expect(cached.dossier.status).toBe("partial");
    expect(calls.research).toBe(0);
  });

  it("a failed research call is unavailable, not a row change", async () => {
    researchStatus = "failed";
    const { dossier } = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 1,
    });
    expect(dossier.status).toBe("unavailable");
    expect(personPayloadPatch(noraPayload, dossier)).toEqual({ personResearch: dossier });
  });
});

describe("live LinkedIn tier", () => {
  const providerSaysLeto = {
    ...noraResearch,
    result: {
      enrichment: {
        ...noraResearch.result.enrichment,
        organizations: [
          {
            name: "D'ORO Group",
            title: "Head of Product and Business Development Manager",
            startDate: "Nov 2024",
            endDate_formatted: { is_current: true },
          },
          {
            name: "Old Co",
            title: "Analyst",
            startDate: "2018",
            endDate: "2020",
            endDate_formatted: { is_current: false },
          },
        ],
      },
    },
  };

  it("the live page wins on currency for the companies it lists; provider-only history is kept", async () => {
    process.env["LINKEDIN_SESSION_COOKIE"] = "cookie";
    liveSession = true;
    seedResearch(JSON.stringify(providerSaysLeto));
    const { dossier, costUsd } = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 1,
    });
    expect(calls.browser).toBe(1);
    expect(dossier.currentRole).toEqual({
      title: "Founder & Product Owner",
      company: "BrightLoom.App",
      since: "Mar 2026",
    });
    expect(dossier.organizations.map((o) => `${o.name}:${o.current}`)).toEqual([
      "BrightLoom.App:true",
      "D'ORO Group:false",
      "Old Co:false",
    ]);
    expect(dossier.liveProfile?.url).toContain("linkedin.com/in/nora-halloran-vey-cv");
    expect(costUsd).toBeCloseTo(0.012 + 0.005, 5);
    // The provider's bio stays; the page headline only fills a gap.
    expect(dossier.bio).toBe("Solo-built consumer wellness app from 0 to first revenue.");
  });

  it("does not read without a configured session, and records why", async () => {
    process.env["LINKEDIN_SESSION_COOKIE"] = "cookie";
    liveSession = false; // cookie stored, never checked
    const { dossier } = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 1,
    });
    expect(calls.browser).toBe(0);
    expect(dossier.warning).toBe("live profile skipped: session-unchecked");
    expect(dossier.liveProfile).toBeUndefined();
  });

  it("with no history from the provider, a skipped live read is the reason on record", async () => {
    const nothingKnown = {
      ...noraResearch,
      result: { enrichment: { organizations: [] } },
    };
    const research = async () => {
      seedResearch(JSON.stringify(nothingKnown));
      const { dossier } = await researchPerson({
        seed: personSeedFor(noraPayload),
        playName: "luma-events",
        subject: { queueId: 1 },
        remainingUsd: 1,
      });
      return dossier;
    };
    // No session at all: nobody has anything on this person.
    const unread = await research();
    expect(unread.status).toBe("unavailable");
    expect(unread.warning).toBe("person research returned no organisation history");
    // A session that could not be used: the page was never asked.
    process.env["LINKEDIN_SESSION_COOKIE"] = "cookie";
    liveSession = false;
    const skipped = await research();
    expect(skipped.status).toBe("unavailable");
    expect(skipped.warning).toBe("live profile skipped: session-unchecked");
  });

  it("liveProfile: false skips the read even with a session; a non-LinkedIn seed never reads", async () => {
    process.env["LINKEDIN_SESSION_COOKIE"] = "cookie";
    liveSession = true;
    await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 1,
      liveProfile: false,
    });
    await researchPerson({
      seed: personSeedFor({
        ...noraPayload,
        linkedinUrl: undefined,
        sourceProfileUrl: "https://github.com/nora",
      }),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 1,
    });
    expect(calls.browser).toBe(0);
  });

  it("a live read alone carries the row when the provider failed", async () => {
    process.env["LINKEDIN_SESSION_COOKIE"] = "cookie";
    liveSession = true;
    researchStatus = "failed";
    const { dossier } = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 1,
    });
    expect(dossier.status).not.toBe("unavailable");
    expect(dossier.currentRole?.company).toBe("BrightLoom.App");
  });

  it("a current role read off the live page is complete research without the company record", async () => {
    process.env["LINKEDIN_SESSION_COOKIE"] = "cookie";
    liveSession = true;
    const run = (liveProfile: boolean) =>
      researchPerson({
        seed: personSeedFor(noraPayload),
        playName: "luma-events",
        subject: { queueId: 1 },
        remainingUsd: 1,
        enrichCompany: false,
        liveProfile,
      });
    expect((await run(true)).dossier.status).toBe("complete");
    expect((await run(false)).dossier.status).toBe("partial");
  });
});

describe("rejudgePerson", () => {
  it("re-judges on the researched role and refreshes the fit line on pass", async () => {
    const { dossier } = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 1,
    });
    const patch = personPayloadPatch(noraPayload, dossier);
    const judged = await rejudgePerson({
      playName: "luma-events",
      payload: noraPayload,
      patch,
      icp,
    });
    expect(judged.verdict).toBe("pass");
    expect(judged.patch).toMatchObject({
      icpVerdict: "pass",
      fitReason: "Founder of a consumer app, owns acquisition.",
      fitReasonSource: "person-gate",
    });
    expect(calls.classify).toBe(1);
  });

  it("re-judges an affinity-mode row in affinity mode", async () => {
    const payload = { ...noraPayload, icpAffinity: true };
    const { dossier } = await researchPerson({
      seed: personSeedFor(payload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 1,
    });
    await rejudgePerson({
      playName: "luma-events",
      payload,
      patch: personPayloadPatch(payload, dossier),
      icp,
    });
    expect(JSON.parse(lastClassifierInput).person.affinity).toBe(true);
  });

  it("skips the classifier when the verdict was already pass and nothing changed", async () => {
    const { dossier } = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 1,
    });
    calls.classify = 0;
    const settled = {
      ...noraPayload,
      icpVerdict: "pass",
      title: "Founder & Product Owner",
      company: "BrightLoom.App",
      companyDomain: "brightloom.example",
    };
    const judged = await rejudgePerson({
      playName: "luma-events",
      payload: settled,
      patch: personPayloadPatch(settled, dossier),
      icp,
    });
    expect(judged.verdict).toBeNull();
    expect(calls.classify).toBe(0);
  });
});

describe("applyPersonResearch (queue rows)", () => {
  async function dossierFor() {
    const { dossier } = await researchPerson({
      seed: personSeedFor(noraPayload),
      playName: "luma-events",
      subject: { queueId: 1 },
      remainingUsd: 1,
    });
    return dossier;
  }

  it("patches through the guarded write, re-scores, and re-runs product research for the new domain", async () => {
    const dossier = await dossierFor();
    const ledger = (await import("@oneshot-gtm/core")).getLedger();
    const out = await applyPersonResearch(ledger, row(1, "approved"), dossier, {
      rejudge: true,
      icp,
      remainingUsd: 1,
    });
    expect(out.outcome).toBe("patched");
    expect(out.verdict).toBe("pass");
    expect(patches[0]).toMatchObject({
      id: 1,
      patch: expect.objectContaining({
        title: "Founder & Product Owner",
        titleAtFinder: "| Curious Explorer",
        icpVerdict: "pass",
        productResearch: null,
      }),
    });
    expect(priorities).toHaveLength(1);
    // Second patch: the product research re-run for brightloom.example.
    expect(calls.webRead).toBeGreaterThan(0);
    expect(patches[1]?.patch["productResearch"]).toMatchObject({ version: 1 });
    expect(statuses).toHaveLength(0);
  });

  it("a reject on a pending row rejects it like the finder would; on an approved row it only notes", async () => {
    verdict = '{"verdict":"reject","reason":"Consumer wellness app founder, no business buyer."}';
    const dossier = await dossierFor();
    const ledger = (await import("@oneshot-gtm/core")).getLedger();
    const pending = await applyPersonResearch(ledger, row(1, "pending"), dossier, {
      rejudge: true,
      icp,
      remainingUsd: 1,
    });
    expect(pending.outcome).toBe("rejected");
    expect(statuses[0]).toMatchObject({ id: 1, status: "rejected" });
    expect(String(statuses[0]?.notes)).toMatch(/^auto: role — Consumer wellness/);

    const approved = await applyPersonResearch(ledger, row(2, "approved"), dossier, {
      rejudge: true,
      icp,
      remainingUsd: 1,
    });
    expect(approved.outcome).toBe("patched");
    expect(statuses).toHaveLength(1);
    expect(notes.at(-1)?.notes).toContain("re-judged after research: Consumer wellness");
    expect(patches.find((p) => p.id === 2)?.patch["icpVerdict"]).toBe("reject");
  });

  it("a row that is no longer live is skipped, never rejected", async () => {
    verdict = '{"verdict":"reject","reason":"no"}';
    liveRows = new Set();
    const dossier = await dossierFor();
    const ledger = (await import("@oneshot-gtm/core")).getLedger();
    const out = await applyPersonResearch(ledger, row(1, "pending"), dossier, {
      rejudge: true,
      icp,
      remainingUsd: 1,
    });
    expect(out.outcome).toBe("skipped");
    expect(statuses).toHaveLength(0);
    expect(patches).toHaveLength(0);
  });

  it("an unavailable result is recorded on the row with a note, and nothing else changes", async () => {
    researchStatus = "failed";
    const dossier = await dossierFor();
    const ledger = (await import("@oneshot-gtm/core")).getLedger();
    const out = await applyPersonResearch(ledger, row(1, "pending"), dossier, {
      rejudge: true,
      icp,
      remainingUsd: 1,
    });
    expect(out.outcome).toBe("unavailable");
    expect(patches[0]?.patch).toEqual({
      personResearch: {
        ...dossier,
        warning: dossier.warning,
        liveProfile: null,
        currentRole: null,
        company: null,
        linkedinUrl: null,
      },
    });
    expect(notes[0]?.notes).toContain("person research unavailable");
    expect(calls.classify).toBe(0);
  });
});

describe("researchNewQueueRowPeople", () => {
  it("skips rows that already carry research or have nothing to research; own-source only", async () => {
    pendingRows = [
      { ...row(1, "pending") },
      {
        ...row(2, "pending"),
        payload_json: JSON.stringify({
          ...noraPayload,
          personResearch: {
            version: 1,
            status: "partial",
            researchedAt: "x",
            seed: {},
            organizations: [],
            costUsd: 0,
            cached: false,
          },
        }),
      },
      { ...row(3, "pending"), payload_json: JSON.stringify({ name: "Nobody" }) },
      { ...row(4, "pending"), source: "find:github-stars" },
    ];
    const result = { source: "find:luma-events", costUsd: 0.4, enqueued: 4, sdkCostUsd: 0.4 };
    await researchNewQueueRowPeople({
      afterId: 0,
      result: result as never,
      enabled: true,
      maxCostUsd: 10,
    });
    expect(calls.research).toBe(1);
    expect(patches.map((p) => p.id)).toEqual([1, 1]);
    // research + company + live read; posts wait for approval.
    expect(result.costUsd).toBeCloseTo(0.4 + 0.055 + 0.01 + 0.05, 3);
  });

  it("never captures posts for the rows a finder just created", async () => {
    pendingRows = [row(1, "pending")];
    const result = { source: "find:luma-events", costUsd: 0, enqueued: 1, sdkCostUsd: 0 };
    await researchNewQueueRowPeople({
      afterId: 0,
      result: result as never,
      enabled: true,
      maxCostUsd: 10,
    });
    expect(patches.length).toBeGreaterThan(0);
    expect(newsfeedCalls).toEqual([]);
    expect(result.costUsd).toBeCloseTo(0.055 + 0.01 + 0.05, 3);
  });

  it("does nothing when disabled or when the cap is already spent", async () => {
    pendingRows = [row(1, "pending")];
    const result = { source: "find:luma-events", costUsd: 5, enqueued: 1 };
    await researchNewQueueRowPeople({ afterId: 0, result: result as never, enabled: false });
    await researchNewQueueRowPeople({
      afterId: 0,
      result: result as never,
      enabled: true,
      maxCostUsd: 5,
    });
    expect(calls.research).toBe(0);
  });
});

describe("applyPersonResearchToProspect", () => {
  it("writes the person half, corrects title and company, and re-judges the stored verdict", async () => {
    const prospect = {
      id: 611,
      name: "Nora Halloran",
      company: "D'oro Group",
      email: "nora.halloran@dorocafe.example",
      source: "luma-events",
      source_profile_url: null,
      linkedin_url: "https://www.linkedin.com/in/nora-halloran-vey-cv",
      dossier_json: JSON.stringify({
        person: { status: "completed", profile: { title: "| Curious Explorer" } },
        product: { version: 1, status: "partial", researchedAt: "x", subject: {}, sources: [] },
      }),
      title: "| Curious Explorer",
      icp_verdict: "unclear",
    };
    const { dossier } = await researchPerson({
      seed: personSeedForProspect(prospect),
      playName: "research-prospects",
      subject: { prospectId: 611 },
      remainingUsd: 1,
    });
    const ledger = (await import("@oneshot-gtm/core")).getLedger();
    const out = await applyPersonResearchToProspect(ledger, prospect, dossier, {
      rejudge: true,
      icp,
      dossierSlice: 6000,
    });
    expect(out).toEqual({ outcome: "written", verdict: "pass", roleChanged: true });
    const dossierWrite = prospectWrites.find((w) => w["kind"] === "dossier") as Record<
      string,
      unknown
    >;
    expect(dossierWrite["half"]).toBe("person");
    const half = dossierWrite["value"] as Record<string, unknown>;
    expect(half["title"]).toBe("Founder & Product Owner");
    expect((half["enrichment"] as Record<string, unknown>)["status"]).toBe("completed");
    expect(prospectWrites.find((w) => w["kind"] === "role")).toMatchObject({
      id: 611,
      patch: { title: "Founder & Product Owner", company: "BrightLoom.App" },
    });
    expect(prospectWrites.find((w) => w["kind"] === "verdict")).toMatchObject({ verdict: "pass" });
  });
});

describe("researchMergePatch", () => {
  it("writes dropped optional keys as null so a merge patch removes them", async () => {
    const { researchMergePatch } = await import("../src/_person-research.ts");
    const patch = researchMergePatch({
      status: "complete",
      source: "deepResearchPerson",
      researchedAt: "2026-09-14T10:55:56.464Z",
      seed: { kind: "profile", url: "https://www.linkedin.com/in/x" },
      organizations: [],
      formerRoles: [],
      costUsd: 0,
    } as never);
    expect(patch).toMatchObject({
      warning: null,
      liveProfile: null,
      currentRole: null,
      company: null,
      linkedinUrl: null,
    });
    const live = researchMergePatch({
      status: "complete",
      liveProfile: { url: "https://www.linkedin.com/in/x", readAt: "2026-09-14T10:55:56.464Z" },
      warning: "x",
    } as never);
    expect(live["warning"]).toBe("x");
    expect(live["liveProfile"]).toMatchObject({ url: "https://www.linkedin.com/in/x" });
  });
});

describe("hasLiveProfile", () => {
  it("is true for a prospect half carrying only the flattened liveProfileReadAt, and still for a liveProfile object", () => {
    const readAt = "2026-09-14T10:55:56.464Z";
    expect(hasLiveProfile({ status: "complete", liveProfileReadAt: readAt })).toBe(true);
    expect(hasLiveProfile({ status: "complete", liveProfile: { url: "u", readAt } })).toBe(true);
    expect(hasLiveProfile({ status: "complete", liveProfileReadAt: "" })).toBe(false);
    expect(hasLiveProfile({ status: "complete" })).toBe(false);
    expect(hasLiveProfile(null)).toBe(false);
  });
});

describe("the provider's linkedin_url", () => {
  const githubSeed = {
    url: "https://github.com/nhalloran",
    email: null,
    name: "Nora Halloran",
    company: null,
    title: null,
    domain: null,
  };

  it("is canonicalised to a /in/ profile and dropped when it is not one", async () => {
    const { providerLinkedInUrl } = await import("../src/_person-research.ts");
    expect(providerLinkedInUrl(result("http://linkedin.com/in/Nora-Z/?trk=x"), githubSeed)).toBe(
      "https://www.linkedin.com/in/nora-z",
    );
    expect(providerLinkedInUrl(result("www.linkedin.com/in/nora-z"), githubSeed)).toBe(
      "https://www.linkedin.com/in/nora-z",
    );
    expect(
      providerLinkedInUrl(
        {
          status: "completed",
          result: {
            enrichment: { full_name: "Nora Halloran", linkedin_url: "linkedin.com/in/nh" },
          },
        },
        githubSeed,
      ),
    ).toBe("https://www.linkedin.com/in/nh");
    expect(
      providerLinkedInUrl(result("https://www.linkedin.com/company/acme"), githubSeed),
    ).toBeNull();
    expect(providerLinkedInUrl(result(""), githubSeed)).toBeNull();
    expect(
      providerLinkedInUrl(
        { status: "failed", result: { linkedin_url: "linkedin.com/in/nh" } },
        githubSeed,
      ),
    ).toBeNull();
  });

  it("needs the first and last name to match: a shared surname or no record name is not enough", async () => {
    const { providerLinkedInUrl, namesIdentify } = await import("../src/_person-research.ts");
    expect(namesIdentify("Nora Smith", "Marcus Smith")).toBe(false);
    expect(namesIdentify("Nora Smith", "Nora Smith-Jones")).toBe(true);
    expect(namesIdentify("Matúš Kováč", "Matus Kovac")).toBe(true);
    expect(namesIdentify("Nora", "Nora Smith")).toBe(false);
    expect(namesIdentify(null, "Nora Smith")).toBe(false);
    const url = "https://linkedin.com/in/x";
    expect(
      providerLinkedInUrl(
        { status: "completed", result: { full_name: "Marcus Halloran", linkedin_url: url } },
        githubSeed,
      ),
    ).toBeNull();
    expect(
      providerLinkedInUrl({ status: "completed", result: { linkedin_url: url } }, githubSeed),
    ).toBeNull();
  });

  it("is dropped when the record names someone else, or the seed names a business", async () => {
    const { providerLinkedInUrl } = await import("../src/_person-research.ts");
    const other = {
      status: "completed",
      result: { full_name: "Marcus Brandt", linkedin_url: "https://linkedin.com/in/mbrandt" },
    };
    expect(providerLinkedInUrl(other, githubSeed)).toBeNull();
    const business = { ...githubSeed, name: "Acme Plumbing", company: "Acme Plumbing" };
    expect(
      providerLinkedInUrl(
        { status: "completed", result: { linkedin_url: "https://linkedin.com/in/owner" } },
        business,
      ),
    ).toBeNull();
  });

  it("a GitHub-seeded research lands it on the dossier", async () => {
    providerLinkedIn = "https://www.linkedin.com/in/nora-halloran-vey-cv/";
    providerNameByUrl = "Nora Halloran-Vey";
    const { dossier } = await researchPerson({
      seed: githubSeed,
      playName: "github-stars",
      subject: { queueId: 1 },
      remainingUsd: 1,
    });
    expect(dossier.linkedinUrl).toBe("https://www.linkedin.com/in/nora-halloran-vey-cv");
  });

  it("fills an empty payload linkedinUrl and never replaces one the finder set", async () => {
    const dossier = {
      version: 1 as const,
      status: "partial" as const,
      researchedAt: "2026-09-27T00:00:00.000Z",
      seed: {},
      organizations: [],
      linkedinUrl: "https://www.linkedin.com/in/nh",
      costUsd: 0,
      cached: true,
    };
    expect(personPayloadPatch({ name: "Nora Halloran" }, dossier).linkedinUrl).toBe(
      "https://www.linkedin.com/in/nh",
    );
    expect(
      personPayloadPatch({ linkedinUrl: "https://www.linkedin.com/in/finder-pick" }, dossier)
        .linkedinUrl,
    ).toBeUndefined();
    expect(
      personPayloadPatch({}, { ...dossier, status: "unavailable" }).linkedinUrl,
    ).toBeUndefined();
  });

  it("fills a prospect's linkedin_url through the write-once identity update", async () => {
    providerLinkedIn = "https://linkedin.com/in/nora-halloran-vey-cv";
    providerNameByUrl = "Nora Halloran-Vey";
    const prospect = {
      id: 612,
      name: "Nora Halloran",
      company: "D'oro Group",
      email: "nora.halloran@dorocafe.example",
      source: "github-stars",
      source_profile_url: "https://github.com/nhalloran",
      linkedin_url: null,
      dossier_json: null,
      title: null,
      icp_verdict: null,
    };
    const { dossier } = await researchPerson({
      seed: personSeedForProspect(prospect),
      playName: "research-prospects",
      subject: { prospectId: 612 },
      remainingUsd: 1,
    });
    const ledger = (await import("@oneshot-gtm/core")).getLedger();
    await applyPersonResearchToProspect(ledger, prospect, dossier, { rejudge: false, icp });
    expect(prospectWrites.find((w) => w["kind"] === "identity")).toEqual({
      kind: "identity",
      id: 612,
      patch: { linkedin_url: "https://www.linkedin.com/in/nora-halloran-vey-cv" },
    });
  });

  it("dossierFromProviderResult carries it for a finder that already paid", async () => {
    const { dossierFromProviderResult } = await import("../src/_person-research.ts");
    const dossier = dossierFromProviderResult(
      { url: "https://x.com/nh", email: null, name: "Nora Halloran", company: null },
      {
        ...noraResearch,
        result: {
          ...noraResearch.result,
          full_name: "Nora Halloran",
          linkedin_url: "linkedin.com/in/nh",
        },
      },
      { costUsd: 0.05, billed: true },
    );
    expect(dossier?.linkedinUrl).toBe("https://www.linkedin.com/in/nh");
    expect(dossier?.currentRole?.company).toBe("BrightLoom.App");
  });
});

describe("researchPerson cacheOnly", () => {
  const seed = {
    url: "https://www.linkedin.com/in/nora-halloran-vey-cv",
    email: "nora.halloran@dorocafe.example",
    name: "Nora Halloran",
    company: "D'oro Group",
    title: null,
    domain: "dorocafe.example",
  };

  it("with nothing cached, buys nothing and says so", async () => {
    const out = await researchPerson({
      seed,
      playName: "research-queue",
      subject: { queueId: 1 },
      remainingUsd: 0,
      cacheOnly: true,
    });
    expect(out.notCached).toBe(true);
    expect(out.costUsd).toBe(0);
    expect(calls.research).toBe(0);
  });

  it("re-derives from the cache with no provider, live or company call, whatever the budget", async () => {
    liveSession = true;
    seedResearch(
      JSON.stringify({
        ...noraResearch,
        result: {
          ...noraResearch.result,
          full_name: "Nora Halloran",
          linkedin_url: "linkedin.com/in/nh",
        },
      }),
    );
    const out = await researchPerson({
      seed,
      playName: "research-queue",
      subject: { queueId: 1 },
      remainingUsd: 0,
      cacheOnly: true,
    });
    expect(out.notCached).toBeUndefined();
    expect(out.costUsd).toBe(0);
    expect(out.dossier.currentRole?.company).toBe("BrightLoom.App");
    expect(out.dossier.linkedinUrl).toBe("https://www.linkedin.com/in/nh");
    expect(calls).toMatchObject({ research: 0, company: 0, browser: 0 });
  });

  it("an expired or corrupt entry is a miss, never a paid call", async () => {
    seedResearch("{not json");
    const corrupt = await researchPerson({
      seed,
      playName: "research-queue",
      subject: { queueId: 1 },
      remainingUsd: 10,
      cacheOnly: true,
    });
    expect(corrupt.notCached).toBe(true);
    expect(calls.research).toBe(0);
  });

  it("a cached record that names someone else is not retried by email with a paid call", async () => {
    seedResearch(
      JSON.stringify({
        ...noraResearch,
        result: { ...noraResearch.result, full_name: "Marcus Brandt" },
      }),
    );
    const out = await researchPerson({
      seed,
      playName: "research-queue",
      subject: { queueId: 1 },
      remainingUsd: 10,
      cacheOnly: true,
    });
    expect(calls.research).toBe(0);
    expect(out.costUsd).toBe(0);
    expect(out.dossier.status).toBe("unavailable");
    expect(out.dossier.warning).toContain("different person");
  });

  it("re-derives a grouped-position record already bought: title, company, role line and hold, nothing billed", async () => {
    seedResearch(
      JSON.stringify({
        status: "completed",
        result: {
          full_name: "Nora Halloran",
          title: "D'oro Group",
          company: "Full-time · 1 yr",
          experience: [
            {
              title: "Founder & Product Owner",
              company: "BrightLoom.App · Full-time",
              period: "Mar 2026 - Present · 8 mos",
            },
            { title: "D'oro Group", company: "Full-time · 1 yr", period: "" },
            {
              title: "Business Consultant",
              company: "Nora's Consultancy · Self-employed",
              period: "Oct 2022 - Nov 2024 · 2 yrs 2 mos",
            },
          ],
        },
        cost: 0.05,
      }),
    );
    const out = await researchPerson({
      seed,
      playName: "research-queue",
      subject: { queueId: 1 },
      remainingUsd: 0,
      cacheOnly: true,
    });
    expect(out.dossier.currentRole).toEqual({
      title: "Founder & Product Owner",
      company: "BrightLoom.App",
      since: "Mar 2026",
    });
    // An earlier read held the row for a "company" that was the header's tenure line.
    const held = {
      ...row(1, "approved"),
      payload_json: JSON.stringify({
        ...noraPayload,
        emailMismatch: { emailDomain: "dorocafe.example", companies: ["Full-time · 1 yr"] },
      }),
    };
    // What research-queue --cache-only does with it: no re-judge, no budget.
    const ledger = (await import("@oneshot-gtm/core")).getLedger();
    const applied = await applyPersonResearch(ledger, held, out.dossier, {
      rejudge: false,
      remainingUsd: 0,
    });
    expect(applied.outcome).toBe("patched");
    expect(applied.patch).toMatchObject({
      title: "Founder & Product Owner",
      company: "BrightLoom.App",
      currentRole: "Founder & Product Owner at BrightLoom.App since Mar 2026",
      emailMismatch: null,
      formerRoles: "Business Consultant at Nora's Consultancy (Oct 2022–Nov 2024); D'oro Group",
    });
    expect(calls).toMatchObject({ research: 0, company: 0, browser: 0, classify: 0 });
    expect(out.costUsd).toBe(0);
  });

  it("keeps a stored live read of the page; reads nothing", async () => {
    process.env["LINKEDIN_SESSION_COOKIE"] = "cookie";
    liveSession = true;
    const run = (cacheOnly: boolean) =>
      researchPerson({
        seed: personSeedFor(noraPayload),
        playName: "research-queue",
        subject: { queueId: 1 },
        remainingUsd: cacheOnly ? 0 : 1,
        ...(cacheOnly ? { cacheOnly: true } : {}),
      });
    // Nothing stored for the page yet: no live profile, and no skip on record.
    seedResearch(JSON.stringify(noraResearch));
    const before = await run(true);
    expect(before.dossier.liveProfile).toBeUndefined();
    expect(before.dossier.warning).toBeUndefined();
    expect(calls.browser).toBe(0);
    // A paid read stores the page; the cache-only re-derive uses it again.
    await run(false);
    expect(calls.browser).toBe(1);
    const after = await run(true);
    expect(calls.browser).toBe(1);
    expect(after.costUsd).toBe(0);
    expect(after.dossier.liveProfile?.url).toContain("nora-halloran-vey-cv");
    expect(after.dossier.organizations.map((o) => `${o.name}:${o.current}`)).toEqual([
      "BrightLoom.App:true",
      "D'ORO Group:false",
      "Nora's Consultancy:false",
    ]);
    // The stored read is used again with no account or session connected.
    delete process.env["LINKEDIN_SESSION_COOKIE"];
    liveSession = false;
    const disconnected = await run(true);
    expect(calls.browser).toBe(1);
    expect(disconnected.dossier.liveProfile?.url).toContain("nora-halloran-vey-cv");
  });

  it("a negative cache entry is not research", async () => {
    seedResearch("{}", "failed");
    const out = await researchPerson({
      seed,
      playName: "research-queue",
      subject: { queueId: 1 },
      remainingUsd: 0,
      cacheOnly: true,
    });
    expect(out.notCached).toBe(true);
  });
});
