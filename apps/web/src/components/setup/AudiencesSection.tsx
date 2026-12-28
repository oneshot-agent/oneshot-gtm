import { useMemo } from "react";
import {
  audienceDrafts,
  audienceSectionErrors,
  audienceSectionRequest,
  audienceSectionValues,
  audienceValues,
  NEW_AUDIENCE,
  sharePercent,
  unreachable,
  type AudienceDraft,
} from "../../lib/audienceSettings.ts";
import { AUDIENCE_LIMITS } from "@oneshot-gtm/shared-types";
import { readOnly } from "../../lib/readOnly.ts";
import { Button } from "../primitives/Button.tsx";
import { Field, Input, Select, Textarea } from "../primitives/Field.tsx";
import { SectionShell } from "./SectionShell.tsx";
import { useConfigSection } from "./useConfigSection.ts";
import type { SectionProps } from "./types.ts";

/**
 * The kinds of buyer the workspace sells to. The order matters: the list
 * finder puts a company in the first one whose company rule it meets.
 */
export function AudiencesSection({ cfg, onDirtyChange }: SectionProps) {
  const server = useMemo(() => audienceSectionValues(cfg), [cfg]);
  const s = useConfigSection({
    id: "audiences",
    server,
    // One key, sent whole whenever anything in it changed.
    toRequest: (sent) =>
      sent.audiences === undefined ? {} : audienceSectionRequest({ audiences: sent.audiences }),
    validate: audienceSectionErrors,
    onDirtyChange,
  });
  const drafts = audienceDrafts(s.values);
  const put = (next: AudienceDraft[]): void => s.set("audiences", audienceValues(next).audiences);
  const edit = (index: number, patch: Partial<AudienceDraft>): void =>
    put(drafts.map((d, i) => (i === index ? { ...d, ...patch } : d)));
  const swap = (index: number): void =>
    put(
      drafts.map((d, i) =>
        i === index - 1 ? drafts[index]! : i === index ? drafts[index - 1]! : d,
      ),
    );

  return (
    <SectionShell
      {...s.shell}
      lede="For a product with more than one kind of buyer. The list finder puts each company in the first audience it fits. With none, everyone is judged by the ICP above."
    >
      {drafts.map((d, i) => {
        const blocked = unreachable(drafts, i);
        const percent = sharePercent(drafts, i);
        return (
          <fieldset
            // The position is the identity: a new audience has no id yet.
            // eslint-disable-next-line react/no-array-index-key
            key={i}
            className="m-0 flex flex-col gap-4 border border-ink-rule p-4"
          >
            <legend className="px-1 font-mono text-[11px] text-ink-muted">
              {d.name.trim() || "New audience"}
            </legend>
            {blocked && (
              <p className="m-0 text-[12.5px] text-[color:var(--ink-blocked-2)]">{blocked}</p>
            )}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Field label="Name" hint="For you. Never shown to a prospect.">
                <Input value={d.name} onChange={(e) => edit(i, { name: e.target.value })} />
              </Field>
              <Field label="Titles to look for" hint="Most wanted first, separated by commas.">
                <Input
                  value={d.jobTitles}
                  onChange={(e) => edit(i, { jobTitles: e.target.value })}
                  placeholder="CFO, Finance Director"
                />
              </Field>
            </div>
            <Field label="Who" hint="Read in place of the ICP for people in this audience.">
              <Textarea
                value={d.who}
                onChange={(e) => edit(i, { who: e.target.value })}
                placeholder="Finance leads at manufacturers with their own finance team"
                maxLength={AUDIENCE_LIMITS.who}
                rows={3}
              />
            </Field>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Field label="Company rule" hint="Checked with one people search per company.">
                <Select
                  value={d.rule}
                  onChange={(e) => edit(i, { rule: e.target.value as AudienceDraft["rule"] })}
                >
                  <option value="any">Any company</option>
                  <option value="with">Has someone with these titles</option>
                  <option value="without">Has nobody with these titles</option>
                </Select>
              </Field>
              {d.rule !== "any" && (
                <Field
                  label="Titles it checks"
                  hint={
                    d.rule === "without"
                      ? "The people search misses some, so nobody found is not proof."
                      : "One of them is enough."
                  }
                >
                  <Input
                    value={d.firmTitles}
                    onChange={(e) => edit(i, { firmTitles: e.target.value })}
                    placeholder="Finance Manager, Controller"
                  />
                </Field>
              )}
            </div>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Field label="Offer" hint="Named offers are set in config.json.">
                <Select value={d.offerId} onChange={(e) => edit(i, { offerId: e.target.value })}>
                  <option value="">Any of the workspace's offers</option>
                  {(cfg.offers ?? []).map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field
                label="Share of the day"
                hint={
                  percent
                    ? `${percent} of first messages while every audience has people approved.`
                    : "A weight: 2 gets twice as many first messages as 1."
                }
              >
                <Input
                  value={d.share}
                  onChange={(e) => edit(i, { share: e.target.value })}
                  inputMode="decimal"
                />
              </Field>
            </div>
            <Field label="Angles" hint="Separate them with //. Blank uses the finder's own angles.">
              <Textarea
                value={d.angles}
                onChange={(e) => edit(i, { angles: e.target.value })}
                placeholder="For a finance lead whose team chases by hand: the chasing takes the week"
                maxLength={AUDIENCE_LIMITS.angles}
                rows={3}
              />
            </Field>
            <div className="flex gap-2">
              {i > 0 && (
                <Button type="button" variant="ghost" onClick={() => swap(i)} {...readOnly}>
                  Move up
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                onClick={() => put(drafts.filter((_, at) => at !== i))}
                {...readOnly}
              >
                Remove
              </Button>
            </div>
          </fieldset>
        );
      })}
      {s.errors.audiences && (
        <p role="alert" className="m-0 text-[12.5px] text-[color:var(--ink-blocked-2)]">
          {s.errors.audiences}
        </p>
      )}
      {drafts.length < AUDIENCE_LIMITS.audiences && (
        <div>
          <Button
            type="button"
            variant="secondary"
            onClick={() => put([...drafts, NEW_AUDIENCE])}
            {...readOnly}
          >
            Add audience
          </Button>
        </div>
      )}
    </SectionShell>
  );
}
