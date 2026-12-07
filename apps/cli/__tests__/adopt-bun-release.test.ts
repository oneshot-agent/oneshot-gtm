import { afterEach, beforeEach, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Ledger, LedgerBunReleaseError } from "@oneshot-gtm/core";
import {
  countsTriggerWrites,
  LEDGER_MIGRATIONS,
  LEDGER_SCHEMA_VERSION,
  recordLegacyWriteCount,
  runLedgerMigrations,
} from "../../../packages/core/src/ledger-schema.ts";
import { commandAdoptBunRelease } from "../src/commands/adopt-bun-release.ts";
import { CommandExit } from "../src/output.ts";

let ledgerPath: string;
let port: number;
beforeEach(() => {
  ledgerPath = join(
    tmpdir(),
    `oneshot-gtm-adopt-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  new Ledger(ledgerPath).close();
  // As a ledger set up on a Bun release that counts the other way.
  const db = new Database(ledgerPath);
  recordLegacyWriteCount(db, !countsTriggerWrites());
  db.close();
  const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
  port = probe.port!;
  probe.stop(true);
});
afterEach(() => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${ledgerPath}${suffix}`, { force: true });
});

const opens = (): boolean => {
  try {
    new Ledger(ledgerPath).close();
    return true;
  } catch (err) {
    if (err instanceof LedgerBunReleaseError) return false;
    throw err;
  }
};

it("moves the ledger to this Bun release only when told everything is stopped", async () => {
  await expect(commandAdoptBunRelease({ allStopped: false, port, ledgerPath })).rejects.toThrow(
    CommandExit,
  );
  expect(opens()).toBe(false);
  await commandAdoptBunRelease({ allStopped: true, port, ledgerPath });
  expect(opens()).toBe(true);
});

it("refuses while a dashboard still answers for the workspace", async () => {
  const server = Bun.serve({ port, fetch: () => new Response("") });
  try {
    await expect(commandAdoptBunRelease({ allStopped: true, port, ledgerPath })).rejects.toThrow(
      CommandExit,
    );
  } finally {
    server.stop(true);
  }
  expect(opens()).toBe(false);
});

it("upgrades a ledger the released build left so the current build opens it", async () => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${ledgerPath}${suffix}`, { force: true });
  const old = new Database(ledgerPath);
  runLedgerMigrations(
    old,
    LEDGER_MIGRATIONS.filter((m) => m.version <= 36),
  );
  old.close();
  expect(opens()).toBe(false);
  await commandAdoptBunRelease({ allStopped: true, port, ledgerPath });
  const db = new Database(ledgerPath, { readonly: true });
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: LEDGER_SCHEMA_VERSION });
  db.close();
  expect(opens()).toBe(true);
});
