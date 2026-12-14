import { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { it, expect } from "vitest";
import { exportLegacyCalls } from "../../scripts/export-legacy-calls.ts";

it.each([true, false])(
  "exports only retained legacy calls to a new private file (old names %s)",
  (old) => {
    const dir = process.env["ONESHOT_GTM_HOME"]!;
    const source = join(dir, `old-${old}.sqlite`);
    const destination = join(dir, `archive-${old}.json`);
    const db = new Database(source);
    const fields = old
      ? "provider_call_sid,recording_sid,transcript_sid"
      : "call_ref,recording_ref,transcript_ref";
    db.exec(`CREATE TABLE calls(id INTEGER PRIMARY KEY,provider,prospect_id,started_at,duration_sec,outcome,note,
    ${fields},discard_recording,transcript_status,transcript_json,summary_json);
    INSERT INTO calls(provider,${fields},discard_recording,transcript_json)
    VALUES('twilio','call','recording','transcript',0,'[]'),('bridge','a','b','c',0,'[]'),
    ('tel',NULL,NULL,NULL,0,NULL),('oneshot','private',NULL,NULL,0,NULL),('twilio','discard',NULL,NULL,1,NULL);`);
    try {
      expect(exportLegacyCalls(source, destination)).toBe(2);
      expect(statSync(destination).mode & 0o777).toBe(0o600);
      const data = JSON.parse(readFileSync(destination, "utf8"));
      expect(data.calls[0]).toMatchObject({
        call_ref: "call",
        recording_ref: "recording",
        transcript_ref: "transcript",
        transcript_json: "[]",
      });
      expect(data.calls[1].call_ref).toBe("a");
      expect(() => exportLegacyCalls(source, destination)).toThrow();
      expect(db.query("SELECT COUNT(*) AS n FROM calls").get()).toEqual({ n: 5 });
    } finally {
      db.close();
    }
  },
);

it("exports version 27 calls without transcript IDs or discard flags", () => {
  const dir = process.env["ONESHOT_GTM_HOME"]!;
  const source = join(dir, "v27.sqlite");
  const destination = join(dir, "v27.json");
  const db = new Database(source);
  try {
    db.exec(`CREATE TABLE calls(id INTEGER PRIMARY KEY,provider,prospect_id,started_at,duration_sec,outcome,note,
        provider_call_sid,recording_sid,transcript_status,transcript_json,summary_json);
       INSERT INTO calls(provider,provider_call_sid,recording_sid) VALUES('twilio','a','b');`);
    expect(exportLegacyCalls(source, destination)).toBe(1);
    const archive = JSON.parse(readFileSync(destination, "utf8"));
    expect(archive.calls[0]).toMatchObject({
      call_ref: "a",
      recording_ref: "b",
      transcript_ref: null,
    });
  } finally {
    db.close();
  }
});
