import type { Database } from "bun:sqlite";

/**
 * Sending-identity persistence over a raw Database handle: which
 * `EmailIdentity` a prospect email is pinned to (`sender_assignments`), and
 * per-identity send accounting read off `receipts`/`sequence_events`
 * (`countEmailSendsSince`, `hasPriorEmailSend`, `firstEmailSendAt`).
 * `send-routing.ts` is the caller-facing policy built on these primitives.
 * Extracted from `Ledger` (issue #751); `Ledger` delegates every method here
 * unchanged.
 */

/**
 * Canonical form for matching prospect emails: trim + lowercase. Mirrors the
 * copy in `ledger.ts`, `delivery-health.ts` and `ledger-queue.ts`: a 3-line
 * pure helper, not worth widening any module's public surface for.
 */
function canonEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function getSenderAssignment(db: Database, email: string): string | null {
  const row = db
    .query("SELECT identity_id FROM sender_assignments WHERE email = ?")
    .get(canonEmail(email)) as { identity_id: string } | undefined;
  return row?.identity_id ?? null;
}

/**
 * Pin a prospect email to a sending identity. INSERT OR IGNORE + read-back
 * makes concurrent first-touches race-safe: both callers end up using the
 * single winning assignment instead of splitting the thread across senders.
 */
export function assignSender(db: Database, email: string, identityId: string): string {
  const canon = canonEmail(email);
  db.prepare("INSERT OR IGNORE INTO sender_assignments(email, identity_id) VALUES(?, ?)").run(
    canon,
    identityId,
  );
  return getSenderAssignment(db, canon) ?? identityId;
}

/**
 * Remove a freshly created sender assignment when a first send defers before
 * attempting delivery (e.g. direct mailbox credentials are missing). Never
 * clears an assignment if the prospect already has a sent email or a live
 * outbound send record on this identity.
 */
export function clearSenderAssignment(db: Database, email: string, identityId: string): boolean {
  const canon = canonEmail(email);
  if (hasPriorEmailSend(db, canon)) return false;
  const outbound = db
    .query(
      `SELECT 1 FROM outbound_sends
       WHERE lower(trim(recipient)) = ? AND identity_id = ? AND status != 'failed'
       LIMIT 1`,
    )
    .get(canon, identityId);
  if (outbound) return false;
  const res = db
    .prepare("DELETE FROM sender_assignments WHERE email = ? AND identity_id = ?")
    .run(canon, identityId);
  return res.changes > 0;
}

/**
 * Sends by an identity since `sinceUtcSqlite`. The timestamp MUST be in
 * SQLite datetime('now') format ("YYYY-MM-DD HH:MM:SS", UTC): receipts
 * default created_at to that format, and an ISO string with its 'T'
 * separator compares GREATER than any same-day SQLite timestamp, silently
 * excluding today's rows.
 */
export function countEmailSendsSince(
  db: Database,
  identityId: string,
  sinceUtcSqlite: string,
): number {
  // Plus keyed initial sends that may have gone out but wrote no receipt: an
  // unknown outcome (uncertain), later confirmed in Sent or settled without a
  // resend. Their reservation expires, so without this each one would let an
  // extra send through the cap for the rest of the day (#905). A pending row
  // is still covered by its live reservation; a failed one sent nothing. An
  // uncertain row may count twice until its reservation expires, which errs safe.
  const row = db
    .query(
      `SELECT
         (SELECT COUNT(*) FROM receipts
           WHERE call_type = 'email.send' AND sender_identity = ? AND created_at >= ?)
       + (SELECT COUNT(*) FROM outbound_sends
           WHERE kind = 'initial' AND identity_id = ? AND receipt_id IS NULL
             AND status IN ('uncertain', 'unresolved', 'submitted', 'confirmed', 'not_found')
             AND datetime(last_attempt_at) >= ?) AS n`,
    )
    .get(identityId, sinceUtcSqlite, identityId, sinceUtcSqlite) as { n: number };
  return row.n;
}

/**
 * Did we ever email this address pre-rotation? Used to lazy-pin legacy
 * prospects (e.g. in-flight cadences) to the legacy identity instead of
 * letting the rotation picker move their thread to a new From address.
 */
export function hasPriorEmailSend(db: Database, email: string): boolean {
  const row = db
    .query(
      `SELECT 1 FROM sequence_events se
       JOIN prospects p ON p.id = se.prospect_id
       WHERE p.email = ? AND se.channel = 'email'
         AND se.status IN ('sent','delivered','replied')
       LIMIT 1`,
    )
    .get(canonEmail(email)) as 1 | undefined;
  return row != null;
}

/** First email.send by this identity (warm-up ramp anchor). SQLite-format UTC or null. */
export function firstEmailSendAt(db: Database, identityId: string): string | null {
  const row = db
    .query(
      `SELECT MIN(created_at) AS first FROM receipts
       WHERE call_type = 'email.send' AND sender_identity = ?`,
    )
    .get(identityId) as { first: string | null };
  return row.first;
}

/**
 * How long an unconfirmed send reservation holds capacity. A process killed
 * between picking a sender and writing the receipt must not hold a cap group's
 * budget for the rest of the day (issue #794).
 */
export const SEND_RESERVATION_TTL_MS = 10 * 60 * 1000;

function sqliteUtc(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

/** Hold one send of `groupKey`'s daily budget for `identityId` until it is confirmed (receipt written) or released. */
export function reserveSendSlot(
  db: Database,
  groupKey: string,
  identityId: string,
  now = new Date(),
): number {
  // Reclaim crashed pickers' rows as we go; they no longer count anyway.
  db.prepare("DELETE FROM send_reservations WHERE created_at < ?").run(
    sqliteUtc(new Date(now.getTime() - SEND_RESERVATION_TTL_MS)),
  );
  const res = db
    .prepare("INSERT INTO send_reservations(group_key, identity_id, created_at) VALUES(?, ?, ?)")
    .run(groupKey, identityId, sqliteUtc(now));
  return Number(res.lastInsertRowid);
}

/** Free a reservation (idempotent: a no-op once confirmed, released or swept). */
export function releaseSendReservation(db: Database, id: number): void {
  db.prepare("DELETE FROM send_reservations WHERE id = ?").run(id);
}

/** Live (unexpired) reservations, per cap group and per identity. */
export function liveSendReservations(
  db: Database,
  now = new Date(),
): { byGroup: Map<string, number>; byIdentity: Map<string, number> } {
  const rows = db
    .query(
      `SELECT group_key, identity_id, COUNT(*) AS n FROM send_reservations
       WHERE created_at >= ? GROUP BY group_key, identity_id`,
    )
    .all(sqliteUtc(new Date(now.getTime() - SEND_RESERVATION_TTL_MS))) as {
    group_key: string;
    identity_id: string;
    n: number;
  }[];
  const byGroup = new Map<string, number>();
  const byIdentity = new Map<string, number>();
  for (const r of rows) {
    byGroup.set(r.group_key, (byGroup.get(r.group_key) ?? 0) + r.n);
    byIdentity.set(r.identity_id, (byIdentity.get(r.identity_id) ?? 0) + r.n);
  }
  return { byGroup, byIdentity };
}
