import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { QueueRowView } from "@oneshot-gtm/shared-types";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { labelSummary } from "../src/components/AudienceResultsSection.tsx";
import { RowAudience } from "../src/components/queue/RowAudience.tsx";
import { AudiencesSection } from "../src/components/setup/AudiencesSection.tsx";
import type { SetupCfg } from "../src/components/setup/types.ts";
import {
  audienceDrafts,
  audienceSectionErrors,
  audienceSectionRequest,
  audienceSectionValues,
  audienceValues,
  newAudience,
  sharePercent,
  unreachable,
} from "../src/lib/audienceSettings.ts";

const audiences = [
  {
    id: "no-finance",
    name: "No finance team",
    who: "Owners",
    jobTitles: ["Owner", "Managing Director"],
    firm: { without: ["Controller"] },
    offerId: "one",
  },
  { id: "finance", name: "Finance team", who: "Finance leads", angles: "a // b", share: 2 },
];
const offer = { id: "one", name: "Offer one", problem: "p", question: "q", work: "w", verify: "v" };
const wrap = (node: React.ReactNode, client = new QueryClient()) =>
  renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);

describe("Audiences section", () => {
  it("sends back what it was given", () => {
    expect(audienceSectionRequest(audienceSectionValues({ audiences }))).toEqual({ audiences });
    expect(audienceSectionRequest(audienceSectionValues({}))).toEqual({ audiences: [] });
  });

  it("gives each new audience an id of its own when it is added, whatever its name becomes", () => {
    const [one, two] = [newAudience(), newAudience()];
    expect(one.id).toMatch(/^audience-[0-9a-f]{8}$/);
    expect(one.id).not.toBe(two.id);
    const sent = audienceSectionRequest(audienceValues([{ ...one, name: "Finance", who: "x" }]));
    expect(sent.audiences).toEqual([{ id: one.id, name: "Finance", who: "x" }]);
  });

  it("keeps a title that has a comma in it", () => {
    const comma = [{ ...audiences[0]!, jobTitles: ["Vice President, Finance", "CFO"] }];
    const values = audienceSectionValues({ audiences: comma });
    const edited = audienceValues([{ ...audienceDrafts(values)[0]!, share: "3" }]);
    expect(audienceSectionRequest(edited).audiences![0]!.jobTitles).toEqual(comma[0]!.jobTitles);
  });

  it.each([
    [{ name: "" }, "New audience: Give it a name."],
    [{ who: " " }, "A: Describe who it is."],
    [{ rule: "with" as const }, "A: List the titles the company rule checks."],
    [{ rule: "with" as const, firmTitles: "a\nb\nc\nd\ne" }, "at most 4 titles"],
    [{ share: "0" }, "A: Share is a number above 0"],
    [{ share: "" }, "A: Share is a number above 0"],
  ])("holds the save on %j", (patch, error) => {
    const values = audienceValues([{ ...newAudience(), name: "A", who: "x", ...patch }]);
    expect(audienceSectionErrors(values).audiences).toContain(error);
  });

  it("says when an audience can get nobody, and what each share comes to", () => {
    const drafts = audienceDrafts(audienceSectionValues({ audiences: audiences.toReversed() }));
    expect(unreachable(drafts, 0)).toBeNull();
    expect(unreachable(drafts, 1)).toContain("Finance team takes every company first");
    expect([0, 1].map((i) => sharePercent(drafts, i))).toEqual(["67%", "33%"]);
    expect(sharePercent([{ ...newAudience(), share: "x" }], 0)).toBeNull();
  });

  it("renders each audience with the workspace's offers to pick from", () => {
    const html = wrap(
      <AudiencesSection
        cfg={{ audiences, offers: [offer] } as unknown as SetupCfg}
        sources={{}}
        onDirtyChange={() => {}}
      />,
    );
    expect(html).toContain("Owner\nManaging Director");
    expect(html).toContain("Offer one");
    expect(html).toContain("Move up");
    expect(html).toContain("nobody found is not proof");
  });
});

describe("a queue row's audience", () => {
  const render = (row: Partial<QueueRowView>, cfg: object = { audiences }) => {
    const client = new QueryClient();
    client.setQueryData(["setup"], { cfg });
    return wrap(<RowAudience row={{ id: 1, status: "pending", ...row } as QueueRowView} />, client);
  };

  it("offers the audiences on a pending row, with what placed the company", () => {
    const html = render({ payload: { audience: "finance", audienceEvidence: "has a Controller" } });
    expect(html).toContain("<select");
    expect(html).toMatch(/<option value="finance" selected="">Finance team/);
    expect(html).toContain("Company: has a Controller");
  });

  it("only names it once the row was decided, and names one that is gone by its id", () => {
    const html = render({ status: "sent", payload: { audience: "old-one" } });
    expect(html).not.toContain("<select");
    expect(html).toContain("old-one");
    const pending = render({ payload: { audience: "old-one" } });
    expect(pending).toContain('<option value="old-one" selected="">old-one (removed)</option>');
    expect(pending).toContain('<option value="">None</option>');
  });

  it("still lets a row leave the last audience once it is removed", () => {
    const html = render({ payload: { audience: "old-one" } }, {});
    expect(html).toContain("old-one (removed)");
    expect(html).toContain('<option value="">None</option>');
  });

  it("shows nothing in a workspace without audiences", () => {
    expect(render({ payload: {} }, {})).toBe("");
  });
});

it("sums up reply labels by name", () => {
  expect(
    labelSummary([
      { label: "interested", count: 2 },
      { label: null, count: 1 },
    ]),
  ).toBe("2 Interested · 1 not labelled");
});
