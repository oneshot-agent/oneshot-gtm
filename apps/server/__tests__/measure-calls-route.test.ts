import { beforeEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { getLedger } from "@oneshot-gtm/core";
import { logCallRoute } from "../src/api/calls.ts";
import { measureCalls } from "../src/api/measure.ts";

const req = (qs = ""): Request =>
  new Request(`http://localhost/api/measure/calls${qs}`, {
    headers: { host: "127.0.0.1:3030" },
  });

beforeEach(() => {
  getLedger();
  const db = new Database(`${process.env["ONESHOT_GTM_HOME"]}/ledger.sqlite`);
  db.exec("DELETE FROM calls; DELETE FROM channel_events;");
  db.close();
});

describe("measureCalls & scriptTechnique route validation", () => {
  it("returns call funnel metrics split by technique and filters by play / sinceDays", async () => {
    const ledger = getLedger();
    const p1 = ledger.upsertProspect({ name: "Alex", email: "alex@example.test" });
    const p2 = ledger.upsertProspect({ name: "Bea", email: "bea@example.test" });

    const log = (id: number, body: Record<string, unknown>) =>
      logCallRoute(
        new Request(`http://localhost/api/prospects/${id}/call`, {
          method: "POST",
          headers: { "content-type": "application/json", host: "127.0.0.1:3030" },
          body: JSON.stringify(body),
        }),
        { id: String(id) },
      );

    expect(
      (
        await log(p1, {
          outcome: "meeting_booked",
          playName: "show-hn",
          durationSec: 180,
          scriptTechnique: "dos",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await log(p2, {
          outcome: "not_interested",
          playName: "job-change",
          durationSec: 45,
          scriptTechnique: "callout",
        })
      ).status,
    ).toBe(200);
    expect((await log(p1, { outcome: "interested", scriptTechnique: "bogus" })).status).toBe(400);

    const res = measureCalls(req());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      plays: string[];
      total: { dials: number; reached: number; meetings: number };
      arms: Array<{ technique: string; dials: number; meetings: number }>;
    };
    expect(body.plays).toEqual(["job-change", "show-hn"]);
    expect(body.total).toMatchObject({ dials: 2, reached: 2, meetings: 1 });
    expect(body.arms.map((a) => a.technique)).toEqual(["dos", "callout"]);

    const playOnly = (await measureCalls(req("?play=show-hn")).json()) as typeof body;
    expect(playOnly.total.dials).toBe(1);
    expect(playOnly.arms.map((a) => a.technique)).toEqual(["dos"]);

    expect(measureCalls(req("?sinceDays=0")).status).toBe(400);
    expect(measureCalls(req("?sinceDays=999999999999")).status).toBe(400);
    expect(measureCalls(req("?sinceDays=7")).status).toBe(200);
  });
});
