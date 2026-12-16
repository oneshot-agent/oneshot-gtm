import { beforeEach, describe, expect, it, vi } from "vitest";
import { Database } from "bun:sqlite";
import { getLedger } from "@oneshot-gtm/core";
import { commandMeasureCalls } from "../src/commands/measure.ts";

beforeEach(() => {
  getLedger();
  const db = new Database(`${process.env["ONESHOT_GTM_HOME"]}/ledger.sqlite`);
  db.exec("DELETE FROM calls; DELETE FROM channel_events;");
  db.close();
});

describe("measure calls CLI", () => {
  it("emits technique breakdown JSON and text table", async () => {
    const ledger = getLedger();
    const id = ledger.upsertProspect({ name: "Sam", email: "sam@example.test" });
    ledger.insertCall({
      prospectId: id,
      playName: "show-hn",
      startedAt: new Date().toISOString(),
      outcome: "meeting_booked",
      durationSec: 150,
      scriptTechnique: "dos",
    });
    const chunks: string[] = [];
    const out = vi.spyOn(process.stdout, "write").mockImplementation(((
      chunk: string | Uint8Array,
      encOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ) => {
      chunks.push(String(chunk));
      const done = typeof encOrCb === "function" ? encOrCb : cb;
      done?.(null);
      return true;
    }) as typeof process.stdout.write);
    try {
      await commandMeasureCalls({ json: true });
      const raw = chunks.join("");
      const parsed = JSON.parse(raw) as {
        command: string;
        total: { dials: number; meetings: number };
        arms: Array<{ technique: string; meetings: number }>;
      };
      expect(parsed.command).toBe("measure calls");
      expect(parsed.total).toMatchObject({ dials: 1, meetings: 1 });
      expect(parsed.arms).toMatchObject([{ technique: "dos", meetings: 1 }]);
    } finally {
      out.mockRestore();
    }
  });
});
