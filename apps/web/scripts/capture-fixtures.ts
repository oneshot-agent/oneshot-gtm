/**
 * Capture the demo API as a static tree, for the build that oneshot-gtm.com
 * vendors at /demo.
 *
 * Prereqs, from the repo root, against a home of its own so the screenshot
 * install at ~/.oneshot-gtm-demo is left alone:
 *
 *   bun run cli -- demo seed --home ~/.oneshot-gtm-demo-site
 *   ONESHOT_GTM_HOME=~/.oneshot-gtm-demo-site bun run cli -- find score-prospects --scope all
 *   bun run cli -- demo ui   --home ~/.oneshot-gtm-demo-site --port 3141 --no-browser
 *   bun run --cwd apps/web capture
 *
 * Capture reads the seed's anchor from that home's marker. CAPTURE_HOME names
 * the home when it is not ~/.oneshot-gtm-demo-site, and CAPTURE_PORT the port.
 *
 * The scoring pass is not optional. `demo seed` leaves every row's priority
 * null, and a queue with no scores is missing the chip a real install shows
 * against every pending row. It reads stored payloads only: no network, no LLM,
 * no spend, and the numbers are the scorer's own.
 *
 * Seed with no --now so the ledger is anchored at the moment of capture. The
 * screenshots pin their anchor because a re-shoot has to match an earlier take;
 * this has the opposite requirement. A ledger anchored weeks back reports zero
 * sends and zero spend in every seven-day window on the Today page, which is a
 * demo that opens on an empty room.
 *
 * WHAT THIS WRITES IS PUBLISHED. The seeded install is fictional by
 * construction: Mira Vance, tracepoint.dev, placeholder credentials, but the
 * server still answers three questions about the machine it is running on:
 * /workspace enumerates the operator's OTHER workspaces by name, home and port,
 * and /doctor and /setup quote absolute paths. Those are scrubbed below, and
 * then a guard re-reads the whole tree and refuses to leave anything behind
 * that still looks like a home directory. The guard is the part that matters:
 * scrubbing is a list someone has to keep current, and a list is exactly the
 * thing that goes stale the day an endpoint gains a field.
 *
 * A reused demo home can hold real calls, briefs and settings, so briefs, call
 * histories, timeline calls, the Calls list's call facts and /onboarding are
 * rebuilt from the seed (by its marker's anchor), and sent LinkedIn text stays
 * only where the seed sent those words, as do timeline bodies. /me, /members and
 * /calls/me are constants; the guard refuses any phone outside 555-0100 to 555-0199.
 */

import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  CALL_OUTCOMES,
  type CadenceSequenceView,
  type CallListResponse,
  type CallListRow,
  type CallRecordView,
  type CallsMeResponse,
  type MembersView,
  type OnboardingStatus,
  type PersonView,
  type ProspectTimelineEvent,
} from "@oneshot-gtm/shared-types";
import { DEMO_CALLS, demoCallStartedAt } from "../../cli/src/demo/calls.ts";
import { buildDemoDataset, type DemoDataset } from "../../cli/src/demo/dataset.ts";
import { DEMO_MARKER } from "../../cli/src/demo/seed.ts";
import { fixturePath } from "../src/api/fixturePath.ts";
import { DEMO_QUEUE_LIMIT } from "../src/lib/queue-helpers.ts";

const PORT = process.env["CAPTURE_PORT"] ?? "3141";
const API = `http://127.0.0.1:${PORT}/api`;
const OUT = join(import.meta.dirname, "..", "fixtures");

/** What every absolute path in a captured response is rewritten to. */
const PLACEHOLDER_HOME = "/home/founder/.oneshot-gtm";

const HOME = homedir();

// the seeds
//
// Every path an api client read can produce, with the parameters the routes
// actually pass. Anything parameterised by data. A receipt id, a play chip on
// the queue's filter bar: is discovered from the responses instead, in
// `expand` below, so the captured set is the set the UI can reach rather than a
// cross-product mostly made of combinations no click produces.

const SEEDS = [
  "/home",
  "/me",
  "/onboarding",
  "/calls",
  "/calls/me",
  "/doctor",
  "/workspace",
  "/triggers",
  "/packs",
  "/plays",
  "/inbox",
  "/replies",
  "/meetings",
  "/setup",
  "/members",
  "/setup/domains",
  "/direct-mail",
  "/linkedin/invites",
  "/linkedin/touched",

  // Cadences: the "show all" toggle. `sinceRun` is only reachable from a link a
  // finished run writes, and no run can finish here.
  "/cadences",
  "/cadences?all=1",

  // Receipts: three call sites, three limits.
  "/receipts?limit=16",
  "/receipts?limit=200",
  "/receipts?limit=500",

  // The queue page's LearningProposalsCard (#813): the unfiltered history
  // plus one document per kind filter, and the approved-guidance list.
  "/learning/proposals?status=all",
  "/learning/proposals?kind=preference&status=all",
  "/learning/proposals?kind=prospect_angle&status=all",
  "/learning/proposals?kind=campaign_angle&status=all",
  "/learning/proposals?kind=icp&status=all",
  "/learning/guidance",

  // Prospects: one document (the whole seeded ledger) and the page
  // searches, sorts and pages it client-side (client.ts `prospectSearch`).
  "/queue/search?limit=500",

  // Measure: all-time, 30d, 7d. The three range buttons.
  "/measure/cac",
  "/measure/rocs",
  "/measure/rocs-by-goal",
  "/measure/linkedin",
  "/measure/cac?sinceDays=30",
  "/measure/rocs?sinceDays=30",
  "/measure/rocs-by-goal?sinceDays=30",
  "/measure/linkedin?sinceDays=30",
  "/measure/cac?sinceDays=7",
  "/measure/rocs?sinceDays=7",
  "/measure/rocs-by-goal?sinceDays=7",
  "/measure/linkedin?sinceDays=7",

  // The sparkline series. The page clamps its window to [7, 90] before asking,
  // so all-time and 30d both resolve to 30 and only two URLs exist.
  "/measure/spend-series?sinceDays=30",
  "/measure/spend-series?sinceDays=7",
  // Prospects per day: always the last seven days, whatever the range.
  "/measure/funnel?days=7",

  // Queue: one document per status, pending split and order, at
  // DEMO_QUEUE_LIMIT. Every /queue read in the demo (the table's pages, its
  // Show and Channel filters, the Today strip, the nav's alert dot) is cut
  // from one of these client-side (client.ts `queue`, `demoQueuePage`). The
  // play options come from whatever each returns, which is how the UI builds
  // them too.
  ...["", "pending", "approved", "rejected", "sent", "expired"].flatMap((status) =>
    (status === "pending" ? ["", "exclude", "only"] : [""]).flatMap((offerSkip) =>
      ["", "ranked", "newest", "oldest"].map((order) => {
        const q = new URLSearchParams();
        if (status) q.set("status", status);
        if (offerSkip) q.set("offerSkip", offerSkip);
        q.set("limit", String(DEMO_QUEUE_LIMIT));
        if (order) q.set("order", order);
        return `/queue?${q.toString()}`;
      }),
    ),
  ),
];

/** URLs a response makes reachable that no static list could know about. */
function expand(url: string, body: unknown): string[] {
  if (typeof body !== "object" || body === null) return [];

  if (url === "/calls") {
    const data = body as {
      due: Array<{ prospectId: number; playName: string | null }>;
      list: Array<{ prospectId: number; playName: string | null }>;
    };
    return [...data.due, ...data.list].flatMap((row) => {
      const q = new URLSearchParams({ prospectId: String(row.prospectId) });
      if (row.playName) q.set("playName", row.playName);
      // Not the person pane: the cadence and queue walks reach every seeded
      // person's, and main() checks that they did.
      return [`/prospects/${row.prospectId}/calls`, `/calls/brief?${q}`];
    });
  }

  // Expanded histories and reply threads read the prospect's invitation state.
  if (url.startsWith("/cadences") || url === "/replies" || /^\/queue\/\d+$/.test(url)) {
    const data = body as {
      cadences?: Array<{
        prospectId: number;
        playName: string;
        nextStepChannel: string;
        status: string;
      }>;
      threads?: Array<{ prospectId: number | null }>;
      prospect?: { id: number } | null;
    };
    const ids = new Set([
      ...(data.cadences ?? []).map((c) => c.prospectId),
      ...(data.threads ?? []).map((t) => t.prospectId),
      data.prospect?.id,
    ]);
    const known = [...ids].filter((id): id is number => id != null);
    return [
      ...known.map((id) => `/prospects/${id}/linkedin-friend`),
      // The person pane a cadence or reply thread opens, by prospect.
      ...known.map((id) => `/person?prospect=${id}`),
      ...(data.cadences ?? []).flatMap((c) => [
        `/cadences/${c.prospectId}/drafts?play=${encodeURIComponent(c.playName)}`,
        `/cadences/${c.prospectId}/sequence?play=${encodeURIComponent(c.playName)}`,
      ]),
      ...(data.cadences ?? [])
        .filter((c) => c.status === "active" && c.nextStepChannel === "direct_mail")
        .map(
          (c) =>
            `/direct-mail?prospectId=${c.prospectId}&playName=${encodeURIComponent(c.playName)}`,
        ),
    ];
  }

  if (url.startsWith("/receipts?")) {
    const { receipts } = body as { receipts?: Array<{ id: number }> };
    // Clicking a row opens its detail. Every row is clickable, so every row's
    // detail is part of the demo.
    return (receipts ?? []).map((r) => `/receipts/${r.id}`);
  }

  if (url.startsWith("/queue/search?")) {
    const { rows, total } = body as {
      rows?: Array<{ id: number; prospect?: { id: number } | null }>;
      total?: number;
    };
    // The demo searches this one document client-side, so it has to hold the
    // whole seeded queue. The server clamps `limit` (to 200 today), so compare
    // against the total it reports rather than the limit we asked for.
    if (typeof total === "number" && total > (rows ?? []).length) {
      throw new Error(
        `/queue/search fixture holds ${(rows ?? []).length} of ${total} rows — the seed outgrew the server's page cap`,
      );
    }
    // Every row opens a detail drawer and the person pane, by row and by prospect.
    return (rows ?? []).flatMap((r) => {
      const paths = [
        `/queue/${r.id}`,
        `/queue/${r.id}/dossier`,
        `/queue/${r.id}/drafts`,
        `/person?queue=${r.id}`,
      ];
      if (r.prospect) paths.push(`/person?prospect=${r.prospect.id}`);
      return paths;
    });
  }

  if (url.startsWith("/queue?") && !url.includes("play=")) {
    const { rows, approvedByPlay, playCounts } = body as {
      rows?: Array<{ playName: string }>;
      approvedByPlay?: Record<string, unknown>;
      playCounts?: Record<string, unknown>;
    };
    // queue.tsx builds its play options from every play with rows under the
    // status, the rows on the page, and any play holding approved rows, so
    // those are the options a visitor can pick.
    const plays = new Set([
      ...Object.keys(playCounts ?? {}),
      ...(rows ?? []).map((r) => r.playName),
      ...Object.keys(approvedByPlay ?? {}),
    ]);
    const [, query = ""] = url.split("?");
    return [...plays].map((play) => {
      const q = new URLSearchParams(query);
      q.set("play", play);
      return `/queue?${q.toString()}`;
    });
  }

  return [];
}

// scrubbing

/**
 * /workspace is the one response that has to be rebuilt rather than edited.
 *
 * It returns the workspace registry, which is a list of every install on the
 * machine: the real default, and any named workspace, each with its home and
 * port. Rewriting the paths would still publish the names. The demo is one
 * install and cannot start another, so it ships as one entry.
 *
 * The port moves to 3030 with it. 3141 is a capture detail, and the header
 * prints it to a visitor as though it were where the dashboard lives.
 */
function scrubWorkspace(body: unknown): unknown {
  const { current } = body as { current?: { name: string } };
  const one = {
    name: current?.name ?? "demo",
    home: PLACEHOLDER_HOME,
    port: 3030,
    isCurrent: true,
    isDefault: true,
    running: true,
    verified: true,
  };
  return { current: { name: one.name, home: one.home, port: one.port }, workspaces: [one] };
}

/**
 * Two passes, and the order is the whole point.
 *
 * The demo home goes first and lands on the placeholder whole, so
 * ~/.oneshot-gtm-demo-site reads as a plain install rather than as a demo home
 * nested inside one. Whatever absolute path is left after that belongs to the
 * machine and not to the install, so it collapses to the placeholder's parent.
 */
/** A path as it can appear in raw JSON: literal, and backslash-escaped. */
function pathForms(p: string): string[] {
  return [p, p.replaceAll("\\", "\\\\")];
}

function scrubText(text: string, demoHome: string): string {
  // Both spellings, because this runs over the raw JSON body: a Windows home
  // arrives as C:\\Users\\… with the backslashes escaped, and searching only
  // for the literal path would walk straight past it.
  let out = text;
  for (const form of pathForms(demoHome)) out = out.split(form).join(PLACEHOLDER_HOME);
  for (const form of pathForms(HOME)) out = out.split(form).join("/home/founder");
  return out;
}

/** Returned for a URL the demo has nothing saved for; no file is written. */
export const NO_FIXTURE = Symbol("no fixture");

// the seed's own data

/** The demo home and the anchor its seed was built from (its marker's `anchor=`). */
export interface DemoSource {
  home: string;
  anchor: Date;
}

/** The anchor `demo seed` wrote into the home's marker; null when there is none. */
export async function readSeedAnchor(home: string): Promise<Date | null> {
  const marker = await readFile(join(home, DEMO_MARKER), "utf8").catch(() => "");
  const iso = /^anchor=(.+)$/m.exec(marker)?.[1]?.trim();
  const anchor = iso ? new Date(iso) : null;
  return anchor && Number.isFinite(anchor.getTime()) ? anchor : null;
}

const datasets = new Map<string, DemoDataset>();

/** What the seed wrote, rebuilt: the dataset is deterministic for an anchor. */
function seedData(anchor: Date): DemoDataset {
  const key = anchor.toISOString();
  let data = datasets.get(key);
  if (!data) {
    data = buildDemoDataset(anchor);
    datasets.set(key, data);
  }
  return data;
}

const SEEDED = new Map(DEMO_CALLS.map((c) => [c.prospectId, c]));
const LOGGED = DEMO_CALLS.filter((c) => c.call);

/** A seeded call as the ledger would show it, numbered in seed order. */
function seededCalls(prospectId: number, anchor: Date): CallRecordView[] {
  return LOGGED.flatMap((c, i) =>
    c.prospectId === prospectId && c.call
      ? [
          {
            id: i + 1,
            prospectId,
            playName: c.playName,
            member: null,
            startedAt: demoCallStartedAt(anchor, c.call),
            durationSec: c.call.durationSec,
            outcome: c.call.outcome,
            note: c.call.note,
            provider: "tel" as const,
            transcriptStatus: "none" as const,
            transcript: null,
            suggestion: null,
          },
        ]
      : [],
  );
}

/** Whether the server's ledger holds the seed built from `anchor`: its first logged call, to the second. */
export async function servesSeed(anchor: Date): Promise<boolean> {
  // Trigger poll times are the anchor to the millisecond: two homes seeded the
  // same day still differ here, where call times only carry the day.
  const res = await fetch(`${API}/triggers`).catch(() => null);
  if (!res?.ok) return false;
  const { triggers } = (await res.json()) as {
    triggers: Array<{ name: string; lastPolledAt: string | null }>;
  };
  const live = new Map(triggers.map((t) => [t.name, t.lastPolledAt]));
  const seeded = seedData(anchor).triggers;
  return seeded.length > 0 && seeded.every((t) => live.get(t.name) === t.lastPolledAt);
}

/** Whether the seed wrote this body: that play's step by its index, or the person's seeded reply. */
function seedWroteBody(prospectId: number, event: ProspectTimelineEvent, anchor: Date): boolean {
  const data = seedData(anchor);
  const steps = data.sequenceEvents.filter(
    (e) => e.prospectId === prospectId && e.playName === event.playName,
  );
  if (event.kind === "sequence")
    return steps.some(
      (e) =>
        e.stepIndex === event.stepIndex &&
        (JSON.parse(e.metadataJson) as { body?: unknown }).body === event.body,
    );
  if (event.kind !== "reply" || steps.length === 0) return false;
  const email = data.prospects.find((p) => p.id === prospectId)?.email;
  const inbox = data.fixtures["inbox.json"] as { emails?: Array<{ from?: string; body?: string }> };
  return (inbox.emails ?? []).some(
    (m) => !!email && m.from?.endsWith(`<${email}>`) && m.body === event.body,
  );
}

/** A person's timeline: live calls swapped for the seeded ones, bodies the seed did not write emptied. */
function seededTouches(
  prospectId: number | null | undefined,
  touches: ProspectTimelineEvent[],
  anchor: Date,
  withCalls: boolean,
): ProspectTimelineEvent[] {
  const rest: ProspectTimelineEvent[] = [];
  for (const t of touches) {
    if (t.kind === "call" || t.channel === "call") continue;
    const seeded = !t.body || (prospectId != null && seedWroteBody(prospectId, t, anchor));
    rest.push(seeded ? t : { ...t, body: "" });
  }
  if (!withCalls || prospectId == null) return rest;
  const calls = seededCalls(prospectId, anchor).map(
    (c): ProspectTimelineEvent => ({
      at: c.startedAt,
      kind: "call",
      label: `call · ${CALL_OUTCOMES.find((o) => o.outcome === c.outcome)?.title.toLowerCase()}`,
      detail: null,
      playName: c.playName,
      channel: "call",
      call: {
        id: c.id,
        outcome: c.outcome,
        durationSec: c.durationSec,
        note: c.note,
        member: c.member,
      },
    }),
  );
  // Newest first, as the server orders it; a stable sort keeps its ties.
  return [...calls, ...rest].toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** A SQLite `datetime('now')` stamp or an ISO one, in ms. */
const stampMs = (at: string) =>
  Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(at) ? `${at.replace(" ", "T")}Z` : at);

/** The person's last touch in the seed: a sent step, LinkedIn message or call, as the list reads it. */
function seededLastTouch(prospectId: number, anchor: Date): string | null {
  const data = seedData(anchor);
  const times = [
    ...data.sequenceEvents
      .filter(
        (e) => e.prospectId === prospectId && ["sent", "delivered", "replied"].includes(e.status),
      )
      .map((e) => stampMs(e.createdAt)),
    ...data.fixtures["linkedin-replies.json"].threads
      .filter((t) => t.prospectId === prospectId)
      .flatMap((t) => t.messages.filter((m) => m.direction === "outbound"))
      .map((m) => Date.parse(m.at)),
    ...seededCalls(prospectId, anchor).map((c) => Date.parse(c.startedAt)),
  ];
  return times.length > 0 ? `${new Date(Math.max(...times)).toISOString().slice(0, 19)}Z` : null;
}

/**
 * The Calls page from the seed. A live row is kept only for a seeded person
 * on their seeded number, and only its display fields (who, local time,
 * metrics, rank reason) pass through; the number, play, last call and last
 * touch are the seed's.
 */
function seededCallList(body: CallListResponse, anchor: Date): CallListResponse {
  const rows: CallListRow[] = [];
  for (const live of [...body.due, ...body.list]) {
    const seeded = SEEDED.get(live.prospectId);
    if (
      !seeded ||
      live.phone !== seeded.phone ||
      rows.some((r) => r.prospectId === seeded.prospectId)
    )
      continue;
    const last = seededCalls(seeded.prospectId, anchor)[0];
    rows.push({
      prospectId: seeded.prospectId,
      name: live.name,
      title: live.title,
      company: live.company,
      roleGroup: live.roleGroup,
      ...(live.staff != null ? { staff: live.staff } : {}),
      ...(live.sites != null ? { sites: live.sites } : {}),
      phone: seeded.phone,
      queueId: null,
      local: live.local,
      playName: null,
      currentStep: null,
      enrolledAt: null,
      section: "list",
      reason: live.reason,
      lastTouchAt: seededLastTouch(seeded.prospectId, anchor),
      lastCall: last ? { outcome: last.outcome, at: last.startedAt } : null,
    });
  }
  return {
    enabled: body.enabled,
    dialMode: "tel",
    window: body.window,
    due: [],
    list: rows,
    readOnly: true,
  };
}

/** Onboarding as the seed's config answers it; the key flags are the seed's placeholders. */
function seededOnboarding(anchor: Date): OnboardingStatus {
  const cfg = seedData(anchor).config as Record<string, unknown>;
  const text = (key: string) => (typeof cfg[key] === "string" ? cfg[key].trim() : "");
  const context = {
    founderName: text("founderName"),
    productDomain: text("productDomain"),
    productOneLiner: text("productOneLiner"),
    icpOneLiner: text("icpOneLiner"),
  };
  const businessMissing = [
    !context.founderName && "Founder name",
    !context.productDomain && "Website",
    !context.productOneLiner && "Product description",
  ].filter((m): m is string => !!m);
  // A demo never verifies its AI connection: the key is a placeholder.
  const missing = [
    ...businessMissing,
    ...(context.icpOneLiner ? [] : ["Target customer"]),
    "Verified AI connection",
  ];
  return {
    ready: false,
    missing,
    nextStep: businessMissing.length ? 1 : context.icpOneLiner ? 3 : 2,
    aiVerified: false,
    verifiedAt: null,
    deferred: false,
    autoOpen: false,
    demo: true,
    context,
    provider: (text("llmProvider") || "openrouter") as OnboardingStatus["provider"],
    model: text("llmModel"),
    credentials: { openrouter: true, openai: false, anthropic: false, proxy: false },
  };
}

/** The text of a LinkedIn touch the seed itself sent at this step; null for none. */
function seededLinkedInText(
  prospectId: number,
  playName: string,
  stepIndex: number,
  anchor: Date,
): string | null {
  const event = seedData(anchor).sequenceEvents.find(
    (e) =>
      e.prospectId === prospectId &&
      e.playName === playName &&
      e.stepIndex === stepIndex &&
      e.channel === "linkedin",
  );
  if (!event) return null;
  const meta = JSON.parse(event.metadataJson) as { body?: unknown; note?: unknown };
  return typeof meta.body === "string"
    ? meta.body
    : typeof meta.note === "string"
      ? meta.note
      : null;
}

export async function captureBody(url: string, demo: DemoSource): Promise<unknown> {
  const { anchor } = demo;
  // The seed writes no draft versions: any here were written in this home.
  if (/^\/queue\/\d+\/drafts$/.test(url) || /^\/cadences\/\d+\/drafts\?/.test(url))
    return { versions: [] };
  // The member's phone is real; the demo publishes none.
  if (url === "/calls/me")
    return {
      bridgeReady: false,
      phone: { phone: null, status: "none", validationCode: null, verifiedAt: null, error: null },
      record: "ask",
    } satisfies CallsMeResponse;
  // A reused demo home can retain real members and allowed hosts after reseeding.
  if (url === "/members" || url === "/me") {
    const currentMember = {
      email: "mira@tracepoint.dev",
      name: "Mira Vance",
      role: "owner" as const,
    };
    if (url === "/me") return currentMember;
    return {
      members: [{ ...currentMember, addedAt: "2026-01-01T00:00:00.000Z" }],
      allowedHosts: [],
      currentMember,
    } satisfies MembersView;
  }
  // Live config can hold the operator's own business and keys.
  if (url === "/onboarding") return seededOnboarding(anchor);
  // Never asked of the server: a workspace named "demo" outside demo mode
  // would write a brief with the model.
  if (url.startsWith("/calls/brief?")) {
    const q = new URLSearchParams(url.split("?")[1]);
    const seeded = SEEDED.get(Number(q.get("prospectId")));
    const play = q.get("playName");
    return seeded && (!play || play === seeded.playName) ? { brief: seeded.brief } : NO_FIXTURE;
  }
  const history = /^\/prospects\/(\d+)\/calls$/.exec(url);
  if (history) return { calls: seededCalls(Number(history[1]), anchor) };

  const res = await fetch(API + url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const body: unknown = JSON.parse(scrubText(await res.text(), demo.home));
  if (url === "/workspace") return scrubWorkspace(body);
  if (url === "/calls") return seededCallList(body as CallListResponse, anchor);
  const sequence = /^\/cadences\/(\d+)\/sequence\?/.exec(url);
  if (sequence) {
    const view = body as CadenceSequenceView;
    const id = Number(sequence[1]);
    const play = new URLSearchParams(url.split("?")[1]).get("play") ?? "";
    // Only touches the seed sent, word for word. Upcoming steps and a pending
    // invite are read from this home's plan and sends, so none is published.
    return {
      linkedInSent: view.linkedInSent.filter(
        (sent) => sent.text === seededLinkedInText(id, play, sent.stepIndex, anchor),
      ),
      invite: null,
      upcoming: [],
    } satisfies CadenceSequenceView;
  }
  if (url.startsWith("/person?")) {
    const person = body as PersonView;
    return {
      ...person,
      touches: seededTouches(person.prospect?.id, person.touches, anchor, true),
    };
  }
  // The detail drawer lists no calls of its own, only their bare channel events.
  if (/^\/queue\/\d+$/.test(url)) {
    const detail = body as { prospect?: { id: number } | null; timeline?: ProspectTimelineEvent[] };
    if (detail.timeline)
      return {
        ...detail,
        timeline: seededTouches(detail.prospect?.id, detail.timeline, anchor, false),
      };
  }
  return body;
}

// the walk

async function main(): Promise<void> {
  if (PORT === "3030") {
    console.error("Refusing to capture from :3030 — that is the real install on the real ledger.");
    process.exit(1);
  }

  const probe = await fetch(`${API}/workspace`).catch(() => null);
  if (!probe?.ok) {
    console.error(`No API on :${PORT}. Seed and launch a demo home first; see the header comment.`);
    process.exit(1);
  }
  const { current } = (await probe.json()) as { current?: { name: string; home: string } };
  if (current?.name !== "demo") {
    // `demo ui` sets ONESHOT_GTM_WORKSPACE=demo. Anything else on this port is
    // a real workspace, and its ledger has real prospects in it.
    console.error(`:${PORT} is workspace "${current?.name}", not a demo install. Refusing.`);
    process.exit(1);
  }

  // The server prints its home as a placeholder, so the home is named here.
  const home = process.env["CAPTURE_HOME"] ?? join(HOME, ".oneshot-gtm-demo-site");
  const anchor = await readSeedAnchor(home);
  if (!anchor || !(await servesSeed(anchor))) {
    console.error(
      `:${PORT} is not serving the seed in ${home} (no anchor in its ${DEMO_MARKER}, or another home). Set CAPTURE_HOME to the home demo ui runs on.`,
    );
    process.exit(1);
  }
  const demo: DemoSource = { home, anchor };

  // Capture into a sibling of this run's own and swap it in only once the walk
  // and the guard pass, so a failed capture leaves the last verified set.
  const next = await mkdtemp(`${OUT}.partial-`);

  const queue = [...SEEDS];
  const seen = new Set<string>();
  let bytes = 0;
  let documents = 0;

  try {
    while (queue.length > 0) {
      const url = queue.shift();
      if (url == null || seen.has(url)) continue;
      seen.add(url);

      const body = await captureBody(url, demo);
      if (body === NO_FIXTURE) continue;

      const file = join(next, fixturePath(url));
      await mkdir(dirname(file), { recursive: true });
      const json = JSON.stringify(body);
      await writeFile(file, json);
      bytes += json.length;
      documents++;

      for (const more of expand(url, body)) {
        if (!seen.has(more)) queue.push(more);
      }
    }

    // The Calls page opens each person's pane, captured by the other walks.
    const panes = DEMO_CALLS.filter((c) => !seen.has(`/person?prospect=${c.prospectId}`));
    if (panes.length > 0)
      throw new Error(
        `no person pane captured for call prospect(s) ${panes.map((c) => `#${c.prospectId}`).join(", ")}`,
      );

    await writeFile(
      join(next, "capture.json"),
      JSON.stringify({ capturedAt: new Date().toISOString(), documents }, null, 2),
    );

    // The same seed from start to end: a reseed mid-walk would mix two.
    if (!(await servesSeed(anchor))) throw new Error("the demo home was reseeded during capture");
    if (!(await guard(next))) throw new Error("the captured tree failed the leak guard");
  } catch (err) {
    await rm(next, { recursive: true, force: true }).catch(() => {});
    console.error(
      `${(err as Error).message}\nNothing replaced; the previous fixtures are unchanged.`,
    );
    process.exit(1);
  }

  try {
    await install(next);
  } catch (err) {
    // install() moves any previous set back itself; only the new tree is left.
    await rm(next, { recursive: true, force: true }).catch(() => {});
    console.error(`${(err as Error).message}\nCould not install the new fixtures.`);
    process.exit(1);
  }

  console.log(`${documents} documents, ${(bytes / 1024).toFixed(0)} KB, in ${OUT}`);
}

/**
 * Put a verified tree at OUT. The previous set is moved aside, not deleted,
 * until the new one is in place, and is moved back if that fails.
 */
async function install(next: string): Promise<void> {
  const previous = `${next}.previous`;
  const hadPrevious = await rename(OUT, previous).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return false;
      throw err;
    },
  );
  try {
    await rename(next, OUT);
  } catch (err) {
    if (hadPrevious) {
      try {
        await rename(previous, OUT);
      } catch (restoreErr) {
        throw new Error(
          `Installing failed (${(err as Error).message}) and the previous fixtures could not be moved back (${(restoreErr as Error).message}). They are in ${previous}: move that directory to ${OUT}.`,
          { cause: restoreErr },
        );
      }
    }
    throw err;
  }
  if (hadPrevious)
    await rm(previous, { recursive: true, force: true }).catch((err: Error) =>
      console.warn(`Installed, but ${previous} is left over: ${err.message}`),
    );
}

/**
 * Phone numbers in `text` outside the range set aside for fiction: +1, an area
 * code, 555-0100 to 555-0199. Compact E.164, `+` international with spaces or
 * dashes, and US-style (415) 555-0142 / (415)555-0142 / 415-555-0142 / 415.555.0142.
 * Also national numbers with a trunk prefix: 020 7123 4567, 030/12345678.
 */
export function phoneLeaks(text: string): string[] {
  // Phones are JSON strings: read each one decoded, so escapes and newlines
  // are text, and numeric values (ids, counts) are never read as phones.
  const leaks = new Set<string>();
  for (const str of text.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
    let value = str[0];
    try {
      value = String(JSON.parse(str[0]));
    } catch {}
    for (const phone of phonesIn(value)) leaks.add(phone);
  }
  return [...leaks];
}

// A national number with a trunk prefix (020 7123 4567, 030/12345678), split by
// any run of normalizePhone's separators. Letters may follow only as an
// extension: x12, ext. 12.
const SEPARATORS = "[\\s./()-]*";
const TRUNK_PREFIXED = new RegExp(
  `(?<![\\w+])\\(?0(?:${SEPARATORS}\\d){9,10}(?=\\s*(?<extension>x|ext\\.?|extension|;\\s*ext=|#)\\s*\\d{1,6}(?!\\w)|(?!\\w))`,
  "gi",
);

const DAY_OR_MONTH = "(?:0?[1-9]|[12]\\d|3[01])";
const YEAR = "(?:19|20)\\d{2}";
const dayFirst = (group: number, year: string) =>
  `${DAY_OR_MONTH}([-./])${DAY_OR_MONTH}\\${group}${year}`;
/** One date, 01.05.2026 or 2026-05-01; `group` numbers its two separator captures. */
const date = (group: number): string =>
  `(?:${dayFirst(group, YEAR)}|${YEAR}([-./])${DAY_OR_MONTH}\\${group + 1}${DAY_OR_MONTH})`;
// Dates standing alone or glued into a range (2026-12-01/2026-12-14): inside a
// longer run of digit groups they are part of a number written in pairs.
const DATE_RUN = `${date(1)}(?:[-./]${date(3)})*(?![-./]?\\d)`;
const DATES = new RegExp(`(?<!\\d[-./]?)${DATE_RUN}`, "g");
const SHORT_DATE_PAIR = new RegExp(
  `(?<!\\d[-./]?)${dayFirst(1, "\\d{2}")}\\s+${dayFirst(2, "\\d{2}")}(?![-./]?\\d)`,
  "g",
);
// In a lookahead, so one that starts inside another is read too: 10.30.00.
const CLOCK_OR_AMOUNT =
  /(?=((?:(?<![\d:])(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:[.,]\d+)?)?|(?<!\d)\d+[.,]\d+)(?!\d)))/g;
const CURRENCY_PREFIX = new RegExp(
  `(?:\\p{Sc}|\\b(?:${Intl.supportedValuesOf("currency").join("|")}))\\s*$`,
  "u",
);

const onDay = (y: number, m: number, d: number): boolean =>
  m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();

/** Whether every date in a DATES match is on the calendar, read day or month first. */
function onCalendar(dates: string): boolean {
  const n = (dates.match(/\d+/g) ?? []).map(Number);
  for (let i = 0; i < n.length; i += 3) {
    const [a, b, c] = [n[i] ?? 0, n[i + 1] ?? 0, n[i + 2] ?? 0];
    const year = c < 100 ? 2000 + c : c;
    if (!(a > 31 ? onDay(a, b, c) : onDay(year, b, a) || onDay(year, a, b))) return false;
  }
  return true;
}

const span = (part: RegExpExecArray): [number, number] => [part.index, part.index + part[0].length];

/** Numbers in one string outside the fiction range; widest pattern first. */
function phonesIn(value: string): string[] {
  const dates = [...value.matchAll(DATES), ...value.matchAll(SHORT_DATE_PAIR)]
    .filter((part) => onCalendar(part[0]))
    .map(span);
  const dateStarts = new Set(dates.map(([start]) => start));
  const gap = new RegExp(SEPARATORS, "y");
  const followingDate = new RegExp(DATE_RUN, "y");
  const followingPhone = new RegExp(TRUNK_PREFIXED.source, "iy");
  const shortDate = new RegExp(`${dayFirst(1, "\\d{2}")}(?![-./]?\\d)`, "y");
  const separateCount = /\)?\s+\d+\s+\p{L}/uy;
  const separatePhone = new RegExp(`${SEPARATORS}${TRUNK_PREFIXED.source}`, "iy");
  // A clock time or an amount keeps its digits when a date or a number follows
  // it across any run the trunk pattern would bridge. The date needs no left
  // boundary of its own there: 09:00/2026-12-14.
  const prefixes: Array<{ from: number; to: number; limit: number; dateEnd?: number }> = [];
  for (const token of value.matchAll(CLOCK_OR_AMOUNT)) {
    const part = token[1] ?? "";
    const tokenEnd = token.index + part.length;
    gap.lastIndex = tokenEnd;
    gap.test(value);
    const next = gap.lastIndex;
    const open = value[next - 1] === "(" ? next - 1 : next;
    const separated = /[\s(]/.test(value.slice(tokenEnd, next));
    const label = part.includes(":") ? value.slice(0, token.index) : "";
    // The telephone word is one family across languages (Tél, Telefon, Teléfono),
    // bounded so that other tel- words (Telesales 9:05) still read as clock times.
    const numberedPhone =
      /\b(?:(?:cell)?phone|t[eé]l(?:[eé](?:phone|fo{1,2}n[oe]?))?|mobile|cell|fax|(?:land)?line|bureau)\.?\s+$/i.test(
        label.normalize("NFC"),
      );
    if (numberedPhone && /^\d+:0[1-9]$/.test(part)) {
      followingPhone.lastIndex = token.index + part.indexOf(":") + 1;
      const phone = followingPhone.exec(value);
      if (
        phone &&
        (phone.groups?.["extension"] || /^\s+\p{L}/u.test(value.slice(followingPhone.lastIndex)))
      )
        continue;
    }
    followingDate.lastIndex = next;
    followingPhone.lastIndex = open;
    const completesTrunk = (tail: string) =>
      /^0\.[1-9]\d{2,}$/.test(part) &&
      !CURRENCY_PREFIX.test(value.slice(0, token.index)) &&
      (part + tail).replace(/\D/g, "").length === 11;
    const day = followingDate.exec(value);
    let limit = value.length;
    let dateEnd: number | undefined;
    if (day && onCalendar(day[0])) {
      dates.push(span(day));
      if (completesTrunk(day[0])) continue;
      if (!numberedPhone) dateEnd = followingDate.lastIndex;
    } else if (!dateStarts.has(next)) {
      const startsPhone = followingPhone.test(value);
      const eligible = part.includes(":") ? !numberedPhone : !/^0\d/.test(part) && separated;
      shortDate.lastIndex = next;
      const short = eligible && shortDate.exec(value);
      if (short && onCalendar(short[0])) {
        if (completesTrunk(short[0])) continue;
        dateEnd = shortDate.lastIndex;
        separateCount.lastIndex = shortDate.lastIndex;
        separatePhone.lastIndex = shortDate.lastIndex;
        if (separatePhone.test(value) || (!startsPhone && separateCount.test(value)))
          dates.push(span(short));
        else if (!startsPhone) limit = shortDate.lastIndex;
      } else if (!startsPhone) continue;
    }
    prefixes.push({ from: token.index, to: open, limit, dateEnd });
  }
  const joined = (start: number, end: number) =>
    prefixes.find(({ from, to, limit }) => start >= from && start < to && end > to && end <= limit);

  const patterns = [
    // Any + number: 10 to 15 digits, whatever groups or separators split them.
    /\+\d(?:[\s.()-]{0,4}\d){9,14}(?!\d)/g,
    /(?<![\d+])(?:\(\d{3}\)[\s.-]{0,3}\d{3}[\s.-]{0,3}|\d{3}[\s.-]{1,3}\d{3}[\s.-]{1,3})\d{4}(?!\d)/g,
    // Bare: a run inside a hash or id has letters or digits beside it.
    /(?<![\w+])1?[2-9]\d{2}[2-9]\d{6}(?!\w)/g,
  ];
  const read: Array<[number, number, boolean]> = [];
  const leaks: string[] = [];
  for (const pattern of patterns) {
    for (const m of value.matchAll(pattern)) {
      const [start, end] = span(m);
      if (joined(start, end)) continue;
      if (read.some(([s, e]) => start >= s && end <= e)) continue;
      const digits = m[0].replace(/\D/g, "");
      // With a +, only +1 and ten digits is a US number: +43 1 555 0142 is Vienna.
      const plus = m[0].startsWith("+");
      const national =
        digits.length === 10 && !plus
          ? digits
          : digits.length === 11 && digits.startsWith("1")
            ? digits.slice(1)
            : null;
      const fiction = national !== null && /^[2-9]\d{2}55501\d{2}$/.test(national);
      read.push([start, end, fiction]);
      if (!fiction && digits.length >= 10 && digits.length <= 15) leaks.push(m[0]);
    }
  }
  // Reported numbers are blanked. A fictional one keeps its digits, so a trunk
  // prefix in front makes it the national number it is (0 207 555 0142), but
  // nothing starts inside it: its 01xx ending opens no national number.
  let rest = value;
  for (const [s, e, fiction] of read)
    if (!fiction) rest = rest.slice(0, s) + "#".repeat(e - s) + rest.slice(e);
  const skipped = [...read, ...dates];
  const trunk = new RegExp(TRUNK_PREFIXED);
  for (let m = trunk.exec(rest); m; m = trunk.exec(rest)) {
    const zero = m.index + m[0].indexOf("0");
    // An extension marks a number, whatever date or clock time its digits resemble.
    const extension = m.groups?.["extension"];
    const within = (extension ? read : skipped).find(([s, e]) => zero >= s && zero < e);
    const crossing = joined(zero, trunk.lastIndex);
    const ordinal = extension === "#" && crossing?.dateEnd === trunk.lastIndex;
    if (within) trunk.lastIndex = within[1];
    else if (crossing && (!extension || ordinal)) {
      const before = rest.slice(m.index, crossing.to).replace(/\D+$/, "");
      if (before.replace(/\D/g, "").length === 10) leaks.push(before);
      trunk.lastIndex = crossing.to;
    } else leaks.push(m[0]);
  }
  return leaks;
}

/**
 * Re-read everything and refuse to ship a home directory or a real phone
 * number.
 *
 * Deliberately not a check on the scrubbing that just ran. It is a check on
 * the tree, which is what actually gets published, and it will keep working
 * when an endpoint starts returning a path that nothing above knows about.
 */
export async function guard(dir: string): Promise<boolean> {
  const forbidden: Array<[string, RegExp]> = [
    ["an absolute macOS path", /\/Users\//],
    ["an absolute Linux home", /\/home\/(?!founder\b)[A-Za-z0-9._-]+/],
    // Escaped and unescaped, since the tree on disk is JSON.
    ["an absolute Windows path", /[A-Za-z]:\\{1,2}Users\\{1,2}/],
    ["the operator's home", new RegExp(HOME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))],
    ["a named workspace's home", /\.oneshot-gtm-workspaces/],
  ];

  const files: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) await walk(p);
      else files.push(p);
    }
  };
  await walk(dir);

  let failed = false;
  for (const file of files) {
    const text = await readFile(file, "utf8");
    for (const [what, pattern] of forbidden) {
      const hit = pattern.exec(text);
      if (hit) {
        console.error(`LEAK  ${file.slice(dir.length + 1)} contains ${what}: ${hit[0]}`);
        failed = true;
      }
    }
    // A backstop for the call filters: a number from anywhere but the seed.
    for (const phone of phoneLeaks(text)) {
      console.error(`LEAK  ${file.slice(dir.length + 1)} contains a phone number: ${phone}`);
      failed = true;
    }
  }

  return !failed;
}

if (import.meta.main) await main();
