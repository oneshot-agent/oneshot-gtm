/** The live OneShot bridge owns both phone legs, media and transcription. */
import type { BridgeCallResult, OneShot } from "@oneshot-agent/sdk";
import type { CallRecordMode, CallRecordView } from "@oneshot-gtm/shared-types";
import { oneshotEnvReady } from "./config.ts";
import type { BridgeCallStatus } from "./ledger-calls.ts";
import { getAgent } from "./oneshot.ts";
import {
  accountBridgeCharge,
  isBridgeStartUncertain,
  startPaidBridge,
} from "./oneshot-bridge-payment.ts";

export type CallBridgeErrorCode = "gone" | "provider_error";

export class CallBridgeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: CallBridgeErrorCode = "provider_error",
    /** The server may have applied the write even though we lost the answer. */
    readonly uncertain = false,
  ) {
    super(message);
    this.name = "CallBridgeError";
  }
}

export interface BridgeCallState {
  status: BridgeCallStatus;
  durationSec: number | null;
  prospectAnswered: boolean;
  answered: "human" | "machine" | "unknown";
  answerPending: boolean;
  record: CallRecordMode;
  reason?: string;
}

export type TranscriptLine = NonNullable<CallRecordView["transcript"]>[number];

export interface BridgeTranscript {
  status: "pending" | "none" | "ready" | "failed" | "deleting" | "deleted";
  lines?: TranscriptLine[];
}

interface StartInput {
  memberPhone: string;
  prospectPhone: string;
  record: CallRecordMode;
  maxMinutes: number;
  idempotencyKey: string;
  recipientTimezone?: string;
}

export interface CallBridge {
  wallet(): Promise<string>;
  verifyCallerId(phone: string): Promise<{ validationCode: string; callerId: string }>;
  isVerified(phone: string, callerId?: string): Promise<boolean>;
  removeCallerId(phone: string, callerId: string): Promise<void>;
  start(input: StartInput): Promise<{ callId: string }>;
  connect(callId: string): Promise<void>;
  setRecordingPaused(callId: string, paused: boolean): Promise<void>;
  status(callId: string): Promise<BridgeCallState>;
  hangUp(callId: string): Promise<void>;
  transcript(callId: string): Promise<BridgeTranscript>;
  /** A successful request may only have queued erasure. */
  deleteRecording(callId: string): Promise<boolean>;
}

type BridgeClient = Pick<
  OneShot,
  | "address"
  | "addCallerId"
  | "callerIds"
  | "deleteCallerId"
  | "connectBridgeCall"
  | "hangupBridgeCall"
  | "getBridgeCall"
  | "recordBridgeCall"
  | "deleteBridgeRecordings"
>;

const refusals: Record<string, string> = {
  person_number_not_verified: "Verify your phone in Setup → Calls first.",
  caller_id_not_verified: "Verify your caller ID in Setup → Calls first.",
  caller_id_unavailable: "This number belongs to another account or verification is in progress.",
  caller_id_refused: "The phone network could not verify this number.",
  carrier_rate_limited: "The phone network is busy. Try verification again later.",
  quiet_hours: "The recipient is outside calling hours.",
  daily_cap_reached: "The daily calling limit was reached.",
  recipient_suppressed: "The recipient opted out of calls.",
  destination_not_supported: "OneShot cannot call this destination.",
  compliance_regime_refused: "Your account policy does not allow this call.",
  hangup_pending: "OneShot is still ending the call.",
  bridge_ended: "The call has ended.",
  recording_off: "Recording was disabled for this call.",
  request_not_started: "OneShot could not start the call. Nobody was dialed.",
  outbound_guard_unavailable: "OneShot could not check calling permissions. Try again later.",
  caller_ids_unsupported: "Phone verification is unavailable on this OneShot account.",
};

function failure(error: unknown, operation: "read" | "write" | "start"): CallBridgeError {
  if (error instanceof CallBridgeError) return error;
  const e = error as { statusCode?: number; code?: string };
  const status = e?.statusCode ?? 0;
  const uncertain =
    operation === "start"
      ? isBridgeStartUncertain(error)
      : operation === "write" && (status === 0 || status === 408 || status >= 500);
  const reason = e?.code && Object.hasOwn(refusals, e.code) ? refusals[e.code] : undefined;
  return new CallBridgeError(
    reason || (error instanceof Error ? error.message : "OneShot calling failed"),
    status,
    status === 404 ? "gone" : "provider_error",
    uncertain,
  );
}

function duration(result: BridgeCallResult): number | null {
  const started = result.target?.joined_at;
  if (!started) return null;
  const startsAt = Date.parse(started);
  const ends = [result.person?.ended_at, result.target?.ended_at, result.ended_at]
    .flatMap((t) => (t ? [Date.parse(t)] : []))
    .filter(Number.isFinite);
  const endsAt = ends.length ? Math.min(...ends) : Date.now();
  return Number.isFinite(startsAt) ? Math.max(0, Math.round((endsAt - startsAt) / 1000)) : null;
}

/**
 * TODO(oneshot-bridge): Temporary workaround while OneShot's `bridgeCall`
 * (`connect: "on_confirm"`) leaves `person.answered_by` and `person.answered_at`
 * null during `status: "holding"` (setting only `person.joined_at`), causing
 * 40s `person_unconfirmed` timeouts. Remove `UNCLASSIFIED_HOLD_GRACE_MS` and
 * `unclassifiedHoldReady` once OneShot populates `person.answered_by` on the
 * person leg; keep the `person_unconfirmed` reason mapping.
 */
const UNCLASSIFIED_HOLD_GRACE_MS = 3_000;

function mapStatus(result: BridgeCallResult, nowMs: number = Date.now()): BridgeCallState {
  const machine = result.person?.answered_by === "machine" || result.person?.answered_by === "fax";
  const human = result.person?.answered_by === "human";
  const personJoinedAt = result.person?.joined_at
    ? Date.parse(result.person.joined_at)
    : Number.NaN;
  const personJoined = Number.isFinite(personJoinedAt);
  const personAnswered = !!(result.person?.answered_at || personJoined);
  // TODO(oneshot-bridge): Remove fallback once OneShot populates `person.answered_by`.
  const unclassifiedHoldReady =
    result.status === "holding" &&
    !human &&
    !machine &&
    personJoined &&
    nowMs - personJoinedAt >= UNCLASSIFIED_HOLD_GRACE_MS;
  const prospectAnswered = !!(result.target?.joined_at || result.target?.answered_at);
  const ended = result.status === "ended";
  const refused = result.ended_reason === "target_refused";
  const unconfirmed = result.ended_reason === "person_unconfirmed";
  const status = ended
    ? refused || unconfirmed || (!prospectAnswered && !personAnswered)
      ? "failed"
      : "ended"
    : result.status === "connected"
      ? "connected"
      : result.status === "connecting" || result.connect_requested_at
        ? "ringing_prospect"
        : "ringing_founder";
  return {
    status,
    prospectAnswered,
    durationSec: duration(result),
    answered: machine ? "machine" : human || unclassifiedHoldReady ? "human" : "unknown",
    // Prefer confirmed AMD; fall back after the brief grace window if the provider
    // leaves `person.answered_by` unset while the caller is joined on hold.
    answerPending: result.status !== "holding" || (!human && !machine && !unclassifiedHoldReady),
    record: result.recording.mode === "off" ? false : result.recording.mode,
    ...(refused
      ? { reason: "OneShot refused the call before dialling the recipient." }
      : unconfirmed
        ? {
            reason:
              "Your phone answered, but the call was not confirmed before the hold timed out.",
          }
        : {}),
  };
}

function mapTranscript(result: BridgeCallResult): BridgeTranscript {
  const { status } = result.recording;
  if (status === "deleting" || status === "deleted" || status === "failed") return { status };
  if (status === "off") return { status: "none" };
  if (status !== "ready") return { status: "pending" };
  const lines: TranscriptLine[] = [];
  // OneShot can return timed words. Keep the first word's original offset
  // as the evidence anchor, breaking at sentences, pauses and speaker changes.
  let previous: NonNullable<BridgeCallResult["transcript"]>[number] | undefined;
  for (const part of result.transcript ?? []) {
    const text = part.text.trim();
    if (
      (part.speaker !== "person" && part.speaker !== "target") ||
      !text ||
      !Number.isFinite(part.start) ||
      part.start < 0
    ) {
      previous = undefined;
      continue;
    }
    const last = lines.at(-1);
    if (
      last &&
      previous &&
      previous.speaker === part.speaker &&
      previous.recordingRef === part.recordingRef &&
      part.start >= previous.start &&
      part.start - previous.end < 1 &&
      last.text.length + text.length < 320 &&
      !/[.!?。！？]["'”’)]*$/u.test(last.text)
    ) {
      last.text += " " + text;
    } else {
      lines.push({
        speaker: part.speaker === "person" ? "founder" : "prospect",
        text,
        startSec: part.start,
      });
    }
    previous = part;
  }
  if (!lines.length && !result.recording.files.length) return { status: "none" };
  // Keep the platform's line order and common time origin for the evidence links.
  return { status: "ready", lines };
}

export class OneShotBridge implements CallBridge {
  constructor(
    private readonly client: () => Promise<BridgeClient> = getAgent,
    private readonly startPaid = startPaidBridge,
    private readonly account = accountBridgeCharge,
  ) {}

  async wallet(): Promise<string> {
    const address = (await this.client()).address;
    if (!address) throw new CallBridgeError("Missing OneShot wallet address", 409);
    return address.toLowerCase();
  }

  private async request<T>(
    operation: "read" | "write",
    run: (client: BridgeClient) => Promise<T>,
  ): Promise<T> {
    try {
      return await run(await this.client());
    } catch (error) {
      throw failure(error, operation);
    }
  }

  async verifyCallerId(phone: string): Promise<{ validationCode: string; callerId: string }> {
    const id = await this.request("write", (client) => client.addCallerId(phone));
    if (!id.id || id.phone_number !== phone || id.status !== "pending" || !id.code)
      throw new CallBridgeError("OneShot did not return a fresh verification code.", 409);
    return { validationCode: id.code, callerId: id.id };
  }

  private async callerIds(phone: string) {
    const { caller_ids } = await this.request("read", (client) => client.callerIds());
    return caller_ids.filter((id) => id.phone_number === phone);
  }

  async isVerified(phone: string, callerId?: string): Promise<boolean> {
    return (await this.callerIds(phone)).some(
      (id) => id.status === "verified" && (!callerId || callerId === id.id),
    );
  }

  async removeCallerId(phone: string, callerId: string): Promise<void> {
    if ((await this.callerIds(phone)).some((id) => id.id === callerId)) {
      await this.request("write", (client) => client.deleteCallerId(callerId));
    }
  }

  async start(input: StartInput): Promise<{ callId: string }> {
    try {
      const result = await this.startPaid({
        person_number: input.memberPhone,
        target_number: input.prospectPhone,
        connect: "on_confirm",
        record: input.record || "off",
        max_minutes: input.maxMinutes,
        idempotencyKey: input.idempotencyKey,
        ...(input.recipientTimezone ? { recipient_timezone: input.recipientTimezone } : {}),
      });
      if (!result.id)
        throw new CallBridgeError("Missing OneShot call ID", 502, "provider_error", true);
      return { callId: result.id };
    } catch (error) {
      throw failure(error, "start");
    }
  }

  async connect(callId: string): Promise<void> {
    await this.request("write", (client) => client.connectBridgeCall(callId));
  }

  async hangUp(callId: string): Promise<void> {
    await this.request("write", (client) => client.hangupBridgeCall(callId));
  }

  async setRecordingPaused(callId: string, paused: boolean): Promise<void> {
    // GET shows the requested state even after a failed carrier update.
    // Only a successful control response confirms that the change took effect.
    const result = await this.request("write", (client) => client.recordBridgeCall(callId, paused));
    if (result.recording.paused !== paused)
      throw new CallBridgeError("Recording change unconfirmed", 502, "provider_error", true);
  }

  private async read(callId: string) {
    const result = await this.request("read", (client) => client.getBridgeCall(callId));
    if (result.id !== callId) throw new CallBridgeError("OneShot returned a different call", 502);
    this.account(result);
    return result;
  }

  async status(callId: string): Promise<BridgeCallState> {
    return mapStatus(await this.read(callId));
  }

  async transcript(callId: string): Promise<BridgeTranscript> {
    return mapTranscript(await this.read(callId));
  }

  async deleteRecording(callId: string): Promise<boolean> {
    const result = await this.request("write", (client) => client.deleteBridgeRecordings(callId));
    return result.id === callId && result.recording.status === "deleted";
  }
}

/** Manual tel: remains available without a OneShot wallet. */
export function callBridgeFromEnv(): CallBridge | null {
  return oneshotEnvReady() ? new OneShotBridge() : null;
}
