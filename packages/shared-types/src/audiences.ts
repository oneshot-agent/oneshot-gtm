/** Audiences (`audiences` in the workspace config): the kinds of buyer one workspace sells to. */

/** Titles that place a firm in an audience by whether anyone there holds one. One of the two. */
export interface AudienceFirmRule {
  /** The firm has someone with one of these titles. */
  with?: string[];
  /** No one with any of these titles was found at the firm. */
  without?: string[];
}

export interface Audience {
  /** Slug-like and unique: what a queue row, the daily share and the results refer to. */
  id: string;
  /** The founder's label. Never read by a prompt. */
  name: string;
  /** Who it is, in plain words: read wherever the workspace's ICP would be. */
  who: string;
  /** Titles the finder looks for, most wanted first. Absent: the finder's own. */
  jobTitles?: string[];
  /** Which firms belong to it. Absent: every firm. */
  firm?: AudienceFirmRule;
  /** The angles its messages are written from (`//`-separated). Absent: the finder's own `yourEdge`. */
  angles?: string;
  /** The named offer its people get (`NamedOffer.id`). Absent: the workspace's offers. */
  offerId?: string;
  /** Its weight in the day's first messages against the other audiences. Absent: 1. */
  share?: number;
}

/** Most audiences a workspace holds, and the most each entry may say. */
export const AUDIENCE_LIMITS = {
  audiences: 8,
  id: 40,
  name: 80,
  who: 2_000,
  angles: 4_000,
  jobTitles: 12,
  firmTitles: 4,
  title: 80,
  share: 100,
} as const;
