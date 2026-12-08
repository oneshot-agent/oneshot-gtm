import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { Ledger } from "@oneshot-gtm/core";

// A move an older build reserved, whose answer was lost, settled after the
// upgrade. Two server processes on two workspace ledgers: the source runs the
// production check route, which asks the destination's production outcome
// route over HTTP, found through the workspace registry. Nothing answers for
// the destination but its own ledger, and no move is aged by hand.

const QUEUE_ROUTE = new URL("../src/api/queue.ts", import.meta.url).pathname;
const IMPORT_WAIT_MS = 10_000;

// The destination's server: the paths a source and an older build's import reach.
// The imported row's re-derive runs in the background and finds every provider offline.
const destinationServer = `import { importQueueRowRoute, queueImportOutcomeRoute } from ${JSON.stringify(QUEUE_ROUTE)};
  globalThis.fetch = async () => Response.json({ error: "offline" }, { status: 503 });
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
/** The rows the older build moved: before the destination could vouch, never landed, and landed. */
let rows: { early: number; lost: number; landed: number };

const env = (workspace: string) => ({
  ...process.env,
  ONESHOT_GTM_HOME: join(dir, workspace),
  ONESHOT_GTM_WORKSPACES: dir,
  ONESHOT_GTM_WORKSPACE: workspace,
  PORT: "3030",
});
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

/** The older build's import of a source row: no move id. */
const olderImport = (id: number) =>
  fetch(`http://127.0.0.1:${port}/api/queue/import`, {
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

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "oneshot-legacy-move-"));
  for (const ws of ["default", "alpha"]) mkdirSync(join(dir, ws), { recursive: true });
  source = new Ledger(join(dir, "default", "ledger.sqlite"));
  const held = () => new Ledger(join(dir, "alpha", "ledger.sqlite"));
  destination = held();
  destination.enqueueTarget({
    playName: "show-hn",
    payload: { name: "Grace", email: "held-before@example.com" },
    dedupeKey: "held-before@example.com",
    source: "manual",
  });
  destination.close();

  // Moved while the destination held a row, but before the count beside its ledger
  // was lost: opened again, it vouches for its imports only from then on.
  await pause(1_100);
  const early = reserveAsOlderBuild(person(1));
  await pause(20);
  rmSync(join(dir, "alpha", "ledger.sqlite.imports"));
  destination = held();
  server = Bun.spawn([process.execPath, "-e", destinationServer], {
    env: env("alpha"),
    stdout: "pipe",
    stderr: "inherit",
  });
  const first = await (server.stdout as ReadableStream<Uint8Array>).getReader().read();
  port = Number(new TextDecoder().decode(first.value).trim());
  writeFileSync(
    join(dir, "registry.json"),
    JSON.stringify({
      default: "default",
      workspaces: {
        default: { home: join(dir, "default"), port: 3030, createdAt: "2026-12-01T00:00:00Z" },
        alpha: { home: join(dir, "alpha"), port, createdAt: "2026-12-01T00:00:00Z" },
      },
    }),
  );

  // Moved once the destination held a row and an import count it has kept since.
  await pause(20);
  const lost = reserveAsOlderBuild(person(2));
  const landed = reserveAsOlderBuild(person(3));
  expect((await olderImport(landed)).status).toBe(201);
  rows = { early, lost, landed };
  // A check asks only about a move older than its mover's own wait for the answer.
  await pause(IMPORT_WAIT_MS + 100);
}, 60_000);

afterAll(async () => {
  server?.kill("SIGKILL");
  await server?.exited;
  source?.close();
  destination?.close();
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

  it("is recorded failed and the source row restored when the destination shows it never landed, and the late import is refused", async () => {
    const id = rows.lost;
    expect(await check(id)).toEqual({ status: 200, ok: true, unreported: 0 });
    expect(move(id)).toEqual({ state: "failed", destination: null, destination_ledger: null });
    expect(source.getQueueRow(id)).toMatchObject({ status: "pending", notes: null });
    // The older build's import of that row, arriving after the answer.
    const late = await olderImport(id);
    expect(late.status).toBe(409);
    expect(((await late.json()) as { error: string }).error).toMatch(/answered as not imported/);
    expect(destination.getQueueRowByDedupe("show-hn", person(2))).toBeNull();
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
