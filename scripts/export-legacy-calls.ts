/** Archive the previous dialler's local records before retiring carrier access.
 * Audio stays with the previous provider. Never connect to a network or change the ledger.
 */
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";

export function exportLegacyCalls(source: string, destination: string): number {
  const db = new Database(source, { readonly: true });
  try {
    const columns = new Set(
      db
        .query<{ name: string }, []>("PRAGMA table_info(calls)")
        .all()
        .map((row) => row.name),
    );
    if (!columns.has("provider")) throw new Error("No calls ledger at the supplied path");
    // Version 27 predates provider transcript IDs.
    const transcript = columns.has("transcript_sid") ? "transcript_sid" : "NULL";
    const refs = columns.has("call_ref")
      ? "call_ref, recording_ref, transcript_ref"
      : `provider_call_sid AS call_ref, recording_sid AS recording_ref, ${transcript} AS transcript_ref`;
    const discard = columns.has("discard_recording") ? "AND discard_recording = 0" : "";
    const rows = db
      .query(`SELECT id, prospect_id, provider, started_at, duration_sec, outcome, note,
      ${refs}, transcript_status, transcript_json, summary_json
      FROM calls WHERE provider IN ('twilio','bridge') ${discard} ORDER BY id`)
      .all();
    writeFileSync(destination, JSON.stringify({ version: 1, calls: rows }, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    return rows.length;
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const [source, destination] = Bun.argv.slice(2);
  if (!source || !destination || Bun.argv.length !== 4)
    throw new Error("Usage: bun scripts/export-legacy-calls.ts <ledger.sqlite> <new-archive.json>");
  const count = exportLegacyCalls(source, destination);
  console.log(
    `Exported ${count} legacy calls. Audio must be downloaded from the original carrier.`,
  );
}
