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
 * Calls are published from the seed's own call data (apps/cli/src/demo/
 * calls.ts) and nothing else. A reseed keeps bridged call rows, and a reused
 * home can hold numbers, notes and briefs from real calls, so the Calls list,
 * each call history, each brief and the call entries of a person's timeline
 * are cut to what matches that data. /me, /members and /calls/me are fictional
 * constants. The guard also refuses any phone number outside the 555-0100 to
 * 555-0199 range set aside for fiction, whatever endpoint it came from.
 */

import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  CadenceSequenceView,
  CallListResponse,
  CallRecordView,
  CallsMeResponse,
  MembersView,
  PersonView,
  ProspectTimelineEvent,
} from "@oneshot-gtm/shared-types";
import { DEMO_CALLS } from "../../cli/src/demo/calls.ts";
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
      return [
        `/person?prospect=${row.prospectId}`,
        `/prospects/${row.prospectId}/calls`,
        `/calls/brief?${q}`,
      ];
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

// call provenance

const SEEDED = new Map(DEMO_CALLS.map((c) => [c.prospectId, c]));

/** A call the seed logged: same person, outcome and note, a plain tel: log with nothing recorded. */
function isSeededCall(
  prospectId: number,
  call: Pick<CallRecordView, "outcome" | "note"> & Partial<CallRecordView>,
): boolean {
  const seeded = SEEDED.get(prospectId)?.call;
  return (
    seeded != null &&
    call.outcome === seeded.outcome &&
    call.note === seeded.note &&
    (call.provider === undefined || call.provider === "tel") &&
    (call.transcript ?? null) === null &&
    (call.suggestion ?? null) === null &&
    (call.member ?? null) === null &&
    (call.commitments ?? []).length === 0
  );
}

/** Timeline entries with no call in them, and the seeded calls. */
function seededTouches(
  prospectId: number | null | undefined,
  touches: ProspectTimelineEvent[],
): ProspectTimelineEvent[] {
  return touches.filter((t) => {
    if (t.kind === "call")
      return prospectId != null && t.call != null && isSeededCall(prospectId, t.call);
    // The seed writes no call steps or call channel events: any is from elsewhere.
    return t.channel !== "call";
  });
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, sortKeys(x)]),
    );
  return v;
}

async function getApi(url: string): Promise<unknown> {
  const res = await fetch(API + url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

/**
 * The Calls page cut to the seeded people on their seeded numbers. A row
 * whose person also has calls the seed did not write is dropped too: its
 * last call, last touch and rank would be read from them.
 */
async function seededCallList(body: CallListResponse): Promise<CallListResponse> {
  const keep = async (rows: CallListResponse["due"]) => {
    const out: CallListResponse["due"] = [];
    for (const row of rows) {
      if (SEEDED.get(row.prospectId)?.phone !== row.phone) continue;
      const { calls } = (await getApi(`/prospects/${row.prospectId}/calls`)) as {
        calls: CallRecordView[];
      };
      if (calls.every((c) => isSeededCall(row.prospectId, c))) out.push(row);
      else
        console.warn(`skipping call row #${row.prospectId}: it has calls the seed did not write`);
    }
    return out;
  };
  return { ...body, due: await keep(body.due), list: await keep(body.list) };
}

export async function captureBody(url: string, demoHome: string): Promise<unknown> {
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
  // Only saved briefs are served in demo mode; an absent one fails without a model call.
  const brief = url.startsWith("/calls/brief?") ? new URLSearchParams(url.split("?")[1]) : null;
  const res = brief
    ? await fetch(API + "/calls/brief", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${PORT}` },
        body: JSON.stringify({
          prospectId: Number(brief.get("prospectId")),
          playName: brief.get("playName"),
        }),
      })
    : await fetch(API + url);
  if (!res.ok && brief) {
    // A listed call with no saved brief: the demo shows no brief for that row.
    const text = await res.text();
    if (/No saved call brief/.test(text)) return NO_FIXTURE;
    throw new Error(`${res.status} ${url}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const body: unknown = JSON.parse(scrubText(await res.text(), demoHome));
  if (url === "/workspace") return scrubWorkspace(body);
  if (url === "/calls") return seededCallList(body as CallListResponse);
  // A step's known-now text can be a preview saved in this home, not the seed's.
  if (/^\/cadences\/\d+\/sequence\?/.test(url)) {
    const view = body as CadenceSequenceView;
    for (const step of view.upcoming) step.text = null;
    return view;
  }
  if (brief) {
    // Only the brief the seed saved, word for word: anything else was written here.
    const seeded = SEEDED.get(Number(brief.get("prospectId")))?.brief;
    if (seeded && sameJson((body as { brief?: unknown }).brief, seeded)) return body;
    console.warn(`skipping ${url}: not the seeded brief`);
    return NO_FIXTURE;
  }
  const history = /^\/prospects\/(\d+)\/calls$/.exec(url);
  if (history) {
    const id = Number(history[1]);
    const { calls } = body as { calls: CallRecordView[] };
    return { calls: calls.filter((c) => isSeededCall(id, c)) };
  }
  if (url.startsWith("/person?")) {
    const person = body as PersonView;
    return { ...person, touches: seededTouches(person.prospect?.id, person.touches) };
  }
  // The detail drawer's timeline carries no calls, only their bare channel events.
  if (/^\/queue\/\d+$/.test(url)) {
    const detail = body as { prospect?: { id: number } | null; timeline?: ProspectTimelineEvent[] };
    if (detail.timeline)
      return { ...detail, timeline: seededTouches(detail.prospect?.id, detail.timeline) };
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

  const demoHome = current.home;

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

      const body = await captureBody(url, demoHome);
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

    await writeFile(
      join(next, "capture.json"),
      JSON.stringify({ capturedAt: new Date().toISOString(), documents }, null, 2),
    );

    if (!(await guard(next))) throw new Error("the captured tree failed the leak guard");
  } catch (err) {
    await rm(next, { recursive: true, force: true });
    console.error(
      `${(err as Error).message}\nNothing replaced; the previous fixtures are unchanged.`,
    );
    process.exit(1);
  }

  await install(next);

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
    if (hadPrevious) await rename(previous, OUT);
    await rm(next, { recursive: true, force: true });
    throw err;
  }
  if (hadPrevious) await rm(previous, { recursive: true, force: true });
}

/**
 * Phone numbers in `text` outside the range set aside for fiction: +1, an area
 * code, 555-0100 to 555-0199. Compact E.164, `+` international with spaces or
 * dashes, and US-style (415) 555-0142 / 415-555-0142 / 415.555.0142.
 */
export function phoneLeaks(text: string): string[] {
  // Widest first: a number already read in full is not read again in part.
  const patterns = [
    /\+\d{1,3}[ .-]\(?\d{1,4}\)?(?:[ .-]\d{2,4}){2,4}(?!\d)/g,
    /\+\d{10,15}(?!\d)/g,
    /(?<![\d+])\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?!\d)/g,
  ];
  const read: Array<[number, number]> = [];
  const leaks = new Set<string>();
  for (const pattern of patterns) {
    for (const m of text.matchAll(pattern)) {
      const [start, end] = [m.index, m.index + m[0].length];
      if (read.some(([s, e]) => start >= s && end <= e)) continue;
      read.push([start, end]);
      const digits = m[0].replace(/\D/g, "");
      const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
      const fiction = national.length === 10 && /^[2-9]\d{2}55501\d{2}$/.test(national);
      if (!fiction && digits.length >= 10 && digits.length <= 15) leaks.add(m[0]);
    }
  }
  // A bare US number inside a string ("call 4155550142"). Numeric JSON values
  // (ids, counts) are not strings, and a run inside a hash or id has letters
  // or digits beside it, so neither is read as a phone.
  for (const str of text.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
    // Decoded, so an escape before a number ("\n4155550142") is not read as a letter.
    let value = str[0];
    try {
      value = String(JSON.parse(str[0]));
    } catch {}
    for (const m of value.matchAll(/(?<![\w+])1?[2-9]\d{2}[2-9]\d{6}(?!\w)/g)) {
      const national = m[0].length === 11 ? m[0].slice(1) : m[0];
      if (!/^[2-9]\d{2}55501\d{2}$/.test(national)) leaks.add(m[0]);
    }
  }
  return [...leaks];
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
