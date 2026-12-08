/** A local deadline ended the wait, not the underlying purchase. */
export class PendingPaidOperationError extends Error {
  constructor(
    public readonly operation: string,
    public readonly live: Promise<unknown>,
  ) {
    super(`${operation} is still outstanding after its deadline`);
    this.name = "PendingPaidOperationError";
  }
}

export function rethrowPendingPaid(
  err: unknown,
  operation: string,
  live: Promise<unknown> | undefined,
): void {
  if (live && String((err as Error)?.message ?? "").startsWith(`${operation} deadline exceeded`)) {
    throw new PendingPaidOperationError(operation, live);
  }
}
