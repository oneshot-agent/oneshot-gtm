import type { Query, QueryClient } from "@tanstack/react-query";

/** A read that ran out of time is not tried again: the next one waits behind it. */
export const retryReplies = (failures: number, error: Error): boolean =>
  failures < 3 && error.name !== "TimeoutError";

const waiting = new WeakMap<Query, Promise<void>>();

/** Resolves once `query` has no fetch running. */
function settled(client: QueryClient, query: Query): Promise<void> {
  return new Promise((resolve) => {
    if (query.state.fetchStatus === "idle") return resolve();
    const stop = client.getQueryCache().subscribe(() => {
      if (query.state.fetchStatus !== "idle") return;
      stop();
      resolve();
    });
  });
}

function refreshOne(client: QueryClient, query: Query): Promise<void> {
  const queued = waiting.get(query);
  if (queued) return queued;
  const read = () =>
    client.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false });
  if (query.state.fetchStatus === "idle") return read();
  // The running read may have begun before the change: one more follows it.
  const next = settled(client, query).then(() => {
    waiting.delete(query);
    return read();
  });
  waiting.set(query, next);
  return next;
}

/**
 * Read every Replies list and open conversation again after a change. However
 * often it is called, each has at most one read running and one waiting: the
 * list is large, and the browser cannot take back a read already sent.
 */
export async function refreshReplies(client: QueryClient): Promise<void> {
  const queries = client.getQueryCache().findAll({ queryKey: ["replies"] });
  await Promise.all(queries.map((q) => refreshOne(client, q)));
}
