import { useMemo } from "react";
import { countryCode, countryName } from "@oneshot-gtm/shared-types";
import { Field, Textarea } from "../primitives/Field.tsx";
import { SectionShell } from "./SectionShell.tsx";
import { useConfigSection } from "./useConfigSection.ts";
import type { SectionProps } from "./types.ts";

const entries = (text: string): string[] =>
  text
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);

function problem(text: string): string | null {
  const unknown = entries(text).filter((entry) => !countryCode(entry));
  return unknown.length > 0 ? `Not a country: ${unknown.join(", ")}` : null;
}

function validateCountries(v: { first: string; skip: string }): {
  first: string | null;
  skip: string | null;
} {
  let first = problem(v.first);
  let skip = problem(v.skip);
  if (!first && !skip) {
    const firstCodes = new Set(entries(v.first).flatMap((e) => countryCode(e) ?? []));
    const both = entries(v.skip)
      .flatMap((e) => countryCode(e) ?? [])
      .find((code) => firstCodes.has(code));
    if (both) {
      const msg = `${countryName(both)} is on both lists; pick one`;
      first = msg;
      skip = msg;
    }
  }
  return { first, skip };
}

const show = (codes: string[] | undefined): string => (codes ?? []).map(countryName).join(", ");

export function CountriesSection({ cfg, onDirtyChange }: SectionProps) {
  const server = useMemo(
    () => ({ first: show(cfg.countries?.first), skip: show(cfg.countries?.skip) }),
    [cfg],
  );
  const s = useConfigSection({
    id: "countries",
    server,
    toRequest: (sent) => ({
      countries: {
        ...(sent.first !== undefined ? { first: entries(sent.first) } : {}),
        ...(sent.skip !== undefined ? { skip: entries(sent.skip) } : {}),
      },
    }),
    validate: validateCountries,
    alsoInvalidate: [["cadences"]],
    onDirtyChange,
  });

  return (
    <SectionShell
      {...s.shell}
      lede="Which countries get your LinkedIn requests first, and which this workspace skips. Both blank: nothing changes."
    >
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Field
          label="First for LinkedIn requests"
          error={s.errors.first}
          hint="Country names or two-letter codes, separated by commas. Other countries follow; unknown goes last."
        >
          <Textarea
            value={s.values.first}
            onChange={(e) => s.set("first", e.target.value)}
            placeholder="United States, Canada"
            rows={3}
          />
        </Field>
        <Field
          label="Skip"
          error={s.errors.skip}
          hint="Not queued by finders, and no first email or LinkedIn request. Unknown is not skipped. Running sequences continue."
        >
          <Textarea
            value={s.values.skip}
            onChange={(e) => s.set("skip", e.target.value)}
            placeholder="Germany"
            rows={3}
          />
        </Field>
      </div>
    </SectionShell>
  );
}
