import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { Ledger } from "@oneshot-gtm/core";

// A move an older build reserved, whose answer was lost, settled after the
// upgrade. Two server processes on two workspace ledgers: the source runs the
// production check route, which asks the destination's production outcome
// route over HTTP, found through the workspace registry. Nothing answers for
// the destination but its own ledger, and no move is aged by hand. The
// source has no recorded receiver identity, so only a confirmed import settles
// the move; absence or a failed duplicate cannot authorize source restoration.
// An older build's server shares the destination's ledger, as a process of its
// own running that build's import handler: what it may still write is its own.

const QUEUE_ROUTE = new URL("../src/api/queue.ts", import.meta.url).pathname;
const OLDER_SERVER = new URL("./fixtures/older-import-server.ts", import.meta.url).pathname;
const IMPORT_WAIT_MS = 10_000;

// The destination's server: the paths a source and an older build's import reach.
// The imported row's re-derive runs in the background and finds every provider offline.
// Like the dashboard, it has its ledger open before it serves.
const destinationServer = `import { getLedger } from "@oneshot-gtm/core";
  import { importQueueRowRoute, queueImportOutcomeRoute } from ${JSON.stringify(QUEUE_ROUTE)};
  globalThis.fetch = async () => Response.json({ error: "offline" }, { status: 503 });
  getLedger();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/queue/import/outcome") return queueImportOutcomeRoute(req);
      if (path === "/api/queue/import") return importQueueRowRoute(req);
      return new Response("not found", { status: 404 });
    },
  });
  console.log(server.port);`;

// A person on the source's server pressing "check move".
const sourceCheck = `import { checkQueueMoveRoute } from ${JSON.stringify(QUEUE_ROUTE)};
  const [id] = process.argv.slice(1);
  const res = await checkQueueMoveRoute(
    new Request("http://127.0.0.1:3030/api/queue/" + id + "/move/check", { method: "POST" }),
    { id },
  );
  console.log(JSON.stringify({ status: res.status, ...(await res.json()) }));
  process.exit(0);`;

let dir: string;
let source: Ledger;
let destination: Ledger;
let server: ReturnType<typeof Bun.spawn>;
let port: number;
/** Another ledger, with rows and an import count of its own, whose server also answers as alpha. */
let other: Ledger;
let otherServer: ReturnType<typeof Bun.spawn>;
let otherPort: number;
/**
 * The rows the older build moved: before the destination could vouch, failed at
 * the destination, failed there while its older server held another delivery,
 * still held by another of its servers, landed, and landed before the
 * workspace's name pointed at another ledger.
 */
let rows: {
  early: number;
  failed: number;
  fenced: number;
  held: number;
  landed: number;
  renamed: number;
  replayed: number;
};

const env = (workspace: string, home = workspace) => ({
  ...process.env,
  ONESHOT_GTM_HOME: join(dir, home),
  ONESHOT_GTM_WORKSPACES: dir,
  ONESHOT_GTM_WORKSPACE: workspace,
  PORT: "3030",
});
/** Point the workspace name alpha at the server on `alphaPort`. */
const register = (alphaPort: number, home: string) =>
  writeFileSync(
    join(dir, "registry.json"),
    JSON.stringify({
      default: "default",
      workspaces: {
        default: { home: join(dir, "default"), port: 3030, createdAt: "2026-12-01T00:00:00Z" },
        alpha: { home: join(dir, home), port: alphaPort, createdAt: "2026-12-01T00:00:00Z" },
      },
    }),
  );
/** A destination server process on `home`, answering as alpha; resolves to its port. */
async function serve(home: string) {
  const child = Bun.spawn([process.execPath, "-e", destinationServer], {
    env: env("alpha", home),
    stdout: "pipe",
    stderr: "inherit",
  });
  const first = await (child.stdout as ReadableStream<Uint8Array>).getReader().read();
  return { child, port: Number(new TextDecoder().decode(first.value).trim()) };
}
const person = (id: number) => `legacy-${id}@example.com`;

/** The older build's reservation of a pending row: it names no destination and no ledger. */
function reserveAsOlderBuild(dedupeKey: string): number {
  const id = source.enqueueTarget({
    playName: "show-hn",
    payload: { name: "Ada", email: dedupeKey },
    dedupeKey,
    source: "manual",
  })!;
  const before = source.getQueueRow(id)!;
  const note = "moved to alpha #0a0b0c0d";
  source.setQueueStatus({ id, status: "rejected", decidedBy: "human", notes: note });
  const raw = new Database(join(dir, "default", "ledger.sqlite"));
  try {
    raw
      .query(
        "INSERT INTO queue_moves (move_id, queue_id, state, started_at, restore_json, reserved_note) VALUES (?, ?, 'pending', ?, ?, ?)",
      )
      .run(
        `legacy-${id}`,
        id,
        new Date().toISOString(),
        JSON.stringify({ status: "pending", notes: before.notes, revision: before.revision }),
        note,
      );
  } finally {
    raw.close();
  }
  return id;
}

/** The older build's import of a source row, to the destination's server on `to`: no move id. */
const olderImport = (id: number, to = port, signal?: AbortSignal) =>
  fetch(`http://127.0.0.1:${to}/api/queue/import`, {
    signal,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      playName: "show-hn",
      dedupeKey: source.getQueueRow(id)!.dedupe_key,
      source: "manual",
      payload: { name: "Ada", email: source.getQueueRow(id)!.dedupe_key },
      movedFrom: { workspace: "default", queueId: id },
    }),
  });

/** The check route in a source server process. */
async function check(id: number) {
  const child = Bun.spawn([process.execPath, "-e", sourceCheck, String(id)], {
    env: env("default"),
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(child.stdout).text();
  expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
  return JSON.parse(out.trim().split("\n").at(-1)!) as { status: number; unreported: number };
}

/** The move as the source's ledger holds it after the check. */
function move(id: number) {
  const raw = new Database(join(dir, "default", "ledger.sqlite"), { readonly: true });
  try {
    return raw
      .query("SELECT state, destination, destination_ledger FROM queue_moves WHERE queue_id = ?")
      .get(id);
  } finally {
    raw.close();
  }
}

/** When the source recorded that the row's move began. */
function startedAt(id: number): string {
  const raw = new Database(join(dir, "default", "ledger.sqlite"), { readonly: true });
  try {
    const found = raw.query("SELECT started_at FROM queue_moves WHERE queue_id = ?").get(id);
    return (found as { started_at: string }).started_at;
  } finally {
    raw.close();
  }
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function withHeldOlderImport(
  id: number,
  run: (release: () => Promise<Response>) => Promise<void>,
) {
  const holdDir = mkdtempSync(join(dir, "older-"));
  const hold = (name: "hold" | "held" | "release") => join(holdDir, name);
  const controller = new AbortController();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let pending: Promise<Response> | undefined;
  try {
    writeFileSync(hold("hold"), "");
    child = Bun.spawn([process.execPath, OLDER_SERVER], {
      env: { ...env("alpha"), OLDER_IMPORT_HOLD: holdDir },
      stdout: "pipe",
      stderr: "inherit",
    });
    const said = await (child.stdout as ReadableStream<Uint8Array>).getReader().read();
    const olderPort = Number(new TextDecoder().decode(said.value).trim());
    pending = olderImport(id, olderPort, controller.signal);
    // Observe rejection immediately, even while the scenario is checking the source.
    void pending.catch(() => {});
    for (let tries = 0; !existsSync(hold("held")) && tries < 500; tries++) await pause(20);
    expect(existsSync(hold("held"))).toBe(true);
    await run(() => {
      writeFileSync(hold("release"), "");
      return pending!;
    });
  } finally {
    writeFileSync(hold("release"), "");
    controller.abort();
    await pending?.catch(() => {});
    child?.kill("SIGKILL");
    await child?.exited;
    rmSync(holdDir, { recursive: true, force: true });
  }
}
/** `write` while another writer holds the destination's ledger: a write there gives up. */
async function whileLedgerBusy(write: () => Promise<void>, home = "alpha"): Promise<void> {
  const writer = new Database(join(dir, home, "ledger.sqlite"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    await write();
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "oneshot-legacy-move-"));
  for (const ws of ["default", "alpha", "alpha-other"])
    mkdirSync(join(dir, ws), { recursive: true });
  source = new Ledger(join(dir, "default", "ledger.sqlite"));
  const held = (home = "alpha") => new Ledger(join(dir, home, "ledger.sqlite"));
  for (const home of ["alpha", "alpha-other"]) {
    destination = held(home);
    destination.enqueueTarget({
      playName: "show-hn",
      payload: { name: "Grace", email: "held-before@example.com" },
      dedupeKey: "held-before@example.com",
      source: "manual",
    });
    destination.close();
  }
  other = held("alpha-other");

  // Moved while the destination held a row, but before the count beside its ledger
  // was lost: opened again, it vouches for its imports only from then on.
  await pause(1_100);
  const early = reserveAsOlderBuild(person(1));
  await pause(20);
  rmSync(join(dir, "alpha", "ledger.sqlite.imports"));
  destination = held();
  ({ child: server, port } = await serve("alpha"));
  ({ child: otherServer, port: otherPort } = await serve("alpha-other"));
  register(port, "alpha");

  // Moved once each ledger held a row and an import count it has kept since.
  await pause(20);
  const failed = reserveAsOlderBuild(person(2));
  // Its import reaches the destination's server while another writer holds the ledger:
  // the write gives up, and the older build hears a server error and records nothing.
  await whileLedgerBusy(async () => expect((await olderImport(failed)).status).toBe(500));
  const fenced = reserveAsOlderBuild(person(6));
  const heldElsewhere = reserveAsOlderBuild(person(4));
  const landed = reserveAsOlderBuild(person(3));
  expect((await olderImport(landed)).status).toBe(201);
  const renamed = reserveAsOlderBuild(person(5));
  expect((await olderImport(renamed)).status).toBe(201);
  const replayed = reserveAsOlderBuild(person(7));
  expect((await olderImport(replayed)).status).toBe(201);
  rows = { early, failed, fenced, held: heldElsewhere, landed, renamed, replayed };
  // A check asks only about a move older than its mover's own wait for the answer.
  await pause(IMPORT_WAIT_MS + 100);
}, 120_000);

afterAll(async () => {
  for (const child of [server, otherServer]) {
    child?.kill("SIGKILL");
    await child?.exited;
  }
  source?.close();
  destination?.close();
  other?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("an older build's move whose answer was lost, checked from the source", () => {
  it("is recorded imported when the destination holds the person, and the source row stays moved", async () => {
    const id = rows.landed;
    expect(await check(id)).toEqual({ status: 200, ok: true, unreported: 0 });
    expect(move(id)).toEqual({ state: "imported", destination: null, destination_ledger: null });
    expect(source.getQueueRow(id)).toMatchObject({
      status: "rejected",
      notes: "moved to alpha #0a0b0c0d",
    });
    expect(destination.getQueueRowByDedupe("show-hn", person(3))).toMatchObject({
      status: "pending",
    });
  }, 60_000);

  it("stays held after a failed legacy delivery and settles imported when a late delivery lands", async () => {
    const id = rows.failed;
    expect(destination.getQueueRowByDedupe("show-hn", person(2))).toBeNull();
    expect(await check(id)).toEqual({ status: 200, ok: true, unreported: 1 });
    expect(move(id)).toEqual({ state: "pending", destination: null, destination_ledger: null });
    expect(source.getQueueRow(id)).toMatchObject({
      status: "rejected",
      notes: "moved to alpha #0a0b0c0d",
    });
    expect(destination.legacyImportRefused({ workspace: "default", queueId: id })).toBe(false);
    const late = await olderImport(id);
    expect(late.status).toBe(201);
    expect(destination.getQueueRowByDedupe("show-hn", person(2))).not.toBeNull();
    expect(await check(id)).toEqual({ status: 200, ok: true, unreported: 0 });
    expect(move(id)).toEqual({ state: "imported", destination: null, destination_ledger: null });
    expect(source.getQueueRow(id)!.status).toBe("rejected");
  }, 60_000);

  it("stays held with a persisted legacy refusal that still fences an older writer and permits a named import", async () => {
    const id = rows.fenced;
    await withHeldOlderImport(id, async (release) => {
      await whileLedgerBusy(async () => expect((await olderImport(id)).status).toBe(500));
      expect(destination.getQueueRowByDedupe("show-hn", person(6))).toBeNull();
      // A prior build's persisted refusal still protects against its outstanding older writers.
      destination.queueImportOutcome(`legacy:default:${id}`);
      expect(await check(id)).toEqual({ status: 200, ok: true, unreported: 1 });
      expect(move(id)).toEqual({ state: "pending", destination: null, destination_ledger: null });
      expect(source.getQueueRow(id)).toMatchObject({
        status: "rejected",
        notes: "moved to alpha #0a0b0c0d",
      });
      // The older build's server goes on to its write: its handler asks nothing first.
      expect((await release()).status).toBe(500);
      expect(destination.getQueueRowByDedupe("show-hn", person(6))).toBeNull();
      expect(source.getQueueRow(id)!.status).toBe("rejected");
      const again = await fetch(`http://127.0.0.1:${port}/api/queue/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          playName: "show-hn",
          dedupeKey: person(6),
          source: "manual",
          payload: { name: "Ada", email: person(6) },
          movedFrom: { workspace: "default", queueId: id, moveId: `again-${id}` },
        }),
      });
      expect(again.status).toBe(201);
      expect(destination.getQueueRowByDedupe("show-hn", person(6))).toMatchObject({
        status: "pending",
      });
    });
  }, 60_000);

  it("stays reserved while an older build's server sharing the destination ledger may still write the import, and is recorded imported once it has", async () => {
    const id = rows.held;
    await withHeldOlderImport(id, async (release) => {
      // The answering server never took this import: another server of the workspace holds it.
      expect(await check(id)).toEqual({ status: 200, ok: true, unreported: 1 });
      expect(move(id)).toEqual({ state: "pending", destination: null, destination_ledger: null });
      expect(source.getQueueRow(id)).toMatchObject({
        status: "rejected",
        notes: "moved to alpha #0a0b0c0d",
      });
      expect(destination.legacyImportRefused({ workspace: "default", queueId: id })).toBe(false);
      // That server's write, by the older build's own handler: the row, with no question asked first.
      expect((await release()).status).toBe(201);
      expect(destination.getQueueRowByDedupe("show-hn", person(4))).not.toBeNull();
      expect(await check(id)).toEqual({ status: 200, ok: true, unreported: 0 });
      expect(move(id)).toEqual({ state: "imported", destination: null, destination_ledger: null });
      expect(source.getQueueRow(id)).toMatchObject({
        status: "rejected",
        notes: "moved to alpha #0a0b0c0d",
      });
    });
  }, 60_000);

  it("stays reserved while the workspace's name points at another ledger, whatever rows and import count that one holds", async () => {
    const id = rows.renamed;
    register(otherPort, "alpha-other");
    try {
      expect(other.getQueueRowByDedupe("show-hn", "held-before@example.com")).not.toBeNull();
      expect(Date.parse(other.restoredAt()!)).toBeLessThan(Date.parse(startedAt(id)));
      expect(await check(id)).toEqual({ status: 200, ok: true, unreported: 1 });
      expect(move(id)).toEqual({ state: "pending", destination: null, destination_ledger: null });
      expect(source.getQueueRow(id)).toMatchObject({
        status: "rejected",
        notes: "moved to alpha #0a0b0c0d",
      });
      expect(other.legacyImportRefused({ workspace: "default", queueId: id })).toBe(false);
    } finally {
      register(port, "alpha");
    }
    // The ledger the move went to holds the person.
    expect(await check(id)).toEqual({ status: 200, ok: true, unreported: 0 });
    expect(move(id)).toEqual({ state: "imported", destination: null, destination_ledger: null });
  }, 60_000);

  it("stays held after a failed replay to a replacement ledger while the original retains its import", async () => {
    const id = rows.replayed;
    register(otherPort, "alpha-other");
    try {
      expect(Date.parse(other.restoredAt()!)).toBeLessThan(Date.parse(startedAt(id)));
      const ask = () =>
        fetch(`http://127.0.0.1:${otherPort}/api/queue/import/outcome`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            legacy: {
              workspace: "default",
              queueId: id,
              playName: "show-hn",
              dedupeKey: person(7),
            },
            startedAt: startedAt(id),
          }),
        });
      // Refresh shared people before taking the write lock so the replay fails at its import write.
      expect(await (await ask()).json()).toMatchObject({ outcome: "unknown" });
      await whileLedgerBusy(async () => {
        expect((await olderImport(id, otherPort)).status).toBe(500);
      }, "alpha-other");
      const word = await (await ask()).json();
      const checked = await check(id);
      const original = destination.getQueueRowByDedupe("show-hn", person(7));
      expect(checked).toEqual({ status: 200, ok: true, unreported: 1 });
      expect(word).toMatchObject({ outcome: "unknown", queueId: null });
      expect(move(id)).toEqual({ state: "pending", destination: null, destination_ledger: null });
      expect(source.getQueueRow(id)).toMatchObject({
        status: "rejected",
        notes: "moved to alpha #0a0b0c0d",
      });
      expect(source.moveRefusal(source.getQueueRow(id)!)).toBe("moving");
      expect(original).toMatchObject({ status: "pending" });
      expect(other.getQueueRowByDedupe("show-hn", person(7))).toBeNull();
      expect(other.legacyImportRefused({ workspace: "default", queueId: id })).toBe(false);
    } finally {
      register(port, "alpha");
    }
    expect(await check(id)).toEqual({ status: 200, ok: true, unreported: 0 });
    expect(move(id)).toEqual({ state: "imported", destination: null, destination_ledger: null });
  }, 60_000);

  it("stays reserved when the move began before the destination could vouch for its imports, and nothing is recorded", async () => {
    const id = rows.early;
    expect(await check(id)).toEqual({ status: 200, ok: true, unreported: 1 });
    expect(move(id)).toEqual({ state: "pending", destination: null, destination_ledger: null });
    expect(source.getQueueRow(id)).toMatchObject({
      status: "rejected",
      notes: "moved to alpha #0a0b0c0d",
    });
    expect(destination.legacyImportRefused({ workspace: "default", queueId: id })).toBe(false);
  }, 60_000);
});
