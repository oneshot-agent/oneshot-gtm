import {
  CALL_TECHNIQUES,
  DEFAULT_SPLIT_CALL_TECHNIQUES,
  isCallScriptStyle,
  isCallTechnique,
  type CallScriptStyle,
  type CallTechnique,
  type SetupRequest,
} from "@oneshot-gtm/shared-types";
import type { CallsSettingsView } from "../api/client.ts";
import type { SetupStatus } from "../components/setup/types.ts";

/** The Calls section's draft, flattened to primitives (numbers and arm list as text). */
export type CallSectionValues = {
  enabled: boolean;
  /** `calls.firstTouch` is `call`: a row with a phone starts as a first call. */
  firstTouchCall: boolean;
  /** The call step in new email cadences: off, or at a position. */
  stepOn: boolean;
  position: string;
  delayDays: string;
  holdDays: string;
  start: string;
  end: string;
  weekdays: boolean;
  /** Top-level `phoneOnApprove`, shown here because numbers are for calling. */
  phoneOnApprove: boolean;
  record: "ask" | "always" | "off";
  maxMinutes: string;
  scriptStyle: CallScriptStyle;
  /** Canonical comma-separated techniques randomized in `split` mode. */
  scriptArms: string;
};

/** What `POST /api/setup` merges under `calls`. Only edited bridge preferences are sent. */
export interface CallsSettingsPatch {
  enabled: boolean;
  firstTouch?: "email" | "call";
  cadenceStep: { position: number; delayDays: number; holdDays: number } | null;
  window: { start: string; end: string; weekdays: boolean };
  record?: "ask" | "always" | false;
  maxMinutes?: number;
  scriptStyle?: CallScriptStyle;
  scriptArms?: CallTechnique[];
}

export function normalizeScriptArms(arms: readonly CallTechnique[] | undefined): CallTechnique[] {
  const set = new Set((arms ?? []).filter((a): a is CallTechnique => isCallTechnique(a)));
  const ordered = CALL_TECHNIQUES.map((t) => t.id).filter((id) => set.has(id));
  return ordered.length > 0 ? ordered : [...DEFAULT_SPLIT_CALL_TECHNIQUES];
}

export function parseScriptArms(csv: string): CallTechnique[] {
  const set = new Set(
    csv
      .split(",")
      .map((s) => s.trim())
      .filter((s): s is CallTechnique => isCallTechnique(s)),
  );
  return CALL_TECHNIQUES.map((t) => t.id).filter((id) => set.has(id));
}

export const DEFAULT_CALL_WINDOW = { start: "09:00", end: "17:00", weekdays: true };
export const DEFAULT_CALL_STEP = { position: 3, delayDays: 5, holdDays: 3 };

/**
 * The settings with defaults filled in: the server's resolved `calls` when it
 * reports one, else the raw config (older servers), else everything off.
 */
export function callsSettings(status: Pick<SetupStatus, "calls" | "cfg">): CallsSettingsView {
  const raw = status.calls ?? status.cfg.calls ?? {};
  return {
    enabled: raw.enabled ?? false,
    cadenceStep: raw.cadenceStep ?? null,
    window: { ...DEFAULT_CALL_WINDOW, ...raw.window },
    bridge: raw.bridge ?? null,
    scriptStyle: isCallScriptStyle(raw.scriptStyle) ? raw.scriptStyle : "split",
    scriptArms: normalizeScriptArms(raw.scriptArms),
    ...(raw.firstTouch === "call" ? { firstTouch: "call" as const } : {}),
  };
}

export function callSectionValues(
  calls: CallsSettingsView,
  phoneOnApprove = false,
): CallSectionValues {
  const step = calls.cadenceStep;
  return {
    enabled: calls.enabled,
    firstTouchCall: calls.firstTouch === "call",
    stepOn: step != null,
    position: String(step?.position ?? DEFAULT_CALL_STEP.position),
    delayDays: String(step?.delayDays ?? DEFAULT_CALL_STEP.delayDays),
    holdDays: String(step?.holdDays ?? DEFAULT_CALL_STEP.holdDays),
    start: calls.window.start,
    end: calls.window.end,
    weekdays: calls.window.weekdays ?? DEFAULT_CALL_WINDOW.weekdays,
    phoneOnApprove,
    record:
      calls.bridge?.record === false ? "off" : calls.bridge?.record === "always" ? "always" : "ask",
    maxMinutes: String(calls.bridge?.maxMinutes ?? 10),
    scriptStyle: isCallScriptStyle(calls.scriptStyle) ? calls.scriptStyle : "split",
    scriptArms: normalizeScriptArms(calls.scriptArms).join(","),
  };
}

/** `calls` goes out whole whenever any of its fields changed, read from the latest values. */
export function callSectionRequest(
  values: CallSectionValues,
  sent: Partial<CallSectionValues>,
): SetupRequest & { calls?: CallsSettingsPatch } {
  const { phoneOnApprove, ...callKeys } = sent;
  const lookup = phoneOnApprove === undefined ? {} : { phoneOnApprove };
  if (Object.keys(callKeys).length === 0) return lookup;
  const parsedArms = sent.scriptArms !== undefined ? parseScriptArms(values.scriptArms) : [];
  return {
    ...lookup,
    calls: {
      enabled: values.enabled,
      ...(sent.firstTouchCall !== undefined
        ? { firstTouch: values.firstTouchCall ? ("call" as const) : ("email" as const) }
        : {}),
      ...(sent.record !== undefined ? { record: sent.record === "off" ? false : sent.record } : {}),
      ...(sent.maxMinutes !== undefined ? { maxMinutes: Number(sent.maxMinutes) } : {}),
      ...(sent.scriptStyle !== undefined ? { scriptStyle: values.scriptStyle } : {}),
      ...(sent.scriptArms !== undefined && (values.scriptStyle === "split" || parsedArms.length > 0)
        ? { scriptArms: parsedArms }
        : {}),
      cadenceStep: values.stepOn
        ? {
            position: Number(values.position),
            delayDays: Number(values.delayDays),
            holdDays: Number(values.holdDays),
          }
        : null,
      window: { start: values.start, end: values.end, weekdays: values.weekdays },
    },
  };
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function whole(v: string, min: number): string | null {
  return /^\d+$/.test(v.trim()) && Number(v) >= min ? null : `A whole number, ${min} or more.`;
}

export function callSectionErrors(
  values: CallSectionValues,
): Partial<Record<keyof CallSectionValues, string | null>> {
  const step = values.stepOn;
  const misordered = TIME.test(values.start) && TIME.test(values.end) && values.end <= values.start;
  return {
    maxMinutes:
      whole(values.maxMinutes, 1) || Number(values.maxMinutes) > 60
        ? "Use a whole number from 1 to 60."
        : null,
    position: step ? whole(values.position, 2) : null,
    delayDays: step ? whole(values.delayDays, 0) : null,
    holdDays: step ? whole(values.holdDays, 1) : null,
    // The window's order is checked on both ends: errors show only on edited
    // fields, and moving just one end past the other must still block Save.
    start: !TIME.test(values.start) ? "A time like 09:00." : misordered ? "Before the end." : null,
    end: !TIME.test(values.end) ? "A time like 17:00." : misordered ? "After the start." : null,
    scriptArms:
      values.scriptStyle === "split" && parseScriptArms(values.scriptArms).length < 2
        ? "Pick at least two techniques to compare."
        : null,
  };
}
