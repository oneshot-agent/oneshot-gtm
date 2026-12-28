import { linkedInViewer } from "../members.ts";

/** How long a list already read answers the same request again, when nothing was written since. */
const REUSE_MS = 5_000;

let writes = 0;
/** Something a list shows may have changed: the next request reads it again. */
export function noteWrite(): void {
  writes++;
}

interface Held {
  writes: number;
  settledAt: number | null;
  answer: Promise<{ body: string; status: number }>;
}
const held = new Map<string, Held>();

/**
 * `read` for a list many requests ask for at once: the same member's repeats
 * share one read and its serialized body. A read that began before a write
 * never answers a request made after it.
 */
export function sharedList(
  name: string,
  read: (req: Request) => Promise<Response>,
): (req: Request) => Promise<Response> {
  return async (req) => {
    const now = Date.now();
    for (const [k, h] of held)
      if (h.writes !== writes || (h.settledAt !== null && now - h.settledAt >= REUSE_MS))
        held.delete(k);
    // The whole viewer: LinkedIn conversations differ between any two members.
    const { email, installOwner, onlyUser } = linkedInViewer(req);
    const key = JSON.stringify([name, email, installOwner, !!onlyUser]);
    let entry = held.get(key);
    if (!entry) {
      const answer = read(req).then(async (r) => ({ body: await r.text(), status: r.status }));
      const next: Held = { writes, settledAt: null, answer };
      entry = next;
      held.set(key, next);
      const drop = () => {
        if (held.get(key) === next) held.delete(key);
      };
      answer.then((a) => {
        if (a.status === 200) next.settledAt = Date.now();
        else drop();
      }, drop);
    }
    const { body, status } = await entry.answer;
    return new Response(body, {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  };
}
