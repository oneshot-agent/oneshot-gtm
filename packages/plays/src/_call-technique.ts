import { callsOf } from "@oneshot-gtm/core";
import {
  DEFAULT_SPLIT_CALL_TECHNIQUES,
  callTechniqueLabel,
  type CallTechnique,
} from "@oneshot-gtm/shared-types";
import { hash32, mix32 } from "./_angles.ts";

/** Salt so the call technique arm is independent of every other per-prospect hash. */
const CALL_TECHNIQUE_SALT = "call-technique:";

/**
 * Deterministic call script technique for one prospect.
 * - Fixed style (`dos`, `pbo`, `context`, `value`, `question`, `callout`): returns that style.
 * - `"split"` (default): hashes `prospectKey` evenly across `calls.scriptArms`
 *   so regenerating or reopening a brief never cherry-picks a different arm.
 */
export function callTechniqueFor(cfg: { calls?: unknown }, prospectKey: string): CallTechnique {
  const { scriptStyle, scriptArms } = callsOf(cfg);
  if (scriptStyle !== "split") return scriptStyle;
  const arms = scriptArms.length > 0 ? scriptArms : DEFAULT_SPLIT_CALL_TECHNIQUES;
  const bucket = mix32(hash32(CALL_TECHNIQUE_SALT + prospectKey.trim().toLowerCase())) / 2 ** 32;
  return arms[Math.min(arms.length - 1, Math.floor(bucket * arms.length))]!;
}

/** The runtime directive line injected into `call-brief`'s user prompt. */
export function callTechniqueBlock(technique: CallTechnique, hasWarmThread: boolean): string {
  const label = callTechniqueLabel(technique);
  const note = hasWarmThread
    ? "A human reply or prior conversation exists: pick up that thread first rather than pretending it is a cold call."
    : "Use this technique for the opening and main flow.";
  return `TECHNIQUE: ${technique} (${label}) — ${note}`;
}
