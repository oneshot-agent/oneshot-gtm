import { afterEach, beforeEach, expect, it } from "vitest";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  LEDGER_MIGRATIONS,
  LEDGER_SCHEMA_VERSION,
  runLedgerMigrations,
} from "../src/ledger-schema.ts";

// An older build cannot see which Bun release a ledger's legacy-write triggers
// were chosen for, so an opener on a release that counts changes the other way
// must fail before it writes, while an older build already open keeps its
// truthful one-change count. ONESHOT_GTM_ALT_BUN names a Bun binary that counts
// the other way (1.4.4+ against 1.3.x) to run each side on its own runtime.

const LEDGER = new URL("../src/ledger.ts", import.meta.url).pathname;
const SCHEMA = new URL("../src/ledger-schema.ts", import.meta.url).pathname;
const ALT_BUN = process.env["ONESHOT_GTM_ALT_BUN"];

let dir: string;
let dbPath: string;
beforeEach(() => {
  dir = join(
    tmpdir(),
    `oneshot-gtm-bun-release-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  dbPath = join(dir, "ledger.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function run(bun: string, code: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn([bun, "-e", code, ...args], {
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(child.stdout).text();
  const err = await new Response(child.stderr).text();
  expect(await child.exited, err).toBe(0);
  return out.trim();
}

const setUp = `import { Ledger } from ${JSON.stringify(LEDGER)};
  require("node:fs").mkdirSync(require("node:path").dirname(process.argv[1]), { recursive: true });
  const ledger = new Ledger(process.argv[1]);
  const id = ledger.enqueueTarget({ playName: "show-hn", payload: { name: "Ada", email: "ada@x.example" }, dedupeKey: "k", source: "test" });
  ledger.setQueueDraft({ id, draft: { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true } });
  ledger.approveQueueRowAsReviewed({ id, revision: ledger.getQueueRow(id).revision, member: "a@x.example" });
  ledger.close();
  console.log(id);`;

// The statement an older build saves a draft with; it takes one change for "saved".
const olderBuild = `const { Database } = require("bun:sqlite");
  const fs = require("node:fs");
  const [path, id, ready, go] = process.argv.slice(1);
  const db = new Database(path);
  db.query("SELECT COUNT(*) FROM target_queue").get();
  fs.writeFileSync(ready, "1");
  while (!fs.existsSync(go)) Bun.sleepSync(10);
  const draft = JSON.stringify({ subject: "s", body: "replacement", flags: [], sent: false, receiptIds: [], dryRun: true });
  console.log(db.query("UPDATE target_queue SET last_draft_json = ?, last_drafted_at = ? WHERE id = ?").run(draft, "now", Number(id)).changes);
  db.close();`;

const opener = `import { Ledger } from ${JSON.stringify(LEDGER)};
  try { new Ledger(process.argv[1]).close(); console.log("opened"); } catch (e) { console.log(e.name); }`;

// For a single-runtime run: the check this opener would make on the other runtime.
const otherOpener = `import { Database } from "bun:sqlite";
  import { assertLegacyWriteCount, countsTriggerWrites } from ${JSON.stringify(SCHEMA)};
  const db = new Database(process.argv[1]);
  try { assertLegacyWriteCount(db, !countsTriggerWrites()); console.log("opened"); } catch (e) { console.log(e.name); } finally { db.close(); }`;

const adopt = `import { adoptLedgerBunRelease } from ${JSON.stringify(LEDGER)};
  console.log(JSON.stringify(adoptLedgerBunRelease(process.argv[1])));`;

const read = <T>(sql: string, ...args: number[]): T => {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.query(sql).get(...args) as T;
  } finally {
    db.close();
  }
};

type Side = { label: string; bun: string };
const here: Side = { label: `Bun ${Bun.version}`, bun: process.execPath };
const alt: Side | null = ALT_BUN ? { label: "the other Bun", bun: ALT_BUN } : null;
const orders: Array<[string, Side, Side | null]> = [
  [`${here.label} open, an opener counting the other way`, here, null],
  ...(alt
    ? ([
        [`${here.label} open, the other Bun opening`, here, alt],
        [`the other Bun open, ${here.label} opening`, alt, here],
      ] as Array<[string, Side, Side | null]>)
    : []),
];

it.each(orders)(
  "%s: the opener fails before it writes and the open older build counts one change",
  async (_order, first, second) => {
    const id = Number(await run(first.bun, setUp, dbPath));
    const mode = (): { direct_count: number } => read("SELECT direct_count FROM queue_revision");
    const recorded = mode();
    const before = read<{ revision: number; status: string }>(
      "SELECT revision, status FROM target_queue WHERE id = ?",
      id,
    );
    expect(before.status).toBe("approved");

    const older = await olderBuildEdit(first.bun, id, "1", async () => {
      expect(await run(second?.bun ?? first.bun, second ? opener : otherOpener, dbPath)).toBe(
        "LedgerBunReleaseError",
      );
      expect(mode()).toEqual(recorded);
      expect(read("SELECT revision, status FROM target_queue WHERE id = ?", id)).toEqual(before);
    });
    expect(older).toBe("1");
    const after = read<{ revision: number; status: string; approved_revision: number | null }>(
      "SELECT revision, status, approved_revision FROM target_queue WHERE id = ?",
      id,
    );
    expect(after).toMatchObject({ status: "pending", approved_revision: null });
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(mode()).toEqual(recorded);

    if (!second) return;
    // With the older build stopped, the explicit transition lets the other runtime in.
    expect(JSON.parse(await run(second.bun, adopt, dbPath))).toEqual({
      from: recorded.direct_count === 0,
      to: recorded.direct_count !== 0,
    });
    expect(mode()).not.toEqual(recorded);
    expect(await run(second.bun, opener, dbPath)).toBe("opened");
  },
  30_000,
);

// A ledger the released build left: no recorded counting, no legacy-write triggers.
function preModeLedger(): number {
  require("node:fs").mkdirSync(dir, { recursive: true });
  const db = new Database(dbPath);
  try {
    runLedgerMigrations(
      db,
      LEDGER_MIGRATIONS.filter((m) => m.version <= 36),
    );
    return Number(
      db
        .query(`INSERT INTO target_queue (play_name, payload_json, dedupe_key, source, status)
          VALUES ('show-hn', '{"name":"Ada"}', 'k', 'test', 'approved')`)
        .run().lastInsertRowid,
    );
  } finally {
    db.close();
  }
}

const snapshot = (): unknown => {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      version: db.query("PRAGMA user_version").get(),
      schema: db.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all(),
      queue: db.query("SELECT * FROM target_queue ORDER BY id").all(),
    };
  } finally {
    db.close();
  }
};

/** The older build's edit, released and awaited even when `opened` fails, so no child outlives the test. */
async function olderBuildEdit(
  bun: string,
  id: number,
  tag: string,
  opened: () => Promise<void>,
): Promise<string> {
  const ready = join(dir, `ready-${tag}`);
  const go = join(dir, `go-${tag}`);
  const older = run(bun, olderBuild, dbPath, String(id), ready, go);
  try {
    for (let i = 0; i < 500 && !existsSync(ready); i++) await Bun.sleep(10);
    expect(existsSync(ready)).toBe(true);
    await opened();
  } catch (failure) {
    writeFileSync(go, "1");
    await older.catch(() => undefined);
    throw failure;
  }
  writeFileSync(go, "1");
  return older;
}

const preModeOrders: Array<[string, Side, Side]> = [
  [`${here.label} open, ${here.label} opening`, here, here],
  ...(alt
    ? ([
        [`${here.label} open, the other Bun opening`, here, alt],
        [`the other Bun open, ${here.label} opening`, alt, here],
      ] as Array<[string, Side, Side]>)
    : []),
];

it.each(preModeOrders)(
  "%s a ledger that records no counting: refused untouched until adopted with everything stopped",
  async (_order, first, second) => {
    const id = preModeLedger();
    const before = snapshot();

    const edit = await olderBuildEdit(first.bun, id, "1", async () => {
      expect(await run(second.bun, opener, dbPath)).toBe("LedgerBunReleaseError");
      expect(snapshot()).toEqual(before);
    });
    expect(edit).toBe("1");

    const adopted = JSON.parse(await run(second.bun, adopt, dbPath));
    expect(adopted).toMatchObject({ from: null });
    expect(read("SELECT direct_count FROM queue_revision")).toEqual({
      direct_count: adopted.to ? 0 : 1,
    });
    expect(read("PRAGMA user_version")).toEqual({ user_version: LEDGER_SCHEMA_VERSION });
    expect(await run(second.bun, opener, dbPath)).toBe("opened");
    // An older build on the adopted release still reads its one stored edit.
    const again = await olderBuildEdit(second.bun, id, "2", async () => {});
    expect(again).toBe("1");
  },
  30_000,
);

it("initializes a file that has no tables yet", () => {
  require("node:fs").mkdirSync(dir, { recursive: true });
  new Database(dbPath).close();
  return run(process.execPath, opener, dbPath).then((out) => expect(out).toBe("opened"));
});
