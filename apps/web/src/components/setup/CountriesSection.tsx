import { useMemo } from "react";
import { countryDisplayName, parseCountryEntry } from "@oneshot-gtm/shared-types";
import { Field, Textarea } from "../primitives/Field.tsx";
import { SectionShell } from "./SectionShell.tsx";
import { useConfigSection } from "./useConfigSection.ts";
import type { SectionProps } from "./types.ts";

function formatCountryList(codes: unknown): string {
  const list = typeof codes === "string" ? [codes] : Array.isArray(codes) ? codes : [];
  const names: string[] = [];
  for (const item of list) {
    const code = parseCountryEntry(item);
    if (!code) continue;
    const label = countryDisplayName(code);
    if (!names.includes(label)) names.push(label);
  }
  return names.join(", ");
}

function splitCountryText(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function parseList(raw: string): { codes: string[]; invalid: string[] } {
  const codes: string[] = [];
  const invalid: string[] = [];
  for (const item of splitCountryText(raw)) {
    const code = parseCountryEntry(item);
    if (!code) invalid.push(item);
    else if (!codes.includes(code)) codes.push(code);
  }
  return { codes, invalid };
}

export function CountriesSection({ cfg, onDirtyChange }: SectionProps) {
  const server = useMemo(
    () => ({
      first: formatCountryList(cfg.countries?.first),
      skip: formatCountryList(cfg.countries?.skip),
    }),
    [cfg],
  );
  const s = useConfigSection({
    id: "countries",
    server,
    toRequest: (sent) => ({
      countries: {
        ...(sent.first !== undefined ? { first: parseList(sent.first).codes } : {}),
        ...(sent.skip !== undefined ? { skip: parseList(sent.skip).codes } : {}),
      },
    }),
    validate: (v) => {
      const first = parseList(v.first);
      const skip = parseList(v.skip);
      const errors: { first?: string; skip?: string } = {};
      if (first.invalid.length > 0) {
        errors.first = `Unrecognized: ${first.invalid.join(", ")}`;
      }
      if (skip.invalid.length > 0) {
        errors.skip = `Unrecognized: ${skip.invalid.join(", ")}`;
      }
      if (!errors.first && !errors.skip) {
        const skipSet = new Set(skip.codes);
        const overlap = first.codes.find((c) => skipSet.has(c));
        if (overlap) {
          const msg = `${countryDisplayName(overlap)} cannot be in both lists`;
          errors.first = msg;
          errors.skip = msg;
        }
      }
      return errors;
    },
    onDirtyChange,
  });

  return (
    <SectionShell
      {...s.shell}
      lede="Choose which countries this workspace skips and which go first for LinkedIn requests. Leave both blank to keep default ordering."
    >
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Field
          label="Put first for LinkedIn requests"
          error={s.errors.first}
          hint="Country names or 2-letter ISO codes, comma-separated. Requests go to these countries first (oldest first within them), then other known countries, then unknown last."
        >
          <Textarea
            value={s.values.first}
            onChange={(e) => s.set("first", e.target.value)}
            placeholder="e.g. United States, Canada, United Kingdom"
            rows={3}
          />
        </Field>
        <Field
          label="Skip countries"
          error={s.errors.skip}
          hint="Finders do not queue people in these countries, and no first email or LinkedIn request goes out. Unknown is never skipped; running sequences continue."
        >
          <Textarea
            value={s.values.skip}
            onChange={(e) => s.set("skip", e.target.value)}
            placeholder="e.g. India, Brazil"
            rows={3}
          />
        </Field>
      </div>
    </SectionShell>
  );
}
