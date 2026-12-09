import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { Ledger } from "@oneshot-gtm/core";

// Server processes on one workspace ledger move a row to another workspace.
// Real child processes run the production route; the destination is a real
// HTTP server in this process that holds or refuses each import, and answers
// the source's question of how a move ended as each test sets.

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
  console.log(JSON.stringify({ status: res.status, error: (await res.json()).error }));
  process.exit(0);`;

// A person on another server process of the workspace: asks how the row's
// moves ended, then approves it from as fresh a read as a page has.
const reviewer = `import { getLedger } from "@oneshot-gtm/core";
  import { approveQueueRoute, checkQueueMoveRoute } from ${JSON.stringify(QUEUE_ROUTE)};
  const [id] = process.argv.slice(1);
  const post = (path, body) =>
    new Request("http://127.0.0.1:3030/api/queue/" + id + path, {
      method: "POST",
      body: JSON.stringify(body),
    });
  const checked = await (await checkQueueMoveRoute(post("/move/check", {}), { id })).json();
  const row = getLedger().getQueueRow(Number(id));
  const read = { revision: row.revision, reviewedReservation: row.notes };
  const approved = await approveQueueRoute(post("/approve", read), { id });
  console.log(
    JSON.stringify({
      unreported: checked.unreported,
      approve: approved.status,
      error: (await approved.json()).error,
    }),
  );
  process.exit(0);`;

let dir: string;
let ledger: Ledger;
let destination: ReturnType<typeof Bun.serve>;
let children: Array<{ child: ReturnType<typeof Bun.spawn>; printed: Promise<string> }>;
/** Each import the destination received, answered when its `reply` is called. */
let imports: Array<{ moveId: string; reply: (status: number) => void }>;
/** Whether the destination says, in its health answer, that it reports a move's outcome. */
let reports: boolean;
/** The destination's answer to a source asking how a move ended; null: it does not answer. */
let outcome: "imported" | "refused" | null;
/** The ledger the destination answers from; a test swaps it to stand in for a replaced workspace. */
let destinationLedger: string;
/** When set, the source row is sent while the destination imports, as a sender no marker held would. */
let sendDuringImport: boolean;
/** When set, the destination answers the import as a build without the reporting protocol would. */
let olderImport: boolean;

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
  // Teardown may kill a paused child before the test reads what it printed.
  void printed.catch(() => {});
  children.push({ child, printed });
  return printed;
}

/** The move route in a child process; resolves to its answer. */
function move(id: number, pause?: { ready: string; go: string }) {
  const printed = spawnScript(server, [String(id), ...(pause ? [pause.ready, pause.go] : [])]);
  const answer = printed.then((out) => JSON.parse(out) as { status: number; error?: string });
  // A test that fails before awaiting it must not leave an unhandled rejection; awaiting still throws.
  void answer.catch(() => {});
  return answer;
}

async function review(id: number) {
  return JSON.parse(await spawnScript(reviewer, [String(id)])) as {
    unreported: number;
    approve: number;
    error?: string;
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oneshot-move-processes-"));
  for (const ws of ["default", "alpha"]) mkdirSync(join(dir, ws), { recursive: true });
  imports = [];
  children = [];
  reports = true;
  outcome = null;
  destinationLedger = "alpha-ledger";
  sendDuringImport = false;
  olderImport = false;
  destination = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/health")
        return Response.json({
          workspace: "alpha",
          ...(reports
            ? { queueMoveReports: true, ledger: destinationLedger, ledgerSession: "alpha-session" }
            : {}),
        });
      if (path === "/api/queue/import/outcome") {
        return outcome
          ? Response.json({
              outcome,
              queueId: outcome === "imported" ? 77 : null,
              ledger: destinationLedger,
              session: "alpha-session",
            })
          : Response.json({ error: "busy" }, { status: 503 });
      }
      // A destination restarted on an older build serves only the old import path.
      if (path !== "/api/queue/import/v2" || olderImport)
        return new Response("not found", { status: 404 });
      const body = (await req.json()) as { movedFrom: { moveId: string; queueId: number } };
      const status = await new Promise<number>((reply) => {
        imports.push({ moveId: body.movedFrom.moveId, reply });
      });
      if (sendDuringImport) ledger.setQueueStatus({ id: body.movedFrom.queueId, status: "sent" });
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
    await Promise.allSettled(children.flatMap(({ child, printed }) => [child.exited, printed]));
  } finally {
    await destination.stop(true);
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function pendingRow(notes: string | null = null): number {
  const id = ledger.enqueueTarget({
    playName: "show-hn",
    payload: { name: "Ada", email: "ada@example.com" },
    dedupeKey: "ada@example.com",
    source: "manual",
  })!;
  if (notes) ledger.setQueueNotes({ id, notes });
  return id;
}

/** Age the row's moves past their mover's own wait, as a check made later would find them. */
const ageMoves = (id: number) => {
  const raw = new Database(join(dir, "default", "ledger.sqlite"));
  try {
    raw
      .query("UPDATE queue_moves SET started_at = ? WHERE queue_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), id);
  } finally {
    raw.close();
  }
};

const moveStates = (id: number) => {
  const raw = new Database(join(dir, "default", "ledger.sqlite"), { readonly: true });
  try {
    return raw.query("SELECT state FROM queue_moves WHERE queue_id = ?").all(id);
  } finally {
    raw.close();
  }
};

describe("moving a row to another workspace", () => {
  it("holds the source once the destination imports it, and refuses to move it again", async () => {
    const id = pendingRow();
    const moving = move(id);
    await until(() => imports.length === 1, "the import");
    imports[0]!.reply(201);
    expect((await moving).status).toBe(200);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected" });
    expect(ledger.getQueueRow(id)!.notes).toMatch(/^moved to alpha #[0-9a-f]{8}$/);
    expect(moveStates(id)).toEqual([{ state: "imported" }]);
    expect(await move(id)).toMatchObject({
      status: 409,
      error: expect.stringMatching(/already moved/),
    });
    expect(imports).toHaveLength(1);
  }, 60_000);

  it("refuses an approved row, and writes nothing", async () => {
    const id = pendingRow();
    ledger.approveQueueRowAsReviewed({ id, revision: ledger.getQueueRow(id)!.revision! });
    expect(await move(id)).toMatchObject({ status: 409, error: expect.stringMatching(/approved/) });
    expect(ledger.getQueueRow(id)!.status).toBe("approved");
    expect(moveStates(id)).toEqual([]);
    expect(imports).toHaveLength(0);
  }, 60_000);

  it("refuses a destination whose build cannot report how a move ended, and writes nothing", async () => {
    reports = false;
    const id = pendingRow();
    expect(await move(id)).toMatchObject({
      status: 409,
      error: expect.stringMatching(/older build/),
    });
    expect(ledger.getQueueRow(id)!.status).toBe("pending");
    expect(moveStates(id)).toEqual([]);
  }, 60_000);

  it("restores the row as it was when the destination refuses it", async () => {
    const id = pendingRow("looks good");
    const moving = move(id);
    await until(() => imports.length === 1, "the import");
    imports[0]!.reply(409);
    expect((await moving).status).toBe(409);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", notes: "looks good" });
  }, 60_000);

  it("keeps a founder's rejection made while the move awaited its answer", async () => {
    const id = pendingRow();
    const moving = move(id);
    await until(() => imports.length === 1, "the import");
    ledger.setQueueStatus({ id, status: "rejected", decidedBy: "human", notes: "not a fit" });
    imports[0]!.reply(409);
    expect((await moving).status).toBe(409);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "rejected", notes: "not a fit" });
  }, 60_000);

  it.each([
    ["refused", "pending"],
    ["imported", "rejected"],
  ] as const)(
    "on a lost answer asks the destination, and settles on its word: %s",
    async (word, status) => {
      const id = pendingRow();
      outcome = word;
      const moving = move(id);
      await until(() => imports.length === 1, "the import");
      imports[0]!.reply(500);
      expect((await moving).status).toBe(word === "imported" ? 200 : 500);
      expect(ledger.getQueueRow(id)!.status).toBe(status);
      expect(moveStates(id)).toEqual([{ state: word === "imported" ? "imported" : "failed" }]);
    },
    60_000,
  );

  it("on a lost answer the destination does not give, keeps the row reserved and unapprovable until it does", async () => {
    const id = pendingRow();
    const moving = move(id);
    await until(() => imports.length === 1, "the import");
    imports[0]!.reply(500);
    expect((await moving).error).toMatch(/stays reserved until alpha answers/);
    expect(ledger.getQueueRow(id)!.status).toBe("rejected");
    expect(moveStates(id)).toEqual([{ state: "pending" }]);

    const silent = await review(id);
    expect(silent).toMatchObject({ unreported: 1, approve: 409 });
    expect(silent.error).toMatch(/has not heard back/);
    expect(ledger.dequeueApproved({ playName: "show-hn" })).toEqual([]);

    // The destination answers: the import never landed, and now never will.
    outcome = "refused";
    ageMoves(id);
    const answered = await review(id);
    expect(answered).toMatchObject({ unreported: 0, approve: 200 });
    expect(ledger.getQueueRow(id)!.status).toBe("approved");
  }, 60_000);

  it("believes no other ledger that answers under the destination's name", async () => {
    const id = pendingRow();
    const moving = move(id);
    await until(() => imports.length === 1, "the import");
    // The workspace is recreated while the answer is lost: its new ledger never saw the move.
    destinationLedger = "a-new-alpha-ledger";
    outcome = "refused";
    imports[0]!.reply(500);
    expect((await moving).error).toMatch(/stays reserved until alpha answers/);
    ageMoves(id);
    expect(await review(id)).toMatchObject({ unreported: 1, approve: 409 });
    expect(ledger.getQueueRow(id)!.status).toBe("rejected");
  }, 60_000);

  it("answers a move whose import landed but whose answer was lost as moved", async () => {
    const id = pendingRow();
    outcome = "imported";
    const moving = move(id);
    await until(() => imports.length === 1, "the import");
    imports[0]!.reply(500);
    expect((await moving).status).toBe(200);
    expect(moveStates(id)).toEqual([{ state: "imported" }]);
  }, 60_000);

  it("says so when the source row was sent while the destination imported it", async () => {
    const id = pendingRow();
    sendDuringImport = true;
    const moving = move(id);
    await until(() => imports.length === 1, "the import");
    imports[0]!.reply(201);
    expect(await moving).toMatchObject({
      status: 409,
      error: expect.stringMatching(/sent from here while moving; alpha now holds them/),
    });
    expect(moveStates(id)).toEqual([{ state: "imported" }]);
  }, 60_000);

  it("writes nothing through a destination that restarted on an older build before the import", async () => {
    const id = pendingRow("looks good");
    olderImport = true;
    // Back on the current build when asked: it never saw the move, and now never will.
    outcome = "refused";
    const answer = await move(id);
    expect(answer.status).toBe(404);
    expect(imports).toHaveLength(0);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "pending", notes: "looks good" });
  }, 60_000);

  it("lets only one of two processes moving the same row reserve it", async () => {
    const id = pendingRow();
    const pause = { ready: join(dir, "ready"), go: join(dir, "go") };
    // The second process reads the row while it is still pending.
    const second = move(id, pause);
    await until(() => existsSync(pause.ready), "the second process's read");
    const first = move(id);
    await until(() => imports.length === 1, "the first process's import");
    writeFileSync(pause.go, "1");
    expect(await second).toMatchObject({
      status: 409,
      error: expect.stringMatching(/has not heard back/),
    });
    imports[0]!.reply(201);
    expect((await first).status).toBe(200);
    expect(imports).toHaveLength(1);
    expect(moveStates(id)).toEqual([{ state: "imported" }]);
  }, 60_000);
});
