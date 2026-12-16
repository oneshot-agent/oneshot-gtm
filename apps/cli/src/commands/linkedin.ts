import { readFileSync } from "node:fs";
import {
  callLinkedInAs,
  getLedger,
  getSharedDb,
  importLedgerInvites,
  importTouchedProfiles,
  linkAcceptedLinkedInInviteChats,
  parseTouchedFile,
  reattributeLinkedInReplies,
  type LinkedInReattribution,
} from "@oneshot-gtm/core";
import {
  continueCadencesOntoLinkedIn,
  reconcileLinkedInSends,
  stopCadencesForOptOut,
  type LinkedInCaller,
} from "@oneshot-gtm/plays";
import { c, header, note } from "../output.ts";

export function commandLinkedInOptOut(prospectId: number): void {
  const ledger = getLedger();
  ledger.inTransaction(() => {
    if (!ledger.getProspectById(prospectId)) throw new Error(`Unknown prospect #${prospectId}`);
    ledger.recordLinkedInOptOut({
      prospectId,
      source: "operator",
      externalEventId: `linkedin:opt-out:${prospectId}`,
      occurredAt: new Date().toISOString(),
    });
    stopCadencesForOptOut(prospectId, ledger, "linkedin");
  });
  note(`Recorded do-not-contact for prospect #${prospectId} in this workspace.`);
}

export interface ImportTouchedOptions {
  source?: string;
  dryRun?: boolean;
  verbose?: boolean;
  fromLedgers?: boolean;
}

/**
 * `linkedin import-touched`: record profiles already contacted on LinkedIn so
 * the invite guard refuses them. Sends nothing, touches no cadence.
 */
export async function commandLinkedInImportTouched(
  file: string | undefined,
  opts: ImportTouchedOptions,
): Promise<void> {
  if (opts.fromLedgers === true) {
    if (file) throw new Error("pass either a file or --from-ledgers, not both");
    header(`linkedin import-touched --from-ledgers ${opts.dryRun ? c.dim("(dry-run)") : ""}`);
    const results = importLedgerInvites(getSharedDb(), { dryRun: opts.dryRun === true });
    if (results.length === 0) note("No other workspace has a ledger.");
    for (const r of results) {
      if (r.error) note(`${r.workspace}: ${c.red("failed")} · ${r.error}`);
      else note(`${r.workspace}: imported ${r.imported} · already present ${r.present}`);
    }
    if (results.some((r) => r.error)) {
      throw new Error("a workspace ledger could not be read (see above)");
    }
    return;
  }
  if (!file) throw new Error("pass a CSV or JSON file, or --from-ledgers");
  header(`linkedin import-touched ${opts.dryRun ? c.dim("(dry-run)") : ""}`);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  const result = importTouchedProfiles(getSharedDb(), parseTouchedFile(text), {
    ...(opts.source ? { source: opts.source } : {}),
    dryRun: opts.dryRun === true,
  });
  note(
    `imported ${result.imported} · already present ${result.present} · not a LinkedIn profile ${result.rejected.length}`,
  );
  if (opts.verbose) for (const r of result.rejected) note(`  rejected: ${r || "(empty)"}`);
}

/**
 * `linkedin continue-cadences`: give email cadences enrolled before
 * `linkedinContinuation` was on their LinkedIn steps. Without `--write` it only
 * counts. Sends nothing: every LinkedIn step is still previewed on /cadences.
 */
export async function commandLinkedInContinueCadences(opts: {
  write?: boolean;
  verbose?: boolean;
}): Promise<void> {
  header(`linkedin continue-cadences ${opts.write ? "" : c.dim("(dry-run)")}`);
  const result = continueCadencesOntoLinkedIn({ write: opts.write === true });
  const byStatus = new Map<string, number>();
  for (const e of result.extended) byStatus.set(e.status, (byStatus.get(e.status) ?? 0) + 1);
  const statuses = [...byStatus].map(([s, n]) => `${s} ${n}`).join(" · ") || "none";
  note(`${opts.write ? "continued" : "would continue"} ${result.extended.length} (${statuses})`);
  const last = result.extended
    .map((e) => e.dueAt)
    .filter((d): d is string => Boolean(d))
    .toSorted()
    .at(-1);
  if (last) note(`last connection request due ${last.slice(0, 10)}`);
  const skipped = Object.entries(result.skipped)
    .toSorted((a, b) => b[1] - a[1])
    .map(([reason, n]) => `${reason} ${n}`)
    .join(" · ");
  if (skipped) note(`left alone: ${skipped}`);
  if (opts.verbose)
    for (const e of result.extended)
      note(`  #${e.prospectId} ${e.playName} (${e.status}) due ${e.dueAt?.slice(0, 10) ?? "-"}`);
}

/**
 * `linkedin reconcile`: one pass over LinkedIn sends recorded as failed while
 * OneShot was still working on them, and invite claims that never settled.
 * Reads OneShot's records; without `--write` it only prints what it would
 * record. Never sends a message or an invite.
 */
export async function commandLinkedInReconcile(
  opts: { write?: boolean },
  linkedIn: LinkedInCaller = (workspace, operation) => callLinkedInAs(workspace, operation),
): Promise<void> {
  header(`linkedin reconcile ${opts.write ? "" : c.dim("(dry-run)")}`);
  const report = await reconcileLinkedInSends({ linkedIn, write: opts.write === true });
  if (report.items.length === 0) {
    note("Nothing to reconcile.");
    return;
  }
  for (const i of report.items) {
    const who = i.prospectId != null ? `#${i.prospectId} ${i.playName}` : i.key;
    note(`${who} · ${i.kind} · ${i.state} · ${i.action}`);
  }
  if (!opts.write) note(c.dim("Dry run: pass --write to record these."));
}

const who = (r: LinkedInReattribution) =>
  `${r.workspace} #${r.prospectId} ${r.name || "(no name)"}`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * `linkedin reattribute`: record LinkedIn replies in chats no profile matched
 * but a cadence sent into, which stops that prospect's cadences. First links
 * each accepted invite to the chat its note landed in. Lists each link and
 * each prospect whose reply would be recorded; `--write` records them through
 * the normal delivery path. Reads OneShot's stored inbox; sends nothing.
 */
export function commandLinkedInReattribute(opts: { write?: boolean }): void {
  header(`linkedin reattribute ${opts.write ? "" : c.dim("(dry-run)")}`);
  const write = opts.write === true;
  const inviteChats = linkAcceptedLinkedInInviteChats({ write });
  if (inviteChats.length) {
    note(
      `${write ? "Linked" : "Would link"} ${plural(inviteChats.length, "accepted invite", "accepted invites")} to the chat their note landed in:`,
    );
    for (const l of inviteChats)
      note(`  ${l.workspace} #${l.prospectId} ${l.name || "(no name)"} · by ${l.via}`);
  }
  const rows = reattributeLinkedInReplies({ write, inviteChats });
  // A reply already recorded stopped the cadence then: more of its messages change nothing.
  const listed = rows.filter((r) => !r.alreadyReplied || r.cadences > 0);
  const more = rows.filter((r) => !listed.includes(r));
  if (!listed.length) note("No unrecorded reply.");
  for (const r of listed)
    note(
      `${who(r)} · ${plural(r.replies, "reply", "replies")} · ${opts.write ? "stopped" : "stops"} ${plural(r.cadences, "cadence", "cadences")}`,
    );
  if (more.length)
    note(
      c.dim(
        `Further messages of replies already recorded: ${more.map((r) => `${who(r)} (${r.replies})`).join(", ")}`,
      ),
    );
  if (!opts.write && (rows.length || inviteChats.length))
    note(c.dim("Dry run: pass --write to record these."));
}
