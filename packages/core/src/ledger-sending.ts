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
  const canon = canonEmail(email);
  const row = db.query("SELECT identity_id FROM sender_assignments WHERE email = ?").get(canon) as
    | { identity_id: string }
    | undefined;
  if (row) return row.identity_id;
  const held = db
    .query("SELECT identity_id FROM sender_assignment_holds WHERE email = ?")
    .get(canon) as { identity_id: string } | undefined;
  return held?.identity_id ?? null;
}

/**
 * Pin a prospect email to a sending identity. INSERT OR IGNORE + read-back
 * makes concurrent first-touches race-safe: both callers end up using the
 * single winning assignment instead of splitting the thread across senders.
 * `firstSendHold`: keep the pin in `sender_assignment_holds` until
 * `clearSenderAssignment` or `settleSenderAssignment` so older builds cannot
 * adopt it without joining the hold count.
 */
export function assignSender(
  db: Database,
  email: string,
  identityId: string,
  opts: { firstSendHold?: boolean } = {},
): string {
  const canon = canonEmail(email);
  return db
    .transaction(() => {
      const settled = db
        .query("SELECT identity_id FROM sender_assignments WHERE email = ?")
        .get(canon) as { identity_id: string } | undefined;
      if (settled) return settled.identity_id;
      const held = db
        .query("SELECT identity_id FROM sender_assignment_holds WHERE email = ?")
        .get(canon) as { identity_id: string } | undefined;
      if (held) return held.identity_id;
      if (opts.firstSendHold) {
        db.prepare(
          "INSERT INTO sender_assignment_holds(email, identity_id, holds) VALUES(?, ?, 1)",
        ).run(canon, identityId);
      } else {
        db.prepare("INSERT OR IGNORE INTO sender_assignments(email, identity_id) VALUES(?, ?)").run(
          canon,
          identityId,
        );
      }
      return getSenderAssignment(db, canon) ?? identityId;
    })
    .immediate();
}

/**
 * The pin a send resolves through. While first sends still hold it, this send
 * takes a hold too (`held`), read and counted in one write transaction, so a
 * deferring holder in any process cannot roll the pin back under a send that
 * has not written its outbound_sends row yet.
 */
export function joinSenderAssignment(
  db: Database,
  email: string,
): { identityId: string; held: boolean } | null {
  const canon = canonEmail(email);
  const readSettled = () =>
    db.query("SELECT identity_id FROM sender_assignments WHERE email = ?").get(canon) as
      | { identity_id: string }
      | undefined;
  const settled = readSettled();
  if (settled) return { identityId: settled.identity_id, held: false };
  const readHold = () =>
    db
      .query("SELECT identity_id, holds FROM sender_assignment_holds WHERE email = ?")
      .get(canon) as { identity_id: string; holds: number } | undefined;
  if (!readHold()) return null;
  return db
    .transaction(() => {
      const liveSettled = readSettled();
      if (liveSettled) return { identityId: liveSettled.identity_id, held: false };
      const liveHold = readHold();
      if (!liveHold) return null;
      db.prepare("UPDATE sender_assignment_holds SET holds = holds + 1 WHERE email = ?").run(canon);
      return { identityId: liveHold.identity_id, held: true };
    })
    .immediate();
}

/** A first send on this pin reached a provider attempt: the pin is permanent. */
export function settleSenderAssignment(db: Database, email: string): void {
  const canon = canonEmail(email);
  db.transaction(() => {
    const held = db
      .query("SELECT identity_id, assigned_at FROM sender_assignment_holds WHERE email = ?")
      .get(canon) as { identity_id: string; assigned_at: string } | undefined;
    if (!held) return;
    db.prepare("DELETE FROM sender_assignment_holds WHERE email = ?").run(canon);
    db.prepare(
      "INSERT OR IGNORE INTO sender_assignments(email, identity_id, assigned_at) VALUES(?, ?, ?)",
    ).run(canon, held.identity_id, held.assigned_at);
  }).immediate();
}

/**
 * Give back one first-send hold when that send defers before attempting
 * delivery (e.g. direct mailbox credentials are missing), and remove the pin
 * once no hold is left. Never clears a settled pin, one another first send
 * still holds, or one whose prospect already has a sent email or a live
 * outbound send record on this identity.
 */
export function clearSenderAssignment(db: Database, email: string, identityId: string): boolean {
  const canon = canonEmail(email);
  return db
    .transaction(() => {
      const row = db
        .query(
          "SELECT holds, assigned_at FROM sender_assignment_holds WHERE email = ? AND identity_id = ?",
        )
        .get(canon, identityId) as { holds: number; assigned_at: string } | undefined;
      if (!row || row.holds <= 0) return false;
      if (row.holds > 1) {
        db.prepare(
          "UPDATE sender_assignment_holds SET holds = holds - 1 WHERE email = ? AND identity_id = ?",
        ).run(canon, identityId);
        return false;
      }
      const keepPin =
        hasPriorEmailSend(db, canon) ||
        db
          .query(
            `SELECT 1 FROM outbound_sends
             WHERE lower(trim(recipient)) = ? AND identity_id = ? AND status != 'failed'
             LIMIT 1`,
          )
          .get(canon, identityId) != null;
      db.prepare("DELETE FROM sender_assignment_holds WHERE email = ? AND identity_id = ?").run(
        canon,
        identityId,
      );
      if (keepPin) {
        db.prepare(
          "INSERT OR IGNORE INTO sender_assignments(email, identity_id, assigned_at) VALUES(?, ?, ?)",
        ).run(canon, identityId, row.assigned_at);
        return false;
      }
      return true;
    })
    .immediate();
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
