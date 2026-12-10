import {
  adoptReplacedLinkedInDetails,
  callLinkedInAs,
  fillLinkedInChatAttendees,
  getLinkedInInboxStore,
  linkedInChatsAwaitingAttendees,
  type LinkedInAttendeeFillResult,
} from "@oneshot-gtm/core";
import { c, header, note } from "../output.ts";

const OUTCOME: Record<LinkedInAttendeeFillResult["outcome"], string> = {
  none: "nothing waits for participants",
  unavailable: "cannot fill",
  requested: "bought one sync run; OneShot fills up to 100 chats, newest first",
  would_request: "would buy one sync run; OneShot fills up to 100 chats, newest first",
  waiting: "waiting for the last run to land",
  backoff: "backing off",
  busy: "another process is filling this account",
};

/**
 * `linkedin attendees`: who each LinkedIn chat is with, for chats OneShot
 * listed before reading their participants. First, without the network,
 * what a removed connection of the same member knew: identified people and
 * each chat's participants. Then one bounded, paid sync run per account
 * while such chats with replies remain (OneShot fills participants only
 * inside a sync run). Prints only unless --write. Sends nothing.
 */
export async function commandLinkedInAttendees(opts: { write?: boolean }): Promise<void> {
  const write = opts.write === true;
  header(`linkedin attendees ${write ? "" : c.dim("(dry-run)")}`);
  const store = getLinkedInInboxStore();
  const live = store.accounts().filter((a) => !a.removedAt);
  const before = new Map(
    live.map((a) => [a.key, linkedInChatsAwaitingAttendees(store, a.key).length]),
  );
  const adopted = adoptReplacedLinkedInDetails(store, { write });
  const verb = write ? "Copied" : "Would copy";
  note(
    `${verb} ${adopted.identities} identified people and the participants of ${adopted.attendees} chats from removed connections.`,
  );
  for (const a of live) {
    const name = a.account.display_name ?? a.account.id;
    const r = await fillLinkedInChatAttendees({
      store,
      accountKey: a.key,
      call: callLinkedInAs,
      write,
    });
    note(
      `${name} (${a.workspace}): ${before.get(a.key)} chats with replies wait for participants, ${adopted.waiting[a.key] ?? 0} after the copy · ${OUTCOME[r.outcome]}${r.detail ? ` · ${r.detail}` : ""}`,
    );
  }
  if (!write) note(c.dim("Dry run: pass --write to copy and buy."));
}
