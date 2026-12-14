import { personResearchRows } from "../../web/src/lib/queueCase.ts";
import { fitReasonFor } from "../../web/src/lib/queueRationale.ts";
import { paidCacheKey } from "@oneshot-gtm/core";
import { callBriefFlags, lintEmail } from "@oneshot-gtm/plays";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scrubInheritedSecrets } from "../src/commands/demo.ts";
import { DEMO_CALLS, demoCallStartedAt, isFictionPhone } from "../src/demo/calls.ts";
import {
  canonicalize,
  DEMO_MARKER,
  DemoSeedError,
  resetDemoHome,
  seedDemoHome,
} from "../src/demo/seed.ts";

const ANCHOR = new Date("2026-08-17T09:00:00.000Z");

/**
 * Every test in the two describes below seeds a real ledger in its own body,
 * and seeding got heavier when the demo install started arriving pre-run
 * rather than freshly switched on.
 *
 * Measured locally: one seed is 640-800ms, and the two tests that seed twice
 * are 1.3-1.5s. CI runners are roughly 3-4x slower, which puts those two over
 * vitest's 5s default and leaves the single-seed tests with very little room:
 * so the timeout is set for the whole group rather than patched onto the two
 * that happened to cross the line first. These are not five-second unit tests
 * and should not be held to that budget.
 *
 * On a CI host shared by several parallel jobs the full suite can run four
 * times slower than on a quiet laptop, and the double-seed test alone can
 * take most of ten seconds, so a 15s/30s budget expires on branches that do
 * not touch seeding.
 * The budget is sized for the loaded host, not for a quiet laptop.
 */
const SEED_TIMEOUT_MS = 60_000;

let home: string;

beforeEach(() => {
  home = join(mkdtempSync(join(tmpdir(), "oneshot-gtm-demo-test-")), "demo");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function open(dir: string): Database {
  return new Database(join(dir, "ledger.sqlite"), { readonly: true });
}

function rows(db: Database, sql: string): Array<Record<string, unknown>> {
  return db.query(sql).all() as Array<Record<string, unknown>>;
}

function totalSpend(entries: Array<{ spend: number }>): number {
  return entries.reduce((a, r) => a + r.spend, 0);
}

describe("seedDemoHome", { timeout: SEED_TIMEOUT_MS }, () => {
  it("writes config, secrets, fixtures and a marker", () => {
    seedDemoHome({ home, anchor: ANCHOR });

    expect(existsSync(join(home, DEMO_MARKER))).toBe(true);
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(cfg["founderName"]).toBe("Mira Vance");
    expect(cfg["icpOneLiner"]).toBeTruthy();
    expect((cfg["emailIdentities"] as unknown[]).length).toBe(3);
    // Telemetry must be off: a demo install is not a real one and must not
    // report itself as such.
    expect(cfg["telemetryEnabled"]).toBe(false);

    for (const f of [
      "inbox.json",
      "linkedin-replies.json",
      "rocs-by-goal.json",
      "domains.json",
      "balance.json",
      "research-person.json",
    ]) {
      expect(existsSync(join(home, "demo", f))).toBe(true);
    }
  });

  it("seeds full research for every researched queue row, keyed the way the dossier reads it", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const fixture = JSON.parse(
      readFileSync(join(home, "demo", "research-person.json"), "utf8"),
    ) as Record<string, { status: string; result: { result: Record<string, unknown> } }>;
    const db = new Database(join(home, "ledger.sqlite"), { readonly: true });
    const researched = (
      db.query("SELECT payload_json FROM target_queue").all() as { payload_json: string }[]
    )
      .map((r) => JSON.parse(r.payload_json) as Record<string, unknown>)
      .filter(
        (p) => (p["personResearch"] as { status?: string } | undefined)?.status === "complete",
      );
    db.close();

    expect(researched.length).toBeGreaterThan(0);
    for (const row of researched) {
      const email = String(row["email"] ?? row["founderEmail"]);
      const entry = fixture[paidCacheKey("research.person", { email })];
      expect(entry?.status, email).toBe("ok");
      // Built only from what the row already claims, and no invented posts.
      const research = row["personResearch"] as { currentRole: { title: string; company: string } };
      expect(entry!.result.result).toMatchObject({
        title: research.currentRole.title,
        company: research.currentRole.company,
        recent_posts: [],
      });
      // The company's description has its own field; it is not the person's summary.
      expect(entry!.result.result).not.toHaveProperty("summary");
    }
    expect(Object.keys(fixture)).toHaveLength(researched.length);
  });

  it("seeds LinkedIn conversations with matched, unmatched and paused states", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const data = JSON.parse(
      readFileSync(join(home, "demo", "linkedin-replies.json"), "utf8"),
    ) as import("@oneshot-gtm/shared-types").RepliesResult;
    expect(data.accounts).toHaveLength(2);
    expect(data.threads).toHaveLength(6);
    expect(data.threads.some((t) => t.archivedAt)).toBe(true);
    expect(data.threads.some((t) => t.snoozedUntil)).toBe(true);
    expect(data.threads.some((t) => t.matchStatus === "missing_identity")).toBe(true);
    expect(data.threads.some((t) => t.matchStatus === "no_prospect")).toBe(true);
    expect(data.threads.some((t) => !t.canSend)).toBe(true);
    expect(data.threads[0]?.drafts?.edits.technical).toContain("parent span");
    const db = open(home);
    for (const t of data.threads) {
      if (t.prospectId != null)
        expect(db.query("SELECT name FROM prospects WHERE id = ?").get(t.prospectId)).toEqual({
          name: t.name,
        });
      expect(t.messages.at(-1)?.direction).toBe("inbound");
    }
    db.close();
  });

  it("chmods the secrets file to 600 and keeps the keys non-functional", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const env = join(home, ".env");
    expect(statSync(env).mode & 0o777).toBe(0o600);
    const body = readFileSync(env, "utf8");
    expect(body).toMatch(/OPENROUTER_API_KEY=/);
    expect(body).toMatch(/AGENT_PRIVATE_KEY=/);
    expect(body).toMatch(/demo/i);
  });

  it("populates every table the dashboard reads", () => {
    const { counts } = seedDemoHome({ home, anchor: ANCHOR });
    for (const table of [
      "prospects",
      "receipts",
      "sequence_events",
      "cadence_state",
      "deal_outcomes",
      "target_queue",
      "triggers",
      "runs",
      "bounces",
      "canary_results",
      "learning_proposals",
      "learning_guidance",
    ]) {
      expect(counts[table], `${table} should be seeded`).toBeGreaterThan(0);
    }
  });

  it("covers every cadence status, so each summary tile has a number behind it", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const db = open(home);
    const statuses = rows(db, "SELECT DISTINCT status FROM cadence_state").map((r) => r["status"]);
    db.close();
    expect(new Set(statuses)).toEqual(
      new Set(["active", "replied", "breakup", "completed", "bounced"]),
    );
  });

  it("covers every queue status the filter chips offer", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const db = open(home);
    const statuses = rows(db, "SELECT DISTINCT status FROM target_queue").map((r) => r["status"]);
    db.close();
    expect(new Set(statuses)).toEqual(new Set(["pending", "approved", "rejected", "sent"]));
  });

  it("stamps decision provenance on decided queue rows", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const db = open(home);
    const undecided = rows(
      db,
      "SELECT id FROM target_queue WHERE status IN ('approved', 'rejected', 'sent') AND reviewed_at IS NOT NULL AND decision IS NULL",
    );
    db.close();
    expect(undecided).toEqual([]);
  });

  it("populates the case and unsent letter for every reviewable queue row", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const db = open(home);
    const queue = rows(
      db,
      "SELECT payload_json, last_draft_json, last_drafted_at, sent_at FROM target_queue WHERE status IN ('pending', 'approved')",
    );
    db.close();
    expect(queue).toHaveLength(8);
    for (const row of queue) {
      const payload = JSON.parse(String(row["payload_json"]));
      expect(fitReasonFor(payload)).toBeTruthy();
      expect(personResearchRows(payload).map((r) => r.key)).toEqual(
        expect.arrayContaining(["now", "company"]),
      );
      const draft = JSON.parse(String(row["last_draft_json"]));
      expect(draft.subject.length).toBeGreaterThan(10);
      expect(draft.body.length).toBeGreaterThan(100);
      expect(draft.sent).toBe(false);
      expect(row["sent_at"]).toBeNull();
      expect(draft.flags).toEqual(lintEmail(draft.subject, draft.body));
      expect(draft.draftedAt).toBe(row["last_drafted_at"]);
      expect(draft.draftedAt >= payload.personResearch.researchedAt).toBe(true);
    }
  });

  it("backdates receipts across a 30-day window so the range filters have data", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const db = open(home);
    const [span] = rows(db, "SELECT MIN(created_at) lo, MAX(created_at) hi FROM receipts");
    const within7d = rows(
      db,
      "SELECT COUNT(*) n FROM receipts WHERE created_at >= '2026-08-10 00:00:00'",
    );
    db.close();
    // Same shape production writes via the datetime('now') column DEFAULT.
    expect(String(span?.["lo"])).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(String(span?.["hi"])).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(Number(within7d[0]?.["n"])).toBeGreaterThan(0);
  });

  it("writes ISO timestamps to the columns the app writes with toISOString()", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const db = open(home);
    const due = rows(db, "SELECT next_due_at FROM cadence_state WHERE next_due_at IS NOT NULL");
    const polled = rows(db, "SELECT last_polled_at FROM triggers WHERE last_polled_at IS NOT NULL");
    db.close();
    expect(due.length).toBeGreaterThan(0);
    for (const r of [...due, ...polled]) {
      expect(String(Object.values(r)[0])).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    }
  });

  it("value-tags only the receipts belonging to a goal with an outcome", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const db = open(home);
    const tagged = rows(db, "SELECT COUNT(*) n FROM receipts WHERE value_tag IS NOT NULL");
    const orphan = rows(
      db,
      "SELECT COUNT(*) n FROM receipts WHERE value_tag IS NOT NULL AND goal_id IS NULL",
    );
    db.close();
    expect(Number(tagged[0]?.["n"])).toBeGreaterThan(0);
    expect(Number(orphan[0]?.["n"])).toBe(0);
  });

  // Both tests below seed two disk-backed ledgers. CI takes ~6s for two seeds,
  // above Vitest's default 5s, and the loaded verify host up to 4x that; the
  // group budget applies, nothing tighter.
  it("is deterministic — the same anchor reproduces the same ledger", () => {
    const a = seedDemoHome({ home, anchor: ANCHOR });
    const db1 = open(home);
    const before = JSON.stringify(rows(db1, "SELECT * FROM receipts ORDER BY id"));
    db1.close();

    const b = seedDemoHome({ home, anchor: ANCHOR });
    const db2 = open(home);
    const after = JSON.stringify(rows(db2, "SELECT * FROM receipts ORDER BY id"));
    db2.close();

    expect(after).toBe(before);
    expect(b.counts).toEqual(a.counts);
  });

  it("re-seeds in place without stacking duplicate rows", () => {
    const first = seedDemoHome({ home, anchor: ANCHOR });
    const second = seedDemoHome({ home, anchor: new Date("2026-09-01T09:00:00.000Z") });
    expect(second.counts["prospects"]).toBe(first.counts["prospects"]);

    const db = open(home);
    const n = rows(db, "SELECT COUNT(*) n FROM prospects");
    db.close();
    expect(Number(n[0]?.["n"])).toBe(first.counts["prospects"]);
  });

  it("re-seeding replaces drafts, briefs and its own calls, and keeps every other call row", () => {
    const seeded = seedDemoHome({ home, anchor: ANCHOR });
    const count = (sql: string): number => {
      const db = open(home);
      const n = Number(rows(db, sql)[0]?.["n"]);
      db.close();
      return n;
    };
    const db = new Database(join(home, "ledger.sqlite"));
    db.exec(`
      INSERT INTO draft_versions (play_name, prospect_key, step_index, queue_id, prospect_id, subject, body, outcome)
        VALUES ('show-hn', 'prospect:1', 0, 1, 1, 'Old subject', 'Old body', 'open');
      INSERT INTO call_briefs (prospect_id, brief_json, brief_at) VALUES (1, '{}', '2026-08-01T00:00:00.000Z');
      INSERT INTO calls (prospect_id, started_at, note, client_key) VALUES (1, '2026-08-01T00:00:00.000Z', 'logged by hand', 'retry-1');
      INSERT INTO calls (prospect_id, started_at, provider, call_ref, bridged)
        VALUES (1, '2026-08-01T00:00:00.000Z', 'bridge', 'CA-kept', 1);
    `);
    db.close();
    const maxCallId = count("SELECT MAX(id) n FROM calls");

    seedDemoHome({ home, anchor: ANCHOR });
    expect(count("SELECT COUNT(*) n FROM draft_versions")).toBe(0);
    expect(count("SELECT COUNT(*) n FROM call_briefs")).toBe(seeded.counts["call_briefs"]);
    // A logged call keeps its retry key and a bridged one its provider work.
    expect(count("SELECT COUNT(*) n FROM calls WHERE client_key = 'retry-1'")).toBe(1);
    expect(count("SELECT COUNT(*) n FROM calls WHERE call_ref = 'CA-kept'")).toBe(1);
    // The seed's own calls are replaced, not stacked, and never reuse a kept id.
    expect(count("SELECT COUNT(*) n FROM calls WHERE client_key LIKE 'demo-seed:%'")).toBe(
      seeded.counts["calls"],
    );
    expect(
      count("SELECT MIN(id) n FROM calls WHERE client_key LIKE 'demo-seed:%'"),
    ).toBeGreaterThan(maxCallId);
  });

  it("seeds the Calls page from calls.ts: fiction-range numbers, saved briefs, logged calls, calls on", () => {
    const { counts } = seedDemoHome({ home, anchor: ANCHOR });
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as {
      calls: { enabled: boolean; bridge: unknown };
    };
    expect(cfg.calls).toMatchObject({ enabled: true, bridge: null });

    const db = open(home);
    const phones = rows(
      db,
      "SELECT id, email, phone FROM prospects WHERE phone IS NOT NULL ORDER BY id",
    );
    const briefs = rows(
      db,
      "SELECT prospect_id, play_name, brief_json FROM call_briefs ORDER BY prospect_id",
    );
    const calls = rows(db, "SELECT * FROM calls ORDER BY prospect_id");
    db.close();

    expect(phones).toEqual(
      DEMO_CALLS.map((c) => ({ id: c.prospectId, email: c.email, phone: c.phone })),
    );
    for (const c of DEMO_CALLS) expect(isFictionPhone(c.phone), c.phone).toBe(true);
    expect(new Set(DEMO_CALLS.map((c) => c.phone)).size).toBe(DEMO_CALLS.length);
    expect(briefs).toEqual(
      DEMO_CALLS.map((c) => ({
        prospect_id: c.prospectId,
        play_name: c.playName,
        brief_json: JSON.stringify(c.brief),
      })),
    );
    const logged = DEMO_CALLS.filter((c) => c.call);
    expect(counts["calls"]).toBe(logged.length);
    expect(calls).toEqual(
      logged.map((c) =>
        expect.objectContaining({
          prospect_id: c.prospectId,
          play_name: c.playName,
          outcome: c.call!.outcome,
          note: c.call!.note,
          phone: c.phone,
          provider: "tel",
          call_ref: null,
          bridged: 0,
          started_at: demoCallStartedAt(ANCHOR, c.call!),
        }),
      ),
    );
  });

  it("writes call briefs whose text earns no lint flag", () => {
    for (const c of DEMO_CALLS) expect(callBriefFlags(c.brief), c.email).toEqual([]);
  });

  it("refuses to seed into the real install", () => {
    const real = join(homedir(), ".oneshot-gtm");
    expect(() => seedDemoHome({ home: real, anchor: ANCHOR })).toThrow(DemoSeedError);
    expect(() => seedDemoHome({ home: real, anchor: ANCHOR })).toThrow(/real install/i);
  });

  it("refuses a SYMLINK to a protected install — lexical path comparison is not enough", () => {
    // ONESHOT_GTM_HOME (the vitest temp home) stands in for a protected
    // install that definitely exists. A symlink to it must be caught by the
    // canonicalized comparison, not slip past a string match.
    const protectedHome = process.env["ONESHOT_GTM_HOME"] as string;
    mkdirSync(home, { recursive: true });
    const link = join(home, "sneaky-link");
    symlinkSync(protectedHome, link);
    expect(() => seedDemoHome({ home: link, anchor: ANCHOR })).toThrow(DemoSeedError);
    expect(() => seedDemoHome({ home: link, anchor: ANCHOR })).toThrow(/ONESHOT_GTM_HOME/);
  });

  it("canonicalize follows symlinked parents of a not-yet-existing path", () => {
    mkdirSync(home, { recursive: true });
    const link = join(home, "parent-link");
    symlinkSync(home, link);
    expect(canonicalize(join(link, "new-dir"))).toBe(join(realpathSync(home), "new-dir"));
  });

  it("keys the RoCS fixture by period so the Measure range chips vary", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const rocs = JSON.parse(readFileSync(join(home, "demo", "rocs-by-goal.json"), "utf8")) as {
      "7": Array<{ spend: number }>;
      "30": Array<{ spend: number }>;
      all: Array<{ spend: number }>;
    };
    expect(rocs["all"].length).toBeGreaterThan(0);
    // The seeded history spans 30 days, so each narrower window must aggregate
    // strictly less spend: equal totals would mean the filter isn't filtering.
    expect(totalSpend(rocs["7"])).toBeLessThan(totalSpend(rocs["30"]));
    expect(totalSpend(rocs["30"])).toBeLessThanOrEqual(totalSpend(rocs["all"]));
  });

  it("attaches inbox drafts and sent history to the correct prospect's thread", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const inbox = JSON.parse(readFileSync(join(home, "demo", "inbox.json"), "utf8")) as {
      emails: Array<{ id: string; from: string; thread_id: string }>;
    };
    const threadOwner = new Map(inbox.emails.map((e) => [e.thread_id, e.from]));

    const db = open(home);
    const drafts = rows(db, "SELECT thread_key, to_email FROM inbox_drafts");
    const sent = rows(db, "SELECT thread_key, to_email FROM inbox_sent");
    db.close();

    // Every draft/sent row must live inside the thread of the prospect it
    // addresses. A mismatch shows one person's reply inside another's thread.
    for (const r of [...drafts, ...sent]) {
      const owner = threadOwner.get(String(r["thread_key"]));
      expect(
        owner,
        `thread ${String(r["thread_key"])} should exist in the inbox fixture`,
      ).toBeTruthy();
      expect(owner).toContain(String(r["to_email"]));
    }
  });

  it("links run send events to email.send receipts from the run's own play", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    const db = open(home);
    const [run] = rows(db, "SELECT play_name, events_json, prospect_emails_json FROM runs");
    const events = JSON.parse(String(run?.["events_json"])) as Array<{
      kind: string;
      receiptIds?: number[];
    }>;
    const sendIds = events.filter((e) => e.kind === "send").flatMap((e) => e.receiptIds ?? []);
    expect(sendIds.length).toBeGreaterThan(0);
    const emails = JSON.parse(String(run?.["prospect_emails_json"])) as string[];
    for (const id of sendIds) {
      const [receipt] = rows(
        db,
        `SELECT play_name, call_type, signed_receipt FROM receipts WHERE id = ${id}`,
      );
      expect(receipt?.["call_type"]).toBe("email.send");
      // The receipt must belong to THIS run's play. A recipient-only lookup
      // once linked a show-hn run to a post-funding send from another day.
      expect(receipt?.["play_name"]).toBe(run?.["play_name"]);
      const to = (JSON.parse(String(receipt?.["signed_receipt"])) as { to?: string }).to;
      expect(emails).toContain(to);
    }
    db.close();
  });

  it("refuses a non-empty directory it did not create, unless forced", () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "something-important.txt"), "do not delete me");

    expect(() => seedDemoHome({ home, anchor: ANCHOR })).toThrow(/--force/);
    expect(() => seedDemoHome({ home, anchor: ANCHOR, force: true })).not.toThrow();
    // --force overwrites the install, it doesn't wipe unrelated files.
    expect(existsSync(join(home, "something-important.txt"))).toBe(true);
  });
});

describe("scrubInheritedSecrets", () => {
  // The CLI parent has already run core's applySecretsToEnv() by the time
  // `demo ui` executes, so process.env carries the REAL install's credentials.
  // The child server only fills BLANK vars from the demo .env. An unscrubbed
  // inherited key would shadow the placeholder and hand the "demo" a live
  // wallet. This is the regression test for that leak.
  it("removes every stored secret plus the env-only tokens", () => {
    const env: NodeJS.ProcessEnv = {
      OPENROUTER_API_KEY: "sk-or-real",
      OPENAI_API_KEY: "sk-real",
      ANTHROPIC_API_KEY: "sk-ant-real",
      CDP_API_KEY_ID: "real",
      CDP_API_KEY_SECRET: "real",
      CDP_WALLET_SECRET: "real",
      AGENT_PRIVATE_KEY: "0xreal",
      GMAIL_CLIENT_ID: "real",
      GMAIL_CLIENT_SECRET: "real",
      GMAIL_REFRESH_TOKEN: "real",
      GITHUB_TOKEN: "ghp_real",
      LUMA_SESSION_COOKIE: "real",
      LINKEDIN_SESSION_COOKIE: "AQEDreal",
    };
    scrubInheritedSecrets(env);
    expect(Object.keys(env)).toEqual([]);
  });

  it("leaves non-secret vars alone", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/Users/someone",
      PORT: "3030",
      ONESHOT_GTM_HOME: "/tmp/x",
      AGENT_PRIVATE_KEY: "0xreal",
    };
    scrubInheritedSecrets(env);
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/Users/someone",
      PORT: "3030",
      ONESHOT_GTM_HOME: "/tmp/x",
    });
  });
});

describe("resetDemoHome", { timeout: SEED_TIMEOUT_MS }, () => {
  it("removes a seeded home", () => {
    seedDemoHome({ home, anchor: ANCHOR });
    resetDemoHome(home);
    expect(existsSync(home)).toBe(false);
  });

  it("refuses a directory without the marker", () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "ledger.sqlite"), "not really a ledger");
    expect(() => resetDemoHome(home)).toThrow(DemoSeedError);
    expect(existsSync(home)).toBe(true);
  });

  it("is a no-op on a path that doesn't exist", () => {
    expect(() => resetDemoHome(join(home, "nope"))).not.toThrow();
  });
});
