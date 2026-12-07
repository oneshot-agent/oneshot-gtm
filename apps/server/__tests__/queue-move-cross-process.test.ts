import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { Ledger } from "@oneshot-gtm/core";

// Two server processes on one workspace ledger move the same approved row.
// Each process knows only its own moves, so a failed move must learn from the
// ledger whether another process's move imported the row or may still. Real
// child processes run the production route; the destination is a real HTTP
// server in this process that holds or refuses each import.

const QUEUE_ROUTE = new URL("../src/api/queue.ts", import.meta.url).pathname;

// The move route in its own process. With a `ready`/`go` pair it reads the row,
// then waits before reserving it: the window in which another process moves it.
const server = `import { getLedger } from "@oneshot-gtm/core";
  import { moveQueueRowRoute } from ${JSON.stringify(QUEUE_ROUTE)};
  const fs = require("node:fs");
  const [id, ready, go] = process.argv.slice(1);
  if (ready) {
    const ledger = getLedger();
    const read = ledger.getQueueRow.bind(ledger);
    ledger.getQueueRow = (rowId) => {
      ledger.getQueueRow = read;
      const row = read(rowId);
      fs.writeFileSync(ready, "1");
      const deadline = Date.now() + 30_000;
      while (!fs.existsSync(go)) {
        if (Date.now() >= deadline) throw new Error("move test release timed out");
        Bun.sleepSync(10);
      }
      return row;
    };
  }
  const res = await moveQueueRowRoute(
    new Request("http://127.0.0.1:3030/api/queue/" + id + "/move", {
      method: "POST",
      body: JSON.stringify({ workspace: "alpha" }),
    }),
    { id },
  );
  console.log(res.status);
  process.exit(0);`;

// A person on another server process of the workspace: reconciles the row's
// moves, and where that is refused, approves it from as fresh a read as a page has.
const reviewer = `import { getLedger } from "@oneshot-gtm/core";
  import { approveQueueRoute, reconcileQueueMoveRoute } from ${JSON.stringify(QUEUE_ROUTE)};
  const [id] = process.argv.slice(1);
  const row = getLedger().getQueueRow(Number(id));
  const post = (path, body) =>
    new Request("http://127.0.0.1:3030/api/queue/" + id + path, {
      method: "POST",
      body: JSON.stringify(body),
    });
  const read = { revision: row.revision, reviewedReservation: row.notes };
  const reconciled = await reconcileQueueMoveRoute(post("/move/reconcile", read), { id });
  const approved = reconciled.ok ? null : await approveQueueRoute(post("/approve", read), { id });
  console.log(
    JSON.stringify({
      reconcile: reconciled.status,
      error: (await reconciled.json()).error,
      approve: approved?.status,
    }),
  );
  process.exit(0);`;

// A merge-base build's server mid-move, in that build's own statements: its
// reservation names no owner, and its settlement writes pending moves only.
// It holds its destination's answer until `go` names it.
const legacyMover = `import { getLedger } from "@oneshot-gtm/core";
  import { Database } from "bun:sqlite";
  const fs = require("node:fs");
  const [id, note, file, ready, go] = process.argv.slice(1);
  const ledger = getLedger();
  const found = ledger.getQueueRow(Number(id));
  ledger.setQueueStatus({ id: found.id, status: "rejected", decidedBy: "human", notes: note });
  const raw = new Database(file);
  raw
    .query("INSERT INTO queue_moves (move_id, queue_id, state, started_at, restore_json, reserved_note) VALUES ('legacy', ?, 'pending', ?, ?, ?)")
    .run(
      found.id,
      new Date(Date.now() - 86_400_000).toISOString(),
      JSON.stringify({ status: found.status, notes: found.notes, revision: found.revision }),
      note,
    );
  fs.writeFileSync(ready, "1");
  const deadline = Date.now() + 30_000;
  while (!fs.existsSync(go)) {
    if (Date.now() >= deadline) throw new Error("legacy mover release timed out");
    Bun.sleepSync(10);
  }
  const state = fs.readFileSync(go, "utf8");
  raw
    .query("UPDATE queue_moves SET state = ? WHERE move_id = ? AND queue_id = ? AND state = 'pending'")
    .run(state, "legacy", found.id);
  const held = raw
    .query("SELECT 1 FROM queue_moves WHERE queue_id = ? AND state IN ('imported', 'pending') LIMIT 1")
    .get(found.id);
  if (state === "failed" && !held) {
    const last = raw
      .query("SELECT restore_json, reserved_note FROM queue_moves WHERE queue_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(found.id);
    ledger.restoreQueueMoveIf({
      ...JSON.parse(last.restore_json),
      id: found.id,
      reservedNotes: last.reserved_note,
    });
  }
  console.log(0);
  process.exit(0);`;

let dir: string;
let ledger: Ledger;
let destination: ReturnType<typeof Bun.serve>;
let children: Array<{ child: ReturnType<typeof Bun.spawn>; status: Promise<number> }>;
/** Each import the destination received, answered when its `reply` is called. */
let imports: Array<{ reply: (status: number) => void }>;

function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (check()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(poll, 10);
    };
    poll();
  });
}

function spawnScript(script: string, args: string[]) {
  const child = Bun.spawn([process.execPath, "-e", script, ...args], {
    env: {
      ...process.env,
      ONESHOT_GTM_HOME: join(dir, "default"),
      ONESHOT_GTM_WORKSPACES: dir,
      ONESHOT_GTM_WORKSPACE: "default",
      PORT: "3030",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const printed = (async () => {
    const out = await new Response(child.stdout).text();
    const err = await new Response(child.stderr).text();
    expect(await child.exited, err).toBe(0);
    return out.trim().split("\n").at(-1)!;
  })();
  const status = printed.then(Number);
  // Teardown may kill a paused child before the test reaches its status assertion.
  void status.catch(() => {});
  children.push({ child, status });
  return { child, status, printed };
}

function spawnServer(id: number, pause?: { ready: string; go: string }) {
  return spawnScript(server, [String(id), ...(pause ? [pause.ready, pause.go] : [])]);
}

async function review(id: number) {
  return JSON.parse(await spawnScript(reviewer, [String(id)]).printed) as {
    reconcile: number;
    error?: string;
    approve?: number;
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oneshot-move-processes-"));
  for (const ws of ["default", "alpha"]) mkdirSync(join(dir, ws), { recursive: true });
  imports = [];
  children = [];
  destination = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/health") return Response.json({ workspace: "alpha" });
      if (path !== "/api/queue/import") return new Response("not found", { status: 404 });
      await req.json();
      const status = await new Promise<number>((reply) => {
        imports.push({ reply });
      });
      return status === 201
        ? Response.json({ queueId: 77, reused: false }, { status })
        : Response.json({ error: "refused" }, { status });
    },
  });
  writeFileSync(
    join(dir, "registry.json"),
    JSON.stringify({
      default: "default",
      workspaces: {
        default: { home: join(dir, "default"), port: 3030, createdAt: "2026-12-01T00:00:00Z" },
        alpha: {
          home: join(dir, "alpha"),
          port: destination.port,
          createdAt: "2026-12-01T00:00:00Z",
        },
      },
    }),
  );
  ledger = new Ledger(join(dir, "default", "ledger.sqlite"));
});

afterEach(async () => {
  try {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.allSettled(children.flatMap(({ child, status }) => [child.exited, status]));
  } finally {
    await destination.stop(true);
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function approvedRow(): number {
  const id = ledger.enqueueTarget({
    playName: "show-hn",
    payload: { name: "Ada", email: "ada@example.com" },
    dedupeKey: "ada@example.com",
    source: "manual",
  })!;
  ledger.setQueueDraft({
    id,
    draft: { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true },
  });
  ledger.setQueueStatus({ id, status: "approved" });
  return id;
}

describe("overlapping moves of one row from two server processes", () => {
  it.each(["after", "before"] as const)(
    "a move that fails %s the other process's move imports the row restores no approval",
    async (order) => {
      const id = approvedRow();
      const pause = { ready: join(dir, "ready"), go: join(dir, "go") };
      // The second process reads the row while it is still approved.
      const second = spawnServer(id, pause);
      await until(() => existsSync(pause.ready), "the second process's read");
      expect(ledger.getQueueRow(id)!.status).toBe("approved");

      const first = spawnServer(id);
      await until(() => imports.length === 1, "the first process's import");
      expect(ledger.getQueueRow(id)!.status).toBe("rejected");
      const firstImport = imports[0]!;
      if (order === "after") {
        firstImport.reply(201);
        expect(await first.status).toBe(200);
      }

      // The second process reserves the row under its own note, and its
      // destination refuses the person.
      writeFileSync(pause.go, "1");
      await until(() => imports.length === 2, "the second process's import");
      imports[1]!.reply(409);
      expect(await second.status).toBe(409);
      expect(ledger.getQueueRow(id)!.status).toBe("rejected");

      if (order === "before") {
        firstImport.reply(201);
        expect(await first.status).toBe(200);
      }
      // The destination holds the person; nothing here may send to them.
      expect(ledger.getQueueRow(id)!.status).toBe("rejected");
      expect(ledger.getQueueRow(id)!.notes).toMatch(/^moved to alpha #[0-9a-f]{8}$/);
      expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
    },
    60_000,
  );

  it.each([0, 1])(
    "restores the original approval when both imports refuse, with process %i refusing first",
    async (firstReply) => {
      const id = approvedRow();
      const before = ledger.getQueueRow(id)!;
      const servers = [spawnServer(id)];
      await until(() => imports.length === 1, "the first import");
      servers.push(spawnServer(id));
      await until(() => imports.length === 2, "the second import");
      for (const index of [firstReply, 1 - firstReply]) {
        imports[index]!.reply(409);
        expect(await servers[index]!.status).toBe(409);
        if (index === firstReply) expect(ledger.getQueueRow(id)?.status).toBe("rejected");
      }
      expect(ledger.getQueueRow(id)).toMatchObject({
        status: "approved",
        notes: before.notes,
        approved_revision: before.revision,
      });
    },
    60_000,
  );

  it("preserves a founder's rejection from another server while a move awaits its reply", async () => {
    const id = approvedRow();
    const move = spawnServer(id);
    await until(() => imports.length === 1, "the destination import");
    ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human" });
    imports[0]!.reply(409);
    expect(await move.status).toBe(409);
    expect(ledger.getQueueRow(id)?.status).toBe("rejected");
  }, 60_000);

  it("keeps the source reservation when the import response is inconclusive", async () => {
    const id = approvedRow();
    const move = spawnServer(id);
    await until(() => imports.length === 1, "the destination import");
    imports[0]!.reply(500);
    expect(await move.status).toBe(500);
    expect(ledger.getQueueRow(id)?.status).toBe("rejected");
    expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
  }, 60_000);

  it("refuses a reviewed approval from another process until the move reports, and after a lost answer until a person reconciles it", async () => {
    const id = approvedRow();
    const move = spawnServer(id);
    await until(() => imports.length === 1, "the destination import");
    const held = ledger.getQueueRow(id)!;
    const reviewed = { id, revision: held.revision!, reviewedReservation: held.notes };
    expect(ledger.approveQueueRowAsReviewed(reviewed)).toBe("moving");
    imports[0]!.reply(500);
    expect(await move.status).toBe(500);
    expect(ledger.approveQueueRowAsReviewed(reviewed)).toBe("moving");
    expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
    expect(ledger.reconcileQueueMoves({ id, reviewedReservation: held.notes! })).toBe(1);
    expect(ledger.approveQueueRowAsReviewed(reviewed)).toBe("approved");
  }, 60_000);

  it("an approval refused during another process's move stays refused once its import lands, short of an explicit reclaim", async () => {
    const id = approvedRow();
    const seen = ledger.getQueueRow(id)!.revision!;
    const move = spawnServer(id);
    await until(() => imports.length === 1, "the destination import");
    expect(ledger.approveQueueRowAsReviewed({ id, revision: seen })).toBe("moving");
    imports[0]!.reply(201);
    expect(await move.status).toBe(200);
    expect(ledger.approveQueueRowAsReviewed({ id, revision: seen })).toBe("changed");
    expect(ledger.getQueueRow(id)!.status).toBe("rejected");
    expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
  }, 60_000);

  it("a move that fails alone, in one process, restores the approval it reserved", async () => {
    const id = approvedRow();
    const before = ledger.getQueueRow(id)!;
    const only = spawnServer(id);
    await until(() => imports.length === 1, "the import");
    imports[0]!.reply(409);
    expect(await only.status).toBe(409);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "approved",
      notes: null,
      revision: before.revision,
      approved_revision: before.revision,
    });
    // A later move of the same row is not held by this one's settled record.
    const again = spawnServer(id);
    await until(() => imports.length === 2, "the second import");
    imports[1]!.reply(409);
    expect(await again.status).toBe(409);
    expect(ledger.getQueueRow(id)!.status).toBe("approved");
  }, 60_000);
});

describe("reconciling a move another server process reserved", () => {
  /** The row's move records, read and aged as another connection to the ledger would. */
  const moveRecords = (id: number, startedAt?: string) => {
    const raw = new Database(join(dir, "default", "ledger.sqlite"));
    try {
      if (startedAt) raw.query("UPDATE queue_moves SET started_at = ?").run(startedAt);
      return raw
        .query(
          "SELECT state, restore_json IS NOT NULL AS snapshot, reconciled_at IS NOT NULL AS reconciled FROM queue_moves WHERE queue_id = ?",
        )
        .all(id);
    } finally {
      raw.close();
    }
  };

  it.each(["imports", "refuses"] as const)(
    "is refused while that server still awaits its destination, however long, and the destination then %s",
    async (outcome) => {
      const id = approvedRow();
      const before = ledger.getQueueRow(id)!;
      const move = spawnServer(id);
      await until(() => imports.length === 1, "the destination import");
      const held = ledger.getQueueRow(id)!;
      // Held far past any hand-over's usual length: age says nothing about the mover.
      moveRecords(id, new Date(Date.now() - 86_400_000).toISOString());

      const refused = await review(id);
      expect(refused).toMatchObject({ reconcile: 409, approve: 409 });
      expect(refused.error).toMatch(/still running/);
      expect(
        ledger.reconcileQueueMoves({
          id,
          reviewedReservation: held.notes,
          ownMovesEnded: true,
          olderBuildStopped: true,
        }),
      ).toBe("moving");
      expect(moveRecords(id)).toEqual([{ state: "pending", snapshot: 1, reconciled: 0 }]);
      expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: held.notes });
      expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);

      imports[0]!.reply(outcome === "imports" ? 201 : 409);
      expect(await move.status).toBe(outcome === "imports" ? 200 : 409);
      if (outcome === "imports") {
        expect(moveRecords(id)).toMatchObject([{ state: "imported" }]);
        expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: held.notes });
        expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);
      } else {
        expect(ledger.getQueueRow(id)).toMatchObject({
          status: "approved",
          notes: before.notes,
          approved_revision: before.revision,
        });
      }
    },
    60_000,
  );

  it.each(["imports", "refuses"] as const)(
    "is refused for a held merge-base server's move, which names no process, and its destination then %s",
    async (outcome) => {
      const id = approvedRow();
      const before = ledger.getQueueRow(id)!;
      const note = "moved to alpha #0a0b0c0d";
      const pause = { ready: join(dir, "ready"), go: join(dir, "go") };
      const mover = spawnScript(legacyMover, [
        String(id),
        note,
        join(dir, "default", "ledger.sqlite"),
        pause.ready,
        pause.go,
      ]);
      await until(() => existsSync(pause.ready), "the older server's reservation");

      const refused = await review(id);
      expect(refused).toMatchObject({ reconcile: 409, approve: 409 });
      expect(refused.error).toMatch(/older build/);
      expect(moveRecords(id)).toEqual([{ state: "pending", snapshot: 1, reconciled: 0 }]);
      expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);

      writeFileSync(pause.go, outcome === "imports" ? "imported" : "failed");
      expect(await mover.status).toBe(0);
      expect(ledger.getQueueRow(id)).toMatchObject(
        outcome === "imports"
          ? { status: "rejected", notes: note }
          : { status: "approved", notes: before.notes, approved_revision: before.revision },
      );
      expect(moveRecords(id)).toMatchObject([
        { state: outcome === "imports" ? "imported" : "failed" },
      ]);
    },
    60_000,
  );

  it("is accepted once that server has stopped with its import unanswered, whatever the move's age", async () => {
    const id = approvedRow();
    const move = spawnServer(id);
    await until(() => imports.length === 1, "the destination import");
    const held = ledger.getQueueRow(id)!;
    move.child.kill("SIGKILL");
    await move.child.exited;
    // The destination answers a connection nobody reads any more.
    imports[0]!.reply(500);

    // Until the time the destination was given to commit has passed, it may still import.
    const raw = new Database(join(dir, "default", "ledger.sqlite"));
    const commitBy = (at: number) =>
      raw
        .query("UPDATE queue_moves SET commit_by = ? WHERE queue_id = ?")
        .run(new Date(at).toISOString(), id);
    commitBy(Date.now() + 10 * 60_000);
    const early = await review(id);
    expect(early).toMatchObject({ reconcile: 409, approve: 409 });
    expect(early.error).toMatch(/may still import/);
    try {
      commitBy(Date.now() - 1000);
    } finally {
      raw.close();
    }
    expect(await review(id)).toMatchObject({ reconcile: 200 });
    // Reconciling approves nothing; the reviewed approval that follows does.
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: held.notes });
    expect(
      ledger.approveQueueRowAsReviewed({
        id,
        revision: held.revision!,
        reviewedReservation: held.notes,
      }),
    ).toBe("approved");
  }, 60_000);
});
