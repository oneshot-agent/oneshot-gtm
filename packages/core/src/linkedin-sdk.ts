import { assertSendClaim } from "./send-fence.ts";
import { getAgent, buildAuditOpts } from "./oneshot.ts";
import { demoMode } from "./demo.ts";
import { getLedger } from "./ledger.ts";
import { admitLinkedInDispatch } from "./ledger-linkedin-attempts.ts";
import { linkedInError, linkedInNotSubmitted } from "./linkedin-error.ts";
import { withLegacyLinkedInNames } from "./linkedin-fields.ts";
import type {
  LinkedInConversationsOptions,
  LinkedInInvitationsOptions,
  LinkedInMessagesOptions,
} from "@oneshot-agent/sdk";

/** A send's dispatch reservation, by ledger file: its submitter may run from another workspace's home. */
export type LinkedInSendReservation = { ledger: string; token: string };

export type LinkedInOperation =
  | { kind: "accounts" }
  | { kind: "revoke"; accountId: string }
  | { kind: "connect"; accountId?: string; upgrade?: boolean }
  | { kind: "profile"; accountId: string; identifier: string; idempotencyKey: string }
  | {
      /** A silent view that also returns the Experience list: person research's live read. */
      kind: "profile-read";
      accountId: string;
      identifier: string;
      idempotencyKey: string;
      /** The play the research ran for, for the receipt. */
      playName: string;
    }
  | { kind: "connection"; intentId: string }
  | { kind: "status"; accountId: string }
  | { kind: "conversations"; options: LinkedInConversationsOptions }
  | { kind: "messages"; options: LinkedInMessagesOptions }
  | { kind: "sync"; accountId: string; idempotencyKey?: string }
  | {
      kind: "reply";
      accountId: string;
      conversationId: string;
      text: string;
      idempotencyKey: string;
      reservation?: LinkedInSendReservation;
    }
  | {
      /** First message to a connection that has no conversation yet. */
      kind: "message";
      accountId: string;
      /** linkedin.com/in/<slug> URL, slug or provider id. */
      profile: string;
      text: string;
      idempotencyKey: string;
      /** The play the cadence belongs to, for the receipt. */
      playName: string;
      reservation?: LinkedInSendReservation;
    }
  | { kind: "invitation"; accountId: string; invitationId: string }
  | {
      kind: "invitations";
      accountId: string;
      status?: LinkedInInvitationsOptions["status"];
      /** ISO time: only invitations whose status changed after this. */
      changedSince?: string;
      limit?: number;
    }
  | { kind: "wait"; requestId: string }
  | {
      /**
       * What OneShot knows about a submission by its idempotency key: a free
       * read that never sends. Answers `{status: "unknown"}` for a key OneShot
       * has no submission for.
       */
      kind: "recover";
      endpoint: "linkedin/message" | "linkedin/reply" | "linkedin/invite";
      idempotencyKey: string;
    }
  | { kind: "account"; accountId: string }
  | {
      kind: "invite";
      accountId: string;
      /** linkedin.com/in/<slug> URL or provider id. */
      profile: string;
      note?: string;
      idempotencyKey: string;
      /** The play the invite belongs to, for the receipt. */
      playName: string;
    }
  | {
      kind: "withdraw";
      accountId: string;
      /** OneShot's stable invitation id returned by the invite. */
      invitationId: string;
      idempotencyKey: string;
      playName: string;
    };

/**
 * Whether a withdraw result means our invite is no longer outstanding
 * because of us: withdrawn now, cancelled before it went out, or already
 * withdrawn. `not_pending` (accepted, or gone for another reason) is not.
 */
export function isWithdrawnStatus(status: string | null | undefined): boolean {
  return (
    status === "withdrawn" || status === "cancelled_before_send" || status === "already_withdrawn"
  );
}

/** All messaging calls go through the SDK. Read operations never trigger a paid history sync. */
/** Every action GTM uses on a LinkedIn account: what a connection, or a widened one, is asked for. */
const LINKEDIN_GRANT = ["read", "reply", "view_profile", "invite"] as const;

export async function linkedInSdk(operation: LinkedInOperation): Promise<unknown> {
  return withLegacyLinkedInNames(await runLinkedInSdk(operation));
}

async function runLinkedInSdk(operation: LinkedInOperation): Promise<unknown> {
  if (demoMode()) throw new Error("LinkedIn is unavailable in demo mode");
  const agent = await getAgent();
  const audit = buildAuditOpts(
    { playName: "inbox-reply", memo: `LinkedIn ${operation.kind} from Replies` },
    `linkedin.${operation.kind}`,
  );
  switch (operation.kind) {
    case "accounts":
      return {
        wallet: agent.address.toLowerCase(),
        ...(await agent.listLinkedInAccounts({ includeRevoked: true })),
      };
    case "connect":
      // A new connection asks for every action. An existing account is
      // reconnected, which keeps the account, its conversations and its sync
      // progress. With `upgrade` the reconnect asks for the full grant: that
      // is how OneShot adds an action to a connected account (a second connect
      // for the same member is refused as `duplicate_member`).
      if (!operation.accountId) {
        return agent.linkedinConnect({ requestedActions: [...LINKEDIN_GRANT] });
      }
      return agent.reconnectLinkedInAccount(
        operation.accountId,
        operation.upgrade ? { requestedActions: [...LINKEDIN_GRANT] } : {},
      );
    case "revoke":
      return agent.revokeLinkedInAccount(operation.accountId);
    case "connection":
      return agent.getLinkedInConnection(operation.intentId);
    case "status":
      return agent.getLinkedInSync(operation.accountId);
    case "conversations":
      return agent.linkedinConversations(operation.options);
    case "messages":
      return agent.linkedinMessages(operation.options);
    case "profile": {
      const result = await agent.tool("linkedin/profile-view", {
        account_id: operation.accountId,
        identifier: operation.identifier,
        notify: false,
        wait: false,
        idempotencyKey: operation.idempotencyKey,
        ...audit,
      });
      record(result, "linkedin.profile");
      return result;
    }
    case "profile-read": {
      // The SDK's linkedinViewProfile puts its polling `timeout` in the body,
      // which this route's strict schema rejects (an upstream SDK issue); the
      // transport without it works. wait:false returns the job at once and the
      // caller polls it with "wait", so no call outlives the worker's limit.
      const result = await agent.tool("linkedin/profile-view", {
        account_id: operation.accountId,
        identifier: operation.identifier,
        notify: false,
        sections: ["experience"],
        wait: false,
        idempotencyKey: operation.idempotencyKey,
        ...buildAuditOpts({ playName: operation.playName }, "linkedin.profile_read"),
      });
      record(
        result,
        "linkedin.profile_read",
        operation.playName,
        "person research: live LinkedIn profile read",
      );
      return result;
    }
    case "sync": {
      // SDK 0.35.0's linkedinSync injects timeout into the request body,
      // which this endpoint rejects. Use the SDK transport without that field;
      // wait:false returns the job immediately, so no polling timeout is needed.
      const result = await agent.tool("linkedin/sync", {
        account_id: operation.accountId,
        mode: "continue",
        ...(operation.idempotencyKey ? { idempotencyKey: operation.idempotencyKey } : {}),
        max_pages: 10,
        wait: false,
        ...audit,
      });
      record(result, "linkedin.sync");
      return result;
    }
    case "reply": {
      const account = await accountBeforeSend(agent, operation.accountId);
      if (account.status !== "connected" || !account.allowed_actions.includes("reply"))
        throw linkedInNotSubmitted("Reconnect this LinkedIn account with permission to reply");
      if (!operation.text.trim() || operation.text.length > 4000)
        throw linkedInNotSubmitted("LinkedIn replies must contain 1–4000 characters");
      admitReserved(operation);
      // The SDK convenience method adds a timeout field rejected by the API.
      const result = await agent.tool("linkedin/reply", {
        account_id: operation.accountId,
        conversation_id: operation.conversationId,
        text: operation.text,
        idempotencyKey: operation.idempotencyKey,
        wait: false,
        ...audit,
      });
      record(result, "linkedin.reply");
      return result;
    }
    case "message": {
      const account = await accountBeforeSend(agent, operation.accountId);
      if (account.status !== "connected" || !account.allowed_actions.includes("reply"))
        throw linkedInNotSubmitted("Reconnect this LinkedIn account with permission to reply");
      if (!operation.text.trim() || operation.text.length > 4000)
        throw linkedInNotSubmitted("LinkedIn messages must contain 1–4000 characters");
      // The SDK's linkedinMessage, linkedinInvite and linkedinWithdrawInvitation
      // put their polling `timeout` in the body, which these routes' strict
      // schemas reject (an upstream SDK issue). wait:false returns the job at
      // once: OneShot paces sends per account, so a job can outlive the
      // worker's limit, and the caller polls it with "wait" (awaitLinkedInJob).
      assertSendClaim("LinkedIn message");
      admitReserved(operation);
      const result = await agent.tool("linkedin/message", {
        account_id: operation.accountId,
        profile: operation.profile,
        text: operation.text,
        idempotencyKey: operation.idempotencyKey,
        wait: false,
        ...buildAuditOpts({ playName: operation.playName }, "linkedin.message"),
      });
      record(
        result,
        "linkedin.message",
        operation.playName,
        `${operation.playName} LinkedIn first message`,
      );
      return result;
    }
    case "invitation":
      return agent.linkedinInvitation({
        accountId: operation.accountId,
        invitationId: operation.invitationId,
      });
    case "invitations":
      return agent.linkedinInvitations({
        accountId: operation.accountId,
        ...(operation.status ? { status: operation.status } : {}),
        ...(operation.changedSince ? { changedSince: operation.changedSince } : {}),
        ...(operation.limit ? { limit: operation.limit } : {}),
      });
    case "wait":
      return agent.waitForResult(operation.requestId, { timeout: 2 });
    case "recover":
      try {
        return await agent.route("GET", "/v1/submissions/recover", {
          query: { endpoint: operation.endpoint, key: operation.idempotencyKey },
        });
      } catch (err) {
        // `submission_not_found`: OneShot has no submission under this key.
        // Unknown, never "failed" or "not sent".
        if ((err as { statusCode?: unknown }).statusCode === 404)
          return { status: "unknown", acceptance: "unknown" };
        throw err;
      }
    case "account":
      return agent.getLinkedInAccount(operation.accountId);
    case "invite": {
      const account = await accountBeforeSend(agent, operation.accountId);
      if (account.status !== "connected" || !account.allowed_actions.includes("invite"))
        throw linkedInNotSubmitted(
          "Reconnect this LinkedIn account with permission to send invitations",
        );
      // Without the SDK's `timeout`, and not waited on, as for "message".
      assertSendClaim("LinkedIn invite");
      const result = await agent.tool("linkedin/invite", {
        account_id: operation.accountId,
        profile: operation.profile,
        ...(operation.note ? { note: operation.note } : {}),
        idempotencyKey: operation.idempotencyKey,
        wait: false,
        ...buildAuditOpts({ playName: operation.playName }, "linkedin.invite"),
      });
      record(
        result,
        "linkedin.invite",
        operation.playName,
        `${operation.playName} LinkedIn invite`,
      );
      return result;
    }
    case "withdraw": {
      // Without the SDK's `timeout`, and not waited on, as for "message".
      const result = await agent.tool("linkedin/invite/withdraw", {
        account_id: operation.accountId,
        invitation_id: operation.invitationId,
        idempotencyKey: operation.idempotencyKey,
        wait: false,
        ...buildAuditOpts({ playName: operation.playName }, "linkedin.withdraw"),
      });
      record(
        result,
        "linkedin.withdraw",
        operation.playName,
        `${operation.playName} LinkedIn invite withdrawal`,
      );
      return result;
    }
  }
}
/** The last step before a reserved send's request: nothing that can still refuse the send may follow. */
function admitReserved(operation: {
  idempotencyKey: string;
  reservation?: LinkedInSendReservation;
}): void {
  const { reservation, idempotencyKey } = operation;
  if (reservation && !admitLinkedInDispatch({ ...reservation, key: idempotencyKey }))
    throw linkedInNotSubmitted(
      "Another try took this LinkedIn send over; nothing was sent from here",
    );
}

// This read precedes submission, so a failed answer cannot hide a sent invitation or message.
async function accountBeforeSend(agent: Awaited<ReturnType<typeof getAgent>>, accountId: string) {
  try {
    return await agent.getLinkedInAccount(accountId);
  } catch (err) {
    throw linkedInNotSubmitted(
      `LinkedIn account check failed, nothing was sent: ${linkedInError(err).message}`,
    );
  }
}

function record(
  result: unknown,
  callType: string,
  playName = "inbox-reply",
  memo = `LinkedIn ${callType} from Replies`,
) {
  const r = result as Record<string, unknown>;
  getLedger().recordReceipt({
    playName,
    callType,
    signedReceipt: result,
    costUsd: typeof r.cost === "number" ? r.cost : undefined,
    oneshotRequestId:
      typeof r.request_id === "string"
        ? r.request_id
        : typeof r.action_request_id === "string"
          ? r.action_request_id
          : undefined,
    memo,
  });
}
