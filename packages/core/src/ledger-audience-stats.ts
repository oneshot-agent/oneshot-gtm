import type { Database } from "bun:sqlite";
import { CALL_CONVERSATION_OUTCOMES, type AudienceStats } from "@oneshot-gtm/shared-types";
import { INBOX_REPLY_TRIAGE_PENDING } from "./ledger-inbox.ts";
import { ROW_AUDIENCE } from "./ledger-queue.ts";
import { toSqliteUtc } from "./time.ts";

/**
 * Results by audience for the people first contacted since `sinceIso` (ever,
 * without it), whenever they answered: a person counts once, under the
 * audience of the latest queue row sent to them. Reads every sent row's
 * payload, so call it only for a workspace that has audiences.
 */
export function audienceStats(db: Database, opts: { sinceIso?: string } = {}): AudienceStats[] {
  const since = opts.sinceIso ? toSqliteUtc(new Date(opts.sinceIso)) : "";
  const spoke = JSON.stringify(CALL_CONVERSATION_OUTCOMES);
  const people = db
    .query(
      `WITH touched AS (
         SELECT prospect_id, MIN(created_at) AS first_at,
                SUM(channel = 'email') AS emails
           FROM sequence_events WHERE status IN ('sent', 'delivered', 'replied')
          GROUP BY prospect_id HAVING first_at >= ?1
       ), latest AS (
         SELECT prospect_id, id FROM (
           SELECT prospect_id, id, ROW_NUMBER() OVER (
                    PARTITION BY prospect_id ORDER BY julianday(sent_at) DESC, id DESC) AS nth
             FROM target_queue
            WHERE (status = 'sent' OR sent_at IS NOT NULL)
              AND prospect_id IN (SELECT prospect_id FROM touched))
          WHERE nth = 1
       ), answers AS (
         SELECT prospect_id, NULLIF(intent, ?3) AS intent, received_at AS at
           FROM inbox_replies WHERE COALESCE(kind, 'human') = 'human'
         UNION ALL
         SELECT prospect_id, intent, occurred_at FROM channel_events WHERE event_type = 'reply'
       )
       SELECT (SELECT ${ROW_AUDIENCE} FROM target_queue WHERE id = latest.id) AS audience,
              CASE WHEN p.email LIKE '%@%' THEN lower(substr(p.email, instr(p.email, '@') + 1))
                   ELSE lower(COALESCE(p.company, 'person ' || p.id)) END AS firm,
              touched.emails AS emails,
              (SELECT COUNT(*) FROM answers a WHERE a.prospect_id = p.id) AS answers,
              (SELECT a.intent FROM answers a WHERE a.prospect_id = p.id
                ORDER BY julianday(a.at) DESC LIMIT 1) AS label,
              (SELECT COUNT(*) FROM calls c
                WHERE c.prospect_id = p.id AND c.outcome IS NOT NULL) AS calls,
              (SELECT COUNT(*) FROM calls c WHERE c.prospect_id = p.id
                AND c.outcome IN (SELECT value FROM json_each(?2))) AS conversations
         FROM touched
         JOIN latest ON latest.prospect_id = touched.prospect_id
         JOIN prospects p ON p.id = touched.prospect_id`,
    )
    .all(since, spoke, INBOX_REPLY_TRIAGE_PENDING) as Array<{
    audience: string | null;
    firm: string;
    emails: number;
    answers: number;
    label: string | null;
    calls: number;
    conversations: number;
  }>;

  const groups = new Map<
    string | null,
    { stats: AudienceStats; firms: Set<string>; labels: Map<string | null, number> }
  >();
  for (const person of people) {
    let group = groups.get(person.audience);
    if (!group) {
      const stats: AudienceStats = {
        audience: person.audience,
        firms: 0,
        people: 0,
        emails: 0,
        replied: 0,
        labels: [],
        calls: 0,
        conversations: 0,
      };
      group = { stats, firms: new Set(), labels: new Map() };
      groups.set(person.audience, group);
    }
    group.firms.add(person.firm);
    group.stats.people += 1;
    group.stats.emails += person.emails;
    group.stats.calls += person.calls;
    group.stats.conversations += person.conversations;
    // An opt-out is a removal, whichever way the mail was read.
    if (person.answers > 0 && person.label !== "unsubscribe") {
      group.stats.replied += 1;
      group.labels.set(person.label, (group.labels.get(person.label) ?? 0) + 1);
    }
  }
  return [...groups.values()]
    .map(({ stats, firms, labels }) => {
      stats.firms = firms.size;
      stats.labels = [...labels]
        .map(([label, count]) => ({ label, count }))
        .toSorted((a, b) => b.count - a.count || (a.label ?? "").localeCompare(b.label ?? ""));
      return stats;
    })
    .toSorted(
      (a, b) =>
        Number(a.audience === null) - Number(b.audience === null) ||
        (a.audience ?? "").localeCompare(b.audience ?? ""),
    );
}
