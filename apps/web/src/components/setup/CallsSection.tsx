import { useLayoutEffect, useMemo, useRef } from "react";
import {
  CALL_TECHNIQUES,
  estimateBridgeCost,
  type CallScriptStyle,
  type CallTechnique,
} from "@oneshot-gtm/shared-types";
import type { CallsSettingsView } from "../../api/client.ts";
import { Checkbox, Field, Input, Select } from "../primitives/Field.tsx";
import { YourPhone } from "./YourPhone.tsx";
import {
  callSectionErrors,
  callSectionRequest,
  callSectionValues,
  parseScriptArms,
} from "../../lib/callSettings.ts";
import { SectionShell } from "./SectionShell.tsx";
import { useConfigSection } from "./useConfigSection.ts";
import type { SectionProps } from "./types.ts";

/**
 * The dialler: the Calls page, a call step in new email cadences, the
 * hours to call in, and the signed-in member's own phone, which Call rings
 * first once it is verified.
 */
export function CallsSection({
  calls,
  phoneOnApprove = false,
  onDirtyChange,
}: Pick<SectionProps, "onDirtyChange"> & { calls: CallsSettingsView; phoneOnApprove?: boolean }) {
  const server = useMemo(() => callSectionValues(calls, phoneOnApprove), [calls, phoneOnApprove]);
  // `calls` is one object on the server: build it from the latest values
  // (the hook hands toRequest only the dirty keys).
  const latest = useRef(server);
  const s = useConfigSection({
    id: "calls",
    server,
    toRequest: (sent) => callSectionRequest(latest.current, sent),
    validate: callSectionErrors,
    onDirtyChange,
  });
  useLayoutEffect(() => {
    latest.current = s.values;
  }, [s.values]);
  const v = s.values;

  return (
    <SectionShell
      {...s.shell}
      lede="You call prospects from the dashboard. Off by default; nothing calls on its own."
    >
      <Checkbox
        label="Turn calls on"
        checked={v.enabled}
        onChange={(e) => s.set("enabled", e.target.checked)}
      />
      <Checkbox
        label="Add a call step to new email cadences"
        checked={v.stepOn}
        disabled={!v.enabled}
        onChange={(e) => s.set("stepOn", e.target.checked)}
      />
      {v.stepOn && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Field
            label="Step position"
            error={s.errors.position}
            hint="Which touch the call is: 2 = right after the first email."
          >
            <Input
              value={v.position}
              onChange={(e) => s.set("position", e.target.value)}
              inputMode="numeric"
            />
          </Field>
          <Field label="Days after the intro" error={s.errors.delayDays}>
            <Input
              value={v.delayDays}
              onChange={(e) => s.set("delayDays", e.target.value)}
              inputMode="numeric"
            />
          </Field>
          <Field
            label="Hold days"
            error={s.errors.holdDays}
            hint="An unlogged call is skipped after this, and the emails carry on."
          >
            <Input
              value={v.holdDays}
              onChange={(e) => s.set("holdDays", e.target.value)}
              inputMode="numeric"
            />
          </Field>
        </div>
      )}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <Field label="Call from" error={s.errors.start} hint="Their local time.">
          <Input type="time" value={v.start} onChange={(e) => s.set("start", e.target.value)} />
        </Field>
        <Field label="Call until" error={s.errors.end}>
          <Input type="time" value={v.end} onChange={(e) => s.set("end", e.target.value)} />
        </Field>
      </div>
      <Checkbox
        label="Weekdays only"
        checked={v.weekdays}
        onChange={(e) => s.set("weekdays", e.target.checked)}
      />
      <div className="space-y-2">
        <Field
          label="Call script style"
          hint={
            v.scriptStyle === "split"
              ? "Assigns a stable technique per prospect so Measure can compare conversion rates and talk time."
              : "Uses this opener and flow on every cold call brief."
          }
        >
          <Select
            value={v.scriptStyle}
            onChange={(e) => s.set("scriptStyle", e.target.value as CallScriptStyle)}
          >
            <option value="split">Randomized (measure techniques)</option>
            {CALL_TECHNIQUES.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </Select>
        </Field>
        {v.scriptStyle === "split" && (
          <Field label="Techniques in split" error={s.errors.scriptArms}>
            <div className="flex flex-wrap gap-x-4 gap-y-2 pt-1">
              {CALL_TECHNIQUES.map((t) => {
                const active = parseScriptArms(v.scriptArms);
                const checked = active.includes(t.id);
                const toggle = (on: boolean) => {
                  const next: CallTechnique[] = on
                    ? CALL_TECHNIQUES.map((c) => c.id).filter(
                        (id) => id === t.id || active.includes(id),
                      )
                    : active.filter((id) => id !== t.id);
                  s.set("scriptArms", next.join(","));
                };
                return (
                  <Checkbox
                    key={t.id}
                    label={t.label}
                    checked={checked}
                    onChange={(e) => toggle(e.target.checked)}
                  />
                );
              })}
            </div>
          </Field>
        )}
      </div>
      <div>
        <Checkbox
          label="Start with a call when a row has a phone number"
          checked={v.firstTouchCall}
          disabled={!v.enabled}
          onChange={(e) => s.set("firstTouchCall", e.target.checked)}
        />
        <p className="m-0 mt-1 text-[12px] leading-5 text-ink-muted">
          The approved row waits on the Calls page for its first call instead of sending the intro
          email. If nobody answers, the row comes back to the queue for the intro email.
        </p>
      </div>
      <div>
        <Checkbox
          checked={v.phoneOnApprove}
          onChange={(e) => s.set("phoneOnApprove", e.target.checked)}
          label="Look up a phone number for each row I approve"
        />
        <p className="m-0 mt-1 text-[12px] leading-5 text-ink-muted">
          Each lookup is a paid call (see{" "}
          <a
            href="https://docs.oneshotagent.com/pricing"
            target="_blank"
            rel="noreferrer"
            className="underline decoration-ink-rule underline-offset-2 hover:text-ink-cream"
          >
            pricing
          </a>
          ) and a number is not guaranteed. Rows need a LinkedIn URL.
        </p>
      </div>
      {calls.bridge && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Field
            label="OneShot call limit (minutes)"
            error={s.errors.maxMinutes}
            hint={
              s.errors.maxMinutes
                ? undefined
                : `Estimated hold $${estimateBridgeCost(Number(v.maxMinutes)).toFixed(2)}. Unused minutes return as credit.`
            }
          >
            <Input
              value={v.maxMinutes}
              onChange={(e) => s.set("maxMinutes", e.target.value)}
              inputMode="numeric"
            />
          </Field>
          <Field
            label="Recording"
            hint={
              v.record === "always"
                ? "Starts when you answer. Get permission before dialing."
                : v.record === "ask"
                  ? "Press Record only after they agree."
                  : "No audio or transcript."
            }
          >
            <Select
              value={v.record}
              onChange={(e) => s.set("record", e.target.value as typeof v.record)}
            >
              <option value="ask">Ask first</option>
              <option value="always">From answer</option>
              <option value="off">Off</option>
            </Select>
          </Field>
        </div>
      )}
      {calls.bridge ? (
        <YourPhone />
      ) : (
        <p className="text-[12px] text-ink-faint">
          Your phone app handles calls. OneShot calling is off in this workspace.
        </p>
      )}
    </SectionShell>
  );
}
