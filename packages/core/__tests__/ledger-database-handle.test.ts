import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { Ledger, openLedgerDatabase } from "../src/ledger.ts";

// LinkedIn delivery rewrites channel_events in other workspaces' ledgers on a
// plain connection. Without a busy timeout, BEGIN IMMEDIATE fails the instant
// that workspace's server holds the write lock.

let dbPath: string;

beforeEach(() => {
  dbPath = join(
    tmpdir(),
    `oneshot-gtm-test-handle-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  new Ledger(dbPath).close();
});

afterEach(() => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
});

/**
 * Another process holds the write lock until the test tells it when to release.
 * Startup readiness is separate from the lock duration under test, and every
 * path, including a failed startup or assertion, terminates and joins the child.
 */
class LockHolderExitedBeforeReady extends Error {}

async function holdWriteLock() {
  const deadline = performance.now() + 10_000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await startLockHolder(deadline);
    } catch (error) {
      // Parallel suite runs have observed a zero exit before this fixture
      // acquires its lock. Retry only that precondition, at most three starts
      // within one readiness deadline; never retry the database assertions.
      if (!(error instanceof LockHolderExitedBeforeReady) || attempt === 2) throw error;
    }
  }
}

async function startLockHolder(deadline: number) {
  const marker = `${dbPath}.locked`;
  const release = `${dbPath}.release`;
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { Database } = require("bun:sqlite");
       const db = new Database(${JSON.stringify(dbPath)});
       db.exec("BEGIN IMMEDIATE");
       const fs = require("node:fs");
       fs.writeFileSync(${JSON.stringify(marker)}, "1");
       const deadline = performance.now() + 15000;
       while (!fs.existsSync(${JSON.stringify(release)})) {
         if (performance.now() >= deadline) throw new Error("parent did not release the write lock");
         Bun.sleepSync(10);
       }
       Bun.sleepSync(Number(fs.readFileSync(${JSON.stringify(release)}, "utf8")));
       db.exec("COMMIT");
       db.close();`,
    ],
    { stdout: "ignore", stderr: "inherit" },
  );
  const cleanup = async () => {
    try {
      if (child.exitCode === null) child.kill();
      await child.exited;
    } finally {
      rmSync(marker, { force: true });
      rmSync(release, { force: true });
      rmSync(`${release}.tmp`, { force: true });
    }
  };
  try {
    // Full-suite process startup can exceed two seconds under load. This is a
    // readiness bound, not a change to the database's busy timeout.
    while (!existsSync(marker)) {
      if (child.exitCode === 0 && !child.signalCode)
        throw new LockHolderExitedBeforeReady("lock holder exited 0 before readiness");
      if (child.exitCode !== null)
        throw new Error(`lock holder exited ${child.exitCode} before readiness`);
      if (performance.now() >= deadline)
        throw new Error("lock holder did not become ready within 10 seconds");
      await Bun.sleep(10);
    }
    return {
      exited: child.exited,
      releaseAfter: (ms: number) => {
        writeFileSync(`${release}.tmp`, String(ms));
        renameSync(`${release}.tmp`, release);
      },
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function beginImmediate(db: Database): void {
  db.transaction(() => {
    db.query("SELECT 1 FROM channel_events LIMIT 1").get();
  }).immediate();
}

describe("openLedgerDatabase", () => {
  it("waits out another process's write lock instead of failing", async () => {
    const holder = await holdWriteLock();
    let db: Database | undefined;
    try {
      db = openLedgerDatabase(dbPath);
      holder.releaseAfter(1500);
      expect(() => beginImmediate(db!)).not.toThrow();
      expect(await holder.exited).toBe(0);
    } finally {
      try {
        db?.close();
      } finally {
        await holder.cleanup();
      }
    }
  }, 15_000);

  it("a bare connection fails on the same lock (the bug this replaces)", async () => {
    const holder = await holdWriteLock();
    let db: Database | undefined;
    try {
      db = new Database(dbPath);
      // The child keeps its lock through the assertion, regardless of scheduling.
      expect(() => beginImmediate(db!)).toThrow(/locked|busy/i);
    } finally {
      try {
        db?.close();
      } finally {
        await holder.cleanup();
      }
    }
  }, 15_000);

  it("opens read-only handles that still read", () => {
    const db = openLedgerDatabase(dbPath, { readonly: true });
    try {
      expect(db.query("SELECT COUNT(*) AS n FROM prospects").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});
