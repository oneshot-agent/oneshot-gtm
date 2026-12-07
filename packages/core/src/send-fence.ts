import { AsyncLocalStorage } from "node:async_hooks";

/**
 * A send's proof that it still holds what it claimed (a queue row's sending
 * marker), asked at the provider boundary: a sender that stalled while another
 * took the row over stops there, without sending.
 */
const fence = new AsyncLocalStorage<() => boolean>();

/** A send stopped at the provider boundary because its claim was taken over. */
export class SendClaimLostError extends Error {
  override readonly name = "SendClaimLostError";
}

/** Run `fn` with `stillOwned` asked immediately before each provider send inside it. */
export function withSendFence<T>(stillOwned: () => boolean, fn: () => Promise<T>): Promise<T> {
  return fence.run(stillOwned, fn);
}

/** Throws `SendClaimLostError` when the surrounding send no longer holds its claim. */
export function assertSendClaim(what: string): void {
  const stillOwned = fence.getStore();
  if (stillOwned && !stillOwned()) {
    throw new SendClaimLostError(
      `${what}: another sender took this row over; nothing was sent from here`,
    );
  }
}
