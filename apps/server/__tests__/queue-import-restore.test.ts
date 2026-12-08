import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Database } from "bun:sqlite";
import type { QueueRow } from "@oneshot-gtm/core";

// A destination's ledger put back from a backup taken before it imported a
// move: it keeps its token and has no record of the move, so it must not tell
// the source that the import never landed.

vi.mock("@oneshot-gtm/find", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/find")>("@oneshot-gtm/find")),
  rederiveQueueRow: async () => ({ ok: false, reason: "test" }),
  ensureQueueRowOffer: async (row: QueueRow) => row,
}));

const post = (path: string, body: unknown) =>
  new Request(`http://127.0.0.1:3030/api/queue/${path}`, {
    method: "POST",
    headers: { host: "127.0.0.1:3030" },
    body: JSON.stringify(body),
  });

/** The destination's server as a fresh process would run it on the ledger file as it is now. */
async function server() {
  vi.resetModules();
  const core = await import("@oneshot-gtm/core");
  const queue = await import("../src/api/queue.ts");
  const ledger = core.getLedger();
  const ask = async (body: unknown) =>
    (await (await queue.queueImportOutcomeRoute(post("import/outcome", body))).json()) as unknown;
  return { ...queue, ledger, ask, file: join(core.configDir(), "ledger.sqlite") };
}

it("a ledger put back from a backup taken before an import does not answer for that move", async () => {
  const live = await server();
  const token = live.ledger.ledgerIdentity();
  const backup = `${live.file}.backup`;
  // SQLite's own backup of the live database, as docs/data-storage.md has it taken.
  const raw = new Database(live.file);
  try {
    raw.exec(`VACUUM INTO '${backup}'`);
  } finally {
    raw.close();
  }

  const startedAt = new Date().toISOString();
  const dedupeKey = "restored@example.com";
  const moveId = "landed-then-lost";
  const res = await live.importMovedQueueRowRoute(
    post("import/v2", {
      playName: "show-hn",
      dedupeKey,
      source: "manual",
      payload: { name: "Ada", email: dedupeKey },
      movedFrom: { workspace: "beta", queueId: 9, moveId },
      toLedger: token,
    }),
  );
  expect(res.status).toBe(201);
  await live.importRederiveSettled();
  // The source never heard: its move is still unreported when the backup is put back.
  live.ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(live.file + suffix, { force: true });
  copyFileSync(backup, live.file);

  const restored = await server();
  expect(restored.ledger.ledgerIdentity()).toBe(token);
  expect(restored.ledger.getQueueRowByDedupe("show-hn", dedupeKey)).toBeNull();
  expect(restored.ledger.restoredAt()).not.toBeNull();
  expect(await restored.ask({ moveId, startedAt })).toEqual({
    outcome: "unknown",
    queueId: null,
    ledger: token,
  });
  // Nothing was recorded by asking, and a source that names no start time is told the same.
  expect(await restored.ask({ moveId })).toMatchObject({ outcome: "unknown" });
  expect(restored.ledger.importedQueueId(moveId)).toBeNull();

  // A move begun after the ledger was put back is answered as ever.
  await new Promise((done) => setTimeout(done, 5));
  expect(
    await restored.ask({ moveId: "begun-after", startedAt: new Date().toISOString() }),
  ).toMatchObject({ outcome: "refused", queueId: null });
  restored.ledger.close();
}, 60_000);

/** Take a ledger file back to how the build before the import count left it: no count, no file beside it. */
function asBeforeTheCount(file: string) {
  const raw = new Database(file);
  try {
    raw.exec(
      "ALTER TABLE ledger_identity DROP COLUMN imports; ALTER TABLE ledger_identity DROP COLUMN restored_at; PRAGMA user_version = 53",
    );
  } finally {
    raw.close();
  }
  rmSync(`${file}.imports`, { force: true });
}

it("a ledger put back to before an import an earlier build committed does not answer for that move either", async () => {
  const earlier = await server();
  const token = earlier.ledger.ledgerIdentity();
  const backup = `${earlier.file}.earlier`;
  const raw = new Database(earlier.file);
  try {
    raw.exec(`VACUUM INTO '${backup}'`);
  } finally {
    raw.close();
  }
  const startedAt = new Date().toISOString();
  const dedupeKey = "earlier-build@example.com";
  const moveId = "landed-before-the-count";
  const res = await earlier.importMovedQueueRowRoute(
    post("import/v2", {
      playName: "show-hn",
      dedupeKey,
      source: "manual",
      payload: { name: "Grace", email: dedupeKey },
      movedFrom: { workspace: "beta", queueId: 11, moveId },
      toLedger: token,
    }),
  );
  expect(res.status).toBe(201);
  await earlier.importRederiveSettled();
  earlier.ledger.close();
  asBeforeTheCount(earlier.file);
  asBeforeTheCount(backup);

  // The upgrade starts the count from the imports the ledger holds: nothing was lost.
  const upgraded = await server();
  expect(upgraded.ledger.restoredAt()).toBeNull();
  expect(await upgraded.ask({ moveId, startedAt })).toMatchObject({ outcome: "imported" });
  upgraded.ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(upgraded.file + suffix, { force: true });
  copyFileSync(backup, upgraded.file);

  const restored = await server();
  expect(restored.ledger.ledgerIdentity()).toBe(token);
  expect(restored.ledger.restoredAt()).not.toBeNull();
  expect(await restored.ask({ moveId, startedAt })).toMatchObject({ outcome: "unknown" });
  restored.ledger.close();
}, 60_000);
