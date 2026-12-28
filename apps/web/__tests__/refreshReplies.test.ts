import { afterEach, expect, it } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { refreshReplies, retryReplies } from "../src/lib/refreshReplies.ts";

// The Replies list is large and a sent request cannot be taken back, so
// changes made close together must not each start another read of it.

const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

/** A page showing the list, over a server holding `value`. */
function page() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const server = { value: 0, reads: 0, running: 0, most: 0 };
  let release: Array<() => void> = [];
  const observer = new QueryObserver(client, {
    queryKey: ["replies"],
    queryFn: async () => {
      const seen = server.value;
      server.reads++;
      server.most = Math.max(server.most, ++server.running);
      await new Promise<void>((resolve) => release.push(resolve));
      server.running--;
      return seen;
    },
  });
  stops.push(observer.subscribe(() => {}));
  const answer = async () => {
    const waiting = release;
    release = [];
    for (const go of waiting) go();
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { client, server, answer, shown: () => client.getQueryData(["replies"]) };
}

it("follows a running read with one more, however many changes ask for it", async () => {
  const { client, server, answer, shown } = page();
  const done: Promise<void>[] = [];
  for (let i = 1; i <= 8; i++) {
    server.value = i;
    done.push(refreshReplies(client));
  }
  await answer();
  expect(shown()).toBe(0);
  await answer();
  await Promise.all(done);
  expect(shown()).toBe(8);
  expect(server).toMatchObject({ reads: 2, most: 1 });
});

it("reads at once when nothing is running, and again after a change made meanwhile", async () => {
  const { client, server, answer, shown } = page();
  await answer();
  server.value = 1;
  const first = refreshReplies(client);
  expect(server.running).toBe(1);
  server.value = 2;
  const second = refreshReplies(client);
  await answer();
  await first;
  expect(shown()).toBe(1);
  await answer();
  await second;
  expect(shown()).toBe(2);
  expect(server).toMatchObject({ reads: 3, most: 1 });
});

it("does not try a read again that ran out of time", () => {
  expect(retryReplies(0, new Error("503"))).toBe(true);
  expect(retryReplies(3, new Error("503"))).toBe(false);
  expect(retryReplies(0, new DOMException("timed out", "TimeoutError"))).toBe(false);
});
