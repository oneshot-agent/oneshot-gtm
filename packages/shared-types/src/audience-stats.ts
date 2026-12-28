/**
 * Results by audience (`GET /api/measure/audiences`): what came of the
 * people first contacted in the window, read from the queue row they came from.
 */
export interface AudienceStats {
  /** The audience on their queue row; null for people in none. */
  audience: string | null;
  /** Companies contacted, one per email domain (or company name without one). */
  firms: number;
  people: number;
  /** Emails sent to them, follow-ups included. */
  emails: number;
  /** People who wrote back themselves. An automatic reply or an unsubscribe is not one. */
  replied: number;
  /** Those people by the label of their latest such reply, most frequent first. Null: not labelled yet. */
  labels: Array<{ label: string | null; count: number }>;
  /** Logged calls with them, and those where the caller spoke with them. */
  calls: number;
  conversations: number;
}

/** A row of the Audiences panel: the stats with the audience's name as configured now, null once it is gone. */
export interface AudienceMeasureRow extends AudienceStats {
  name: string | null;
}

export interface AudienceMeasureView {
  audiences: AudienceMeasureRow[];
}
