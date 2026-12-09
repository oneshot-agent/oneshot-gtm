import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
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
    session: restored.ledger.ledgerSession(),
  });
  // Nothing was recorded by asking, and a source that names no start time is told the same.
  expect(await restored.ask({ moveId })).toMatchObject({ outcome: "unknown" });
  expect(restored.ledger.importedQueueId(moveId)).toBeNull();

  // A move begun after the ledger was put back is answered as ever.
  await new Promise((done) => setTimeout(done, 5));
  expect(
    await restored.ask({
      moveId: "begun-after",
      startedAt: new Date().toISOString(),
      session: restored.ledger.ledgerSession(),
    }),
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

  // The upgrade starts the count from the imports the ledger holds, and nothing
  // shows what it held before: it answers only for what it has a record of.
  const upgraded = await server();
  expect(upgraded.ledger.restoredAt()).not.toBeNull();
  expect(await upgraded.ask({ moveId, startedAt })).toMatchObject({ outcome: "imported" });
  expect(await upgraded.ask({ moveId: "begun-before-the-count", startedAt })).toMatchObject({
    outcome: "unknown",
  });
  upgraded.ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(upgraded.file + suffix, { force: true });
  copyFileSync(backup, upgraded.file);

  const restored = await server();
  expect(restored.ledger.ledgerIdentity()).toBe(token);
  expect(restored.ledger.restoredAt()).not.toBeNull();
  expect(await restored.ask({ moveId, startedAt })).toMatchObject({ outcome: "unknown" });
  restored.ledger.close();
}, 60_000);

afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * A workspace of its own whose ledger imported one move after `backup` was
 * taken, when it had counted none, and was then closed.
 */
async function importedAfterBackup(moveId: string) {
  vi.stubEnv("ONESHOT_GTM_HOME", mkdtempSync(join(tmpdir(), "oneshot-restore-")));
  const live = await server();
  const backup = `${live.file}.backup`;
  const raw = new Database(live.file);
  try {
    raw.exec(`VACUUM INTO '${backup}'`);
    expect(raw.query("SELECT imports FROM ledger_identity").get()).toEqual({ imports: 0 });
  } finally {
    raw.close();
  }
  const startedAt = new Date().toISOString();
  const res = await live.importMovedQueueRowRoute(
    post("import/v2", {
      playName: "show-hn",
      dedupeKey: `${moveId}@example.com`,
      source: "manual",
      payload: { name: "Ada", email: `${moveId}@example.com` },
      movedFrom: { workspace: "beta", queueId: 9, moveId },
      toLedger: live.ledger.ledgerIdentity(),
    }),
  );
  expect(res.status).toBe(201);
  await live.importRederiveSettled();
  live.ledger.close();
  const putBack = () => {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(live.file + suffix, { force: true });
    copyFileSync(backup, live.file);
  };
  return { file: live.file, startedAt, putBack };
}

it("a ledger put back with the file beside it lost answers for no move begun before", async () => {
  const moveId = "landed-then-lost-with-its-count";
  const { file, startedAt, putBack } = await importedAfterBackup(moveId);
  putBack();
  rmSync(`${file}.imports`);

  const restored = await server();
  expect(await restored.ask({ moveId, startedAt })).toMatchObject({ outcome: "unknown" });
  expect(restored.ledger.importedQueueId(moveId)).toBeNull();
  await new Promise((done) => setTimeout(done, 5));
  expect(
    await restored.ask({
      moveId: "begun-after",
      startedAt: new Date().toISOString(),
      session: restored.ledger.ledgerSession(),
    }),
  ).toMatchObject({ outcome: "refused" });
  restored.ledger.close();
}, 60_000);

it("a ledger put back a second time still does not answer for the move it lost", async () => {
  const moveId = "landed-then-lost-twice";
  const { startedAt, putBack } = await importedAfterBackup(moveId);
  putBack();
  const once = await server();
  expect(await once.ask({ moveId, startedAt })).toMatchObject({ outcome: "unknown" });
  once.ledger.close();
  // The backup holds no record that it was ever put back; the file beside it does.
  putBack();

  const twice = await server();
  expect(await twice.ask({ moveId, startedAt })).toMatchObject({ outcome: "unknown" });
  expect(twice.ledger.importedQueueId(moveId)).toBeNull();
  twice.ledger.close();
}, 60_000);

it("a ledger put back together with the file beside it, both from before an import, does not answer for that move", async () => {
  vi.stubEnv("ONESHOT_GTM_HOME", mkdtempSync(join(tmpdir(), "oneshot-restore-")));
  const live = await server();
  const token = live.ledger.ledgerIdentity();
  // What the source read from the destination's health answer before it sent the move.
  const session = live.ledger.ledgerSession();
  const since = live.ledger.restoredAt();
  const backup = `${live.file}.backup`;
  const raw = new Database(live.file);
  try {
    raw.exec(`VACUUM INTO '${backup}'`);
  } finally {
    raw.close();
  }
  copyFileSync(`${live.file}.imports`, `${backup}.imports`);

  // The move begins after the time both copies vouch from.
  await new Promise((done) => setTimeout(done, 5));
  const startedAt = new Date().toISOString();
  const moveId = "landed-then-lost-with-a-matching-count";
  const dedupeKey = `${moveId}@example.com`;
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
  live.ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(live.file + suffix, { force: true });
  copyFileSync(backup, live.file);
  copyFileSync(`${backup}.imports`, `${live.file}.imports`);

  // Nothing on disk shows the ledger was put back: token, count and time all match.
  const restored = await server();
  expect(restored.ledger.ledgerIdentity()).toBe(token);
  expect(restored.ledger.restoredAt()).toBe(since);
  expect(Date.parse(startedAt)).toBeGreaterThan(Date.parse(since!));
  expect(restored.ledger.getQueueRowByDedupe("show-hn", dedupeKey)).toBeNull();
  expect(restored.ledger.ledgerSession()).not.toBe(session);
  expect(await restored.ask({ moveId, startedAt, session })).toEqual({
    outcome: "unknown",
    queueId: null,
    ledger: token,
    session: restored.ledger.ledgerSession(),
  });
  const recorded = new Database(restored.file, { readonly: true });
  try {
    expect(recorded.query("SELECT move_id FROM queue_imports").all()).toEqual([]);
  } finally {
    recorded.close();
  }
  restored.ledger.close();
}, 60_000);

it("a refusal on record is answered under the server session that gave it, by whichever server reads it back", async () => {
  vi.stubEnv("ONESHOT_GTM_HOME", mkdtempSync(join(tmpdir(), "oneshot-restore-")));
  const first = await server();
  const session = first.ledger.ledgerSession();
  await new Promise((done) => setTimeout(done, 5));
  const startedAt = new Date().toISOString();
  expect(await first.ask({ moveId: "refused-then-restarted", startedAt, session })).toMatchObject({
    outcome: "refused",
    session,
  });
  // A refusal a build without sessions recorded names none: no source takes it for its own.
  const raw = new Database(first.file);
  try {
    raw
      .query(
        "INSERT INTO queue_imports (move_id, outcome, recorded_at) VALUES ('refused-by-an-older-build', 'refused', ?)",
      )
      .run(startedAt);
  } finally {
    raw.close();
  }
  first.ledger.close();

  const restarted = await server();
  expect(restarted.ledger.ledgerSession()).not.toBe(session);
  expect(
    await restarted.ask({ moveId: "refused-then-restarted", startedAt, session }),
  ).toMatchObject({ outcome: "refused", session });
  const older = (await restarted.ask({
    moveId: "refused-by-an-older-build",
    startedAt,
    session,
  })) as Record<string, unknown>;
  expect(older).toMatchObject({ outcome: "refused" });
  expect(older).not.toHaveProperty("session");
  restarted.ledger.close();
}, 60_000);
