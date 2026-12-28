import type { Audience } from "@oneshot-gtm/shared-types";

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

/** The audience a queue row is in, by name as configured now, and what placed it there. */
export function rowAudience(
  payload: unknown,
  audiences: readonly Audience[],
): { id: string | null; name: string | null; evidence: string | null } {
  const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const id = text(p["audience"]);
  return {
    id,
    // One removed since still names itself: its rows are in no other.
    name: id ? (audiences.find((a) => a.id === id)?.name ?? id) : null,
    evidence: id ? text(p["audienceEvidence"]) : null,
  };
}
