import { beforeEach, expect, it, vi } from "vitest";
const complete = vi.fn();
vi.mock("@oneshot-gtm/intel", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel")),
  complete: (...args: unknown[]) => complete(...args),
}));
const { generateReplyOptions } = await import("../src/reply-options.ts");
const { buildDraftSystemPrompt, buildDraftUserPrompt, lintLinkedInDrafts, repairInstruction } =
  await import("../src/reply-options-rules.ts");

// A connection note answered with "Definitely": all three options must ask
// about them, never pitch.
const dossier = JSON.stringify({
  person: {
    source: "deepResearchPerson",
    title: "Head of Platform",
    company: "Lumenrail",
    currentRole: "Head of Platform at Lumenrail since Mar 2026",
    companyFacts:
      "Lumenrail · Logistics software · 40 employees — routes freight for regional carriers",
    organizations: [],
  },
});
const input = {
  channel: "linkedin" as const,
  founder: "Founder",
  founderCalendarUrl: "",
  primaryWorkspace: "test",
  primaryProduct: "Northwind runs back-office jobs for you",
  primaryBrief: "Northwind runs back-office jobs. https://northwind.example",
  secondaryProducts: [],
  prospect: { name: "Mara Quist", company: "Lumenrail", title: "Head of Platform", profileUrl: "" },
  dossier,
  priorOutreach: [],
  thread: [
    {
      direction: "outbound" as const,
      body: "hey Mara - building in data tooling. Would be good to connect.",
      at: "2026-12-01T10:00:00Z",
    },
    { direction: "inbound" as const, body: "Definitely", at: "2026-12-02T10:00:00Z" },
  ],
  casualTexture: false,
  founderVoice: "Short and plain",
  intent: "interested",
  offer: { offer: "Reconcile last month's carrier invoices", steps: "", return: "" },
  productName: "Northwind",
  acknowledgement: {
    text: "Definitely",
    recentPosts: ["- 2026-11-28: Moving our dispatch board off spreadsheets this quarter"],
    postsCapturedAt: "2026-11-29T08:00:00.000Z",
  },
};
const curiousMoves = {
  direct: "curious-role",
  technical: "curious-post",
  warm: "curious-company",
};

beforeEach(() => complete.mockReset());

it("puts role, company and post hooks in the prompt and drops the interest directive", () => {
  const user = buildDraftUserPrompt(input);
  expect(user).toContain(
    'ACKNOWLEDGEMENT (their latest message asks for nothing; CURIOUS MODE applies): "Definitely"',
  );
  expect(user).toContain("role: Head of Platform at Lumenrail since Mar 2026");
  expect(user).toContain("company: Lumenrail · Logistics software");
  expect(user).toContain("Moving our dispatch board off spreadsheets");
  // A stored capture can be months old: the prompt carries its date and today's.
  expect(user).toMatch(/RECENT POSTS \(.*captured 2026-11-29; today is \d{4}-\d{2}-\d{2}/);
  expect(user).not.toContain("INTENT DIRECTIVE");
  // The founder's own note sets the register when nothing else of theirs is in the thread.
  expect(user).toContain("YOUR REGISTER IN THIS THREAD: lowercase-casual");
  const system = buildDraftSystemPrompt("linkedin", { curious: true });
  expect(system).toContain("CURIOUS MODE");
  expect(system).toContain("curious-post");
  expect(buildDraftSystemPrompt("linkedin")).not.toContain("CURIOUS MODE");
});

it("asks a plain question when nothing about them is known", () => {
  const user = buildDraftUserPrompt({
    ...input,
    dossier: "",
    prospect: { ...input.prospect, company: "", title: "" },
    acknowledgement: { text: "Definitely", recentPosts: [] },
  });
  expect(user).toContain("CURIOUS HOOKS: none known beyond the thread; use curious-open");
  expect(buildDraftUserPrompt({ ...input, acknowledgement: null })).toContain("INTENT DIRECTIVE");
});

it("flags a pitch, a missing question and length in curious options", () => {
  const flags = lintLinkedInDrafts(
    {
      direct: "Northwind handles that end to end. What are you working on?",
      technical: "how's the dispatch board move going?",
      warm: "Our platform scopes one workflow as a first step and runs it for you, so you can check the result against last month and then decide together with your team what comes next",
    },
    curiousMoves,
    input,
  );
  expect(flags.perVariant.direct).toContain("curious-pitch");
  expect(flags.perVariant.technical).toEqual([]);
  expect(flags.perVariant.warm).toEqual(
    expect.arrayContaining(["curious-pitch", "curious-question", "curious-long"]),
  );
  expect(flags.set).toEqual([]);
  // A link is a pitch here, even one from the brief.
  const link = lintLinkedInDrafts(
    {
      direct: "what's next at Lumenrail? https://northwind.example",
      technical: "b",
      warm: "c",
    },
    curiousMoves,
    input,
  );
  expect(link.perVariant.direct).toContain("curious-pitch");
});

it("needs different hooks only while the input supports three", () => {
  const same = { direct: "curious-role", technical: "curious-role", warm: "curious-open" };
  const drafts = {
    direct: "what's on your plate at Lumenrail?",
    technical: "how's the new platform role treating you?",
    warm: "what are you focused on right now?",
  };
  expect(lintLinkedInDrafts(drafts, same, input).set).toContain("same-move");
  const bare = {
    ...input,
    dossier: "",
    prospect: { ...input.prospect, company: "", title: "" },
    acknowledgement: { text: "Definitely", recentPosts: [] },
  };
  const open = { direct: "curious-open", technical: "curious-open", warm: "curious-open" };
  expect(
    lintLinkedInDrafts(
      {
        direct: "what are you focused on right now?",
        technical: "what's taking most of your week right now?",
        warm: "what are you focused on these days?",
      },
      open,
      bare,
    ).set,
  ).toEqual([]);
  // Menu moves in a pleasantry thread mean the model read it as a real message.
  expect(
    lintLinkedInDrafts(drafts, { direct: "answer", technical: "ask", warm: "peer" }, input)
      .perVariant.direct,
  ).not.toContain("curious-question");
});

it("repairs a pitched curious set once, and keeps the better one", async () => {
  const first = {
    read: "a pleasantry",
    direct: "Northwind runs one workflow end to end. Want a pilot?",
    technical: "how's the dispatch board move going?",
    warm: "what's the main thing on your plate at Lumenrail right now?",
    moves: curiousMoves,
  };
  const second = { ...first, direct: "how long have you been leading platform at Lumenrail?" };
  complete
    .mockResolvedValueOnce({ content: JSON.stringify(first) })
    .mockResolvedValueOnce({ content: JSON.stringify(second) });
  const out = await generateReplyOptions(input);
  expect(complete).toHaveBeenCalledTimes(2);
  const repair = complete.mock.calls[1]![0].messages.at(-1).content as string;
  expect(repair).toContain("CURIOUS MODE: drop every product mention");
  expect(repair).not.toContain("PRODUCT BRIEF terms");
  expect(complete.mock.calls[0]![0].messages[0].content).toContain("CURIOUS MODE");
  expect(out.drafts.direct).toBe(second.direct);
  expect(out.flags.perVariant.direct).toEqual([]);
  expect(
    repairInstruction(
      { perVariant: { direct: [], technical: [], warm: [] }, set: ["same-move"] },
      curiousMoves,
    ),
  ).toContain("Every option declares a curious hook");
});
