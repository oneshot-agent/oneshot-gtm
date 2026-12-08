import { beforeEach, describe, expect, it, vi } from "vitest";
import { Database } from "bun:sqlite";
import { __resetInflight, beginDraining, beginSend, endSend, getLedger } from "@oneshot-gtm/core";
import { health } from "../src/api/health.ts";

function req(): Request {
  return new Request("http://localhost/api/health", { headers: { host: "127.0.0.1:3030" } });
}

describe("health route — which workspace answered", () => {
  it("names the workspace this server acts as, so a probe can tell servers apart", async () => {
    vi.stubEnv("ONESHOT_GTM_WORKSPACE", "acme");
    try {
      expect(await health(req()).json()).toMatchObject({ ok: true, workspace: "acme" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("health route — in-flight send count for the restart guard", () => {
  beforeEach(() => {
    __resetInflight();
  });

  it("reports zero in-flight sends and not draining when idle", async () => {
    const body = (await health(req()).json()) as {
      ok: boolean;
      inFlightSends: number;
      draining: boolean;
    };
    expect(body).toMatchObject({ ok: true, inFlightSends: 0, draining: false });
  });

  it("reflects the live in-flight count and draining flag", async () => {
    beginSend();
    beginSend();
    beginDraining();
    const busy = (await health(req()).json()) as { inFlightSends: number; draining: boolean };
    expect(busy).toMatchObject({ inFlightSends: 2, draining: true });

    endSend();
    endSend();
    const idle = (await health(req()).json()) as { inFlightSends: number };
    expect(idle.inFlightSends).toBe(0);
  });
});

describe("health route — the ledger token a move's source binds to", () => {
  it("answers promptly with the token while another connection holds the write lock", async () => {
    const ledger = getLedger();
    const token = ledger.ledgerIdentity();
    const writer = new Database(ledger.ledgerFile());
    writer.exec("BEGIN IMMEDIATE");
    try {
      const started = Date.now();
      const body = (await health(req()).json()) as { ledger?: string; queueMoveReports?: boolean };
      expect(Date.now() - started).toBeLessThan(1000);
      expect(body).toMatchObject({
        queueMoveReports: true,
        ledger: token,
        ledgerSession: ledger.ledgerSession(),
      });
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
  });

  it("reads the token from the file, never through getLedger and its write path", async () => {
    const token = getLedger().ledgerIdentity();
    // A fresh module, so no token is cached, under a getLedger that may not be called.
    vi.resetModules();
    vi.doMock("@oneshot-gtm/core", async () => ({
      ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
      getLedger: () => {
        throw new Error("health must not open the ledger through getLedger");
      },
    }));
    try {
      const fresh = await import("../src/api/health.ts");
      const body = (await fresh.health(req()).json()) as { ledger?: string };
      expect(body.ledger).toBe(token);
    } finally {
      vi.doUnmock("@oneshot-gtm/core");
      vi.resetModules();
    }
  });
});
