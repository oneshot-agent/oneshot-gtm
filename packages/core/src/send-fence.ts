import { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * A send's proof that it still holds what it claimed (a queue row's sending
 * marker), asked at the provider boundary: a sender that stalled while another
 * took the row over stops there, without sending. The ticket names the claim
 * so a send that runs in another process (a LinkedIn account another
 * workspace owns) can ask the same question there.
 */
export type SendClaimTicket = {
  ledger: string;
  queueId: number;
  marker: string;
  /**
   * Set by a sender that sends the row's saved draft and payload as stored at
   * this revision. One that redrafts, or reads its offer anew, sets none.
   */
  revision?: number | null;
};

const fence = new AsyncLocalStorage<{ stillOwned: () => boolean; ticket: SendClaimTicket }>();

/** A send stopped at the provider boundary because its claim was taken over. */
export class SendClaimLostError extends Error {
  override readonly name = "SendClaimLostError";
}

/** Whether the row the ticket names still carries its marker, read from its own ledger. */
export function ticketStillOwned(ticket: SendClaimTicket): boolean {
  const db = new Database(ticket.ledger, { readonly: true });
  try {
    const row = db
      .query("SELECT send_started_at FROM target_queue WHERE id = ?")
      .get(ticket.queueId) as { send_started_at: string | null } | null;
    return row?.send_started_at === ticket.marker;
  } finally {
    db.close();
  }
}

/** Run `fn` with `stillOwned` asked immediately before each provider send inside it. */
export function withSendFence<T>(
  ticket: SendClaimTicket,
  fn: () => Promise<T>,
  stillOwned: () => boolean = () => ticketStillOwned(ticket),
): Promise<T> {
  return fence.run({ stillOwned, ticket }, fn);
}

/** The claim the surrounding send holds, for a send handed to another process. */
export function currentSendClaim(): SendClaimTicket | null {
  return fence.getStore()?.ticket ?? null;
}

/** Throws `SendClaimLostError` when the surrounding send no longer holds its claim. */
export function assertSendClaim(what: string): void {
  const current = fence.getStore();
  if (current && !current.stillOwned()) {
    throw new SendClaimLostError(
      `${what}: another sender took this row over; nothing was sent from here`,
    );
  }
}
