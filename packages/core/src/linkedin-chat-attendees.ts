import { randomUUID } from "node:crypto";
import type { LinkedInSyncStatus } from "./linkedin-fields.ts";
import type {
  LinkedInAccountRecord,
  LinkedInInboxStore,
  LinkedInThreadRecord,
} from "./linkedin-inbox.ts";
import type { LinkedInOperation } from "./linkedin-sdk.ts";
import {
  isPlatformPaused,
  PlatformUnavailableError,
  platformPauseReason,
} from "./platform-health.ts";
import { getReplyReviewStore } from "./reply-review-store.ts";

// No call reads one chat's participants. OneShot fills chats listed without
// them only inside a sync run (up to 100 a run, newest first) and in a nightly
// pass that runs only for an account that has bought a sync. The capture then
// reads the filled chats as changed conversations.

/** Between two bought runs: the platform fills and the capture reads them meanwhile. */
export const ATTENDEE_RUN_INTERVAL_MS = 6 * 3600_000;
/** After a run that filled nothing, or a failure. */
export const ATTENDEE_NO_PROGRESS_MS = 24 * 3600_000;
export const ATTENDEE_RETRY_MS = 30 * 60_000;

/** What the participant fill for one account remembers between ticks. */
export interface LinkedInAttendeeFill {
  /** The run being bought: its key survives a crash, so a run is never bought twice. */
  pending?: { idempotencyKey: string; at: string; waiting?: string[] };
  /** When the last run was accepted, and the chats waiting then. */
  lastRunAt?: string;
  lastRequestId?: string;
  waitingAtLastRun?: string[];
  noProgressChecked?: boolean;
  nextAttemptAt?: string;
  error?: string;
}

export type LinkedInAttendeeFillOutcome =
  /** Nothing waits for participants. */
  | "none"
  /** The account cannot read, or is removed or disconnected. */
  | "unavailable"
  /** A run was bought (or, with `write` off, would be). */
  | "requested"
  | "would_request"
  /** A run is in progress or was bought recently: its fill is still landing. */
  | "waiting"
  /** OneShot is paused, the last try failed, or the last run filled nothing. */
  | "backoff"
  /** Another process holds this account's fill. */
  | "busy";

export interface LinkedInAttendeeFillResult {
  accountKey: string;
  /** Listed chats (with a reply) whose participants have not synced. */
  waiting: number;
  outcome: LinkedInAttendeeFillOutcome;
  detail?: string;
  requestId?: string;
}

const progressKey = (accountKey: string) => `attendees:${accountKey}`;

/**
 * The account's chats with a reply whose participants have not synced,
 * newest first: the ones Replies lists without a name.
 */
export function linkedInChatsAwaitingAttendees(
  store: LinkedInInboxStore,
  accountKey: string,
): LinkedInThreadRecord[] {
  const replied = new Set(
    store.db
      .query<{ id: string }, [string]>(
        `SELECT DISTINCT conversation_id AS id FROM messages WHERE account_key=?
           AND json_extract(data,'$.direction')='inbound' AND NOT COALESCE(json_extract(data,'$.deleted'),0)`,
      )
      .all(accountKey)
      .map((r) => r.id),
  );
  return store
    .threads(accountKey)
    .filter((t) => !t.conversation.attendees_synced && replied.has(t.conversation.id))
    .toSorted((a, b) =>
      (b.conversation.last_message_at ?? "").localeCompare(a.conversation.last_message_at ?? ""),
    );
}

type Call = <T>(workspace: string, operation: LinkedInOperation) => Promise<T>;

/**
 * One bounded step of the participant fill for an account: buys one sync run
 * when chats with replies wait for participants, at most every
 * `ATTENDEE_RUN_INTERVAL_MS`, never while a run is in progress or OneShot is
 * paused, and backs off for a day when the last run filled nothing. With
 * `write` off it only says what it would do. Never throws for a provider
 * failure: the result names it and the next try waits.
 */
export async function fillLinkedInChatAttendees(opts: {
  store: LinkedInInboxStore;
  accountKey: string;
  call: Call;
  write: boolean;
  now?: number;
}): Promise<LinkedInAttendeeFillResult> {
  const { store, accountKey, call, write } = opts;
  const now = opts.now ?? Date.now();
  const a = store.account(accountKey);
  const waitingIds = linkedInChatsAwaitingAttendees(store, accountKey).map(
    (t) => t.conversation.id,
  );
  const waiting = waitingIds.length;
  const result = (
    outcome: LinkedInAttendeeFillOutcome,
    detail?: string,
    requestId?: string,
  ): LinkedInAttendeeFillResult => ({
    accountKey,
    waiting,
    outcome,
    ...(detail ? { detail } : {}),
    ...(requestId ? { requestId } : {}),
  });
  if (!a || a.removedAt) return result("unavailable", "not a connected account");
  // Every decision reads the state under the lease: another process may have bought or failed a run.
  const review = getReplyReviewStore();
  const token = write ? review.claim(progressKey(accountKey), 120_000) : null;
  if (write && !token) return result("busy");
  try {
    return await step(a, store.progress<LinkedInAttendeeFill>(progressKey(accountKey)) ?? {});
  } finally {
    if (token) review.release(progressKey(accountKey), token);
  }

  function accountChanged() {
    const current = store.account(accountKey);
    return !current || current.removedAt || current.account.id !== a!.account.id;
  }

  function save(state: LinkedInAttendeeFill): boolean {
    // Hold the lease database's write lock until progress commits in the inbox database.
    return review.db
      .transaction(() => {
        if (
          !token ||
          !review.db
            .query("SELECT 1 FROM review_leases WHERE key=? AND token=?")
            .get(progressKey(accountKey), token)
        )
          return false;
        return store.db
          .transaction(() => {
            if (accountChanged()) return false;
            store.saveProgress(progressKey(accountKey), state);
            return true;
          })
          .immediate();
      })
      .immediate();
  }

  function interrupted() {
    return accountChanged()
      ? result("unavailable", "the account changed during the fill")
      : result("busy", "another fill superseded this operation");
  }

  async function step(
    a: LinkedInAccountRecord,
    state: LinkedInAttendeeFill,
  ): Promise<LinkedInAttendeeFillResult> {
    // Replaying a saved key must remain possible after its connection loses access.
    if (!state.pending) {
      if (a.account.status !== "connected") return result("unavailable", "not a connected account");
      if (!a.account.allowed_actions.includes("read"))
        return result("unavailable", "the account has no read access");
      if (!waiting) return result("none");
    }
    if (state.nextAttemptAt && Date.parse(state.nextAttemptAt) > now)
      return result("backoff", state.error ?? `next try ${state.nextAttemptAt}`);
    const lastRun = state.lastRunAt ? Date.parse(state.lastRunAt) : Number.NaN;
    if (!state.pending && now - lastRun < ATTENDEE_RUN_INTERVAL_MS)
      return result("waiting", `last run ${state.lastRunAt}`);
    state.noProgressChecked ??= state.error === "the last run filled no chat";
    // Every chat waiting at the last run still waits: wait a day, then try once more.
    if (
      !state.pending &&
      Array.isArray(state.waitingAtLastRun) &&
      state.waitingAtLastRun.every((id) => waitingIds.includes(id)) &&
      !state.noProgressChecked
    ) {
      if (
        write &&
        !save({
          ...state,
          noProgressChecked: true,
          error: "the last run filled no chat",
          nextAttemptAt: new Date(now + ATTENDEE_NO_PROGRESS_MS).toISOString(),
        })
      )
        return interrupted();
      return result("backoff", "the last run filled no chat");
    }
    if (isPlatformPaused(now)) return result("backoff", platformPauseReason(now) ?? "paused");
    // A run the backfill is buying fills stubs too.
    const backfill = store.progress<{ pending?: { kind?: string } }>(`backfill:${accountKey}`);
    if (backfill?.pending?.kind === "sync")
      return result("waiting", "the backfill is buying a run");
    try {
      if (!state.pending) {
        const status = await call<LinkedInSyncStatus>(a.workspace, {
          kind: "status",
          accountId: a.account.id,
        });
        if (accountChanged()) return result("unavailable", "the account changed during the fill");
        if (status.active_run || status.sync_state === "syncing")
          return result("waiting", "a sync run is in progress");
        if (status.sync_state === "reconnect_required")
          return result("unavailable", "the account needs reconnecting");
        if (!write) return result("would_request");
        state.pending = {
          idempotencyKey: randomUUID(),
          at: new Date(now).toISOString(),
          waiting: waitingIds,
        };
        delete state.error;
        if (!save(state)) return interrupted();
      } else if (!write) return result("would_request", "retrying the run already started");
      const accepted = await call<Record<string, unknown>>(a.workspace, {
        kind: "sync",
        accountId: a.account.id,
        idempotencyKey: state.pending.idempotencyKey,
      });
      const requestId = typeof accepted.request_id === "string" ? accepted.request_id : undefined;
      if (
        !save({
          lastRunAt: new Date(now).toISOString(),
          // The chats waiting when the run was bought, not when its answer came.
          waitingAtLastRun: state.pending.waiting ?? waitingIds,
          ...(requestId ? { lastRequestId: requestId } : {}),
        })
      )
        return interrupted();
      return result("requested", undefined, requestId);
    } catch (e) {
      if (accountChanged()) return result("unavailable", "the account changed during the fill");
      const error = e as Error & { code?: string };
      // A consumed key proves no run: the next try checks the account's runs, then picks a new key.
      if (state.pending && /idempotency-key was already used/i.test(error.message)) {
        if (
          !save({
            ...state,
            pending: undefined,
            error: error.message,
            nextAttemptAt: new Date(now + ATTENDEE_RETRY_MS).toISOString(),
          })
        )
          return interrupted();
        return result("backoff", error.message);
      }
      const retryAt =
        e instanceof PlatformUnavailableError && e.retryAt ? e.retryAt : now + ATTENDEE_RETRY_MS;
      // The pending key is kept: a run whose acceptance is unknown is retried under it.
      if (
        write &&
        !save({
          ...state,
          error: error.message,
          nextAttemptAt: new Date(Math.max(retryAt, now + 60_000)).toISOString(),
        })
      )
        return interrupted();
      return result("backoff", error.message);
    }
  }
}
