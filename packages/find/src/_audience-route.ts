/**
 * Which of the workspace's audiences a firm belongs to: the first whose
 * `firm` rule it meets, read from one people search per set of titles.
 */
import type { Audience } from "@oneshot-gtm/shared-types";
import type { PersonResult } from "@oneshot-gtm/core";
import { safePeopleSearch } from "./_sdk-safe.ts";
import { titleMatches } from "./_titles.ts";

export interface FirmRoute {
  /**
   * `matched`: `audience` is the firm's. `none`: it meets no rule. `unknown`:
   * a search failed or the budget ran out, so nothing is known: ask again next run.
   */
  outcome: "matched" | "none" | "unknown";
  audience: Audience | null;
  /** What placed it there, for the row; null when no search was needed. */
  evidence: string | null;
  costUsd: number;
}

const listed = (titles: readonly string[]): string => titles.join(" or ");

export async function routeFirm(args: {
  audiences: readonly Audience[];
  domain: string;
  playName: string;
  /** Dollars left under the run's cap; null for no cap. */
  budgetUsd: number | null;
}): Promise<FirmRoute> {
  let costUsd = 0;
  // Audiences usually split on the same titles, one having them and one not.
  const found = new Map<string, string | null>();
  /** The title of someone there who holds one, null for nobody found, undefined for no answer. */
  const holderOf = async (titles: readonly string[]): Promise<string | null | undefined> => {
    const key = JSON.stringify(titles.map((t) => t.toLowerCase()).toSorted());
    const known = found.get(key);
    if (known !== undefined) return known;
    if (args.budgetUsd != null && costUsd >= args.budgetUsd) return undefined;
    // One row answers whether there is anyone; a search is priced per row asked.
    const search = await safePeopleSearch(
      { companyDomains: [args.domain], jobTitles: [...titles], limit: 1 },
      { playName: args.playName },
      undefined,
      { scope: "candidate" },
    );
    costUsd += search.result.cost ?? 0;
    if (search.result.status === "error") return undefined;
    const holder = ((search.result.results ?? []) as PersonResult[]).find((p) =>
      titles.some((wanted) => titleMatches(p.title, wanted)),
    );
    const title = holder?.title ?? null;
    found.set(key, title);
    return title;
  };
  for (const audience of args.audiences) {
    const titles = audience.firm?.with ?? audience.firm?.without;
    if (!titles) return { outcome: "matched", audience, evidence: null, costUsd };
    const holder = await holderOf(titles);
    // Without an answer a later audience would be a guess, not a match.
    if (holder === undefined)
      return { outcome: "unknown", audience: null, evidence: null, costUsd };
    if ((holder !== null) !== (audience.firm?.with !== undefined)) continue;
    return {
      outcome: "matched",
      audience,
      evidence: holder
        ? `has a ${holder}`
        : `no ${listed(titles)} found (unconfirmed: the people search misses some)`,
      costUsd,
    };
  }
  return { outcome: "none", audience: null, evidence: null, costUsd };
}
