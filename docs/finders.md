# Finders and the ICP gates

A finder does not find customers. It finds candidates, and a gate throws most of them away. What survives lands in the queue with its evidence, for you to approve or reject.

Each finder is a trigger with its own schedule and spend cap. All of them start off.

| Finder                    | Signal                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------ |
| `show-hn`                 | same-day Show HN posts                                                                           |
| `post-funding-auto`       | funding announcements, by industry and round                                                     |
| `accelerator-batch`       | new cohorts: Y Combinator, SPC, Neo, Antler, Techstars, 500 Global, AI Grant, HF0, a16z Speedrun |
| `job-change`              | "joined as" announcements, by persona and company                                                |
| `hiring-signal`           | open roles on Greenhouse, Lever, Workable and Ashby that imply a need                            |
| `podcast-guest`           | recent guests on shows you name                                                                  |
| `github-topics`           | repos by topic, with the vendor stack read from their manifests (needs `GITHUB_TOKEN`)           |
| `github-stars`            | recent stargazers of repos you watch, each tagged competitor or adjacent (needs `GITHUB_TOKEN`)  |
| `luma-events`             | hosts and featured guests of upcoming Luma events that match your topics                         |
| `x-reposters`             | people who repost or quote X accounts you watch (needs X API keys)                               |
| `audience-influencers`    | X accounts followed by your workspace buyers → influencer email or manual X DM                   |
| `local-business`          | main-street businesses by title, industry, location and size                                     |
| `local-registry`          | newly licensed businesses from public registries: business licences, NPPES, FMCSA                |
| `gov-solicitation`        | SAM.gov Sources Sought and Presolicitation notices by NAICS code                                 |
| `civic-agenda`            | city and county council agenda items                                                             |
| `list-page`               | companies on any public list: an ADOPTERS file, a sponsor page, a customers page                 |
| `community-buyer-threads` | Reddit and Hacker News posts asking for a recommendation or a replacement                        |
| `breakup-revive`          | your own ledger: prospects cold for 60 to 90 days. No paid calls                                 |

## Readiness

Enable a finder from **Queue**, or apply an industry pack. A trigger missing required config reads **not ready**: the toggle and Run button are disabled with the reason, and the API answers `409`.

Lists that depend on who you sell to ship empty: `podcasts` on `podcast-guest`, `roles` on `hiring-signal`, `topics` and `cities` on `luma-events`, `vendors` on `github-topics`. The strategist proposes them from your ICP.

`x-reposters` sorts reposters into a founder lane (a real site in the bio) and an amplifier lane (1,000+ followers). `founderKeywords` and `amplifierKeywords` add a bio-word gate to each lane, and `requiresDevSignal: true` lets a GitHub link count as proof. All three are off by default: the person gate judges founders, and your choice of seeds decides who amplifies.

`local-business` searches each title on its own when `jobTitles` lists more than two. A long `industries` list is searched in groups of `industriesPerSearch` (default 3), one search per title and group, because a long list comes back empty for some titles: 49 names found no CTO or CIO, while 1 to 3 names always worked. A run's full-page searches are split across them, at least 2 pages each. Each search carries on from where it stopped, and the next run starts with the searches this one didn't reach.

A run reads at most `maxSearchesPerRun` full pages (default 12) and `maxProbesPerRun` 10-row pages (default 12). Raise both, and shorten `intervalMs`, to work through many titles and industries in a day. A search that fails is skipped and read again next run; three failures in a row end the run as an outage. The run summary shows `peopleSearches`: how many searches there are, how many it read, and how many failed.

People search is paid per row asked, found or not. Each search a run reads starts with a 10-row page, and buys 40-row pages only when that page finds someone.

On the default `b2b` engine, `industries` must be LinkedIn's industry names, such as `Dentists`, `Truck Transportation` or `Hospitals and Health Care`. The people database matches them exactly: `manufacturing` finds no one where `Manufacturing` does. The finder corrects the case. A name LinkedIn doesn't have still matches no one; the trigger editor warns when you save one, and a run that finds no one names it. On `engine: local`, `industries` are place categories and any wording works.

`engine: local` makes one search over all `locations` per run, and a long list returns the same businesses every time. Two options change that. Both are off by default.

- `locationsPerRun: 5` searches five locations a run, one search each, and the next run carries on from the sixth. After the last location it starts again at the first. Each search has a flat price, so a run costs five searches, not one. A run stopped by `maxCostUsd` carries on from the next location. With `minSites`, a run the cap stops before it has worked every qualifying group starts the next run at the earliest location it needs to see those groups again. Successful location searches are cached for 7 days; repeating an identical search while that cache is valid is free. Failed searches can cost money again when retried.
- `minSites: 2` keeps only domains seen at two or more addresses, and queues one row per domain with `siteCount` and its evidence, `3 locations (Austin, TX; Dallas, TX)`. Addresses from earlier runs count too, so a group with one site per metro qualifies once the rotation has seen two. The chain filter is off with it, because the places index calls a name at 3+ addresses a chain. A domain below the threshold counts as an ICP drop but is not marked rejected.

```json
{
  "engine": "local",
  "industries": ["HVAC contractor"],
  "locations": [
    "Phoenix, AZ",
    "Tucson, AZ",
    "Denver, CO",
    "Dallas, TX",
    "Austin, TX",
    "Houston, TX"
  ],
  "locationsPerRun": 3,
  "minSites": 2
}
```

The local engine picks the person at each business's domain from a people search of the whole domain: 3 rows first, then the next 7 only when all 3 came back. It writes to someone who runs the business: an owner, founder, partner, C-level, president, director, head, VP, manager, administrator or operations title. A business whose named people hold none of those titles is dropped as a role drop before any email lookup, but is not permanently rejected: a partial search page cannot prove the domain has no operator.

With `play: "design-partner-loi"` and `jobTitles`, a person with a wanted title comes first. The titles are searched at the domain, two per search, when no wanted title was found and the domain read's last page came back full. A shorter page is taken as everyone the index has at the domain. A match for the first configured title needs no further page.

Each title search is paid per row asked, so 15 titles can cost 8 searches per domain. `titleSearchesPerDomain: 1` searches only the first two titles in `jobTitles`, and `0` makes no title search: the domain read, the team page and the operating-title fallback still run. Unset, every title is searched.

When the people index names no one at the domain, the business's own website is read next: see [Website team pages](#website-team-pages).

A paid call whose outcome is unresolved skips that business onto the retry list, and the run carries on, as in [every finder](#held-paid-lookups). The third new unresolved outcome in one run halts it; unrelated successful calls and already-held refusals do not clear that count. An unresolved location search stops further spending. With `locationsPerRun`, the cursor advances past completed locations; if Phoenix is complete and Tucson fails, the next run starts with Tucson. A business or group that fails in a way worth retrying, such as a people search blocked by an unresolved hold or a classifier or platform error, goes on a retry list and never holds the cursor back. Later runs try it before their searches, up to 5 times, and drop it once it is queued or decided; the list keeps the newest 50. Contacts left unfinished by an unresolved call or an expired reservation keep the cursor at the earliest location the next run must read to see them again (including `minSites: 1`). Without `minSites`, an ordinary cost cap advances past the last answered location. Without `locationsPerRun`, no cursor or retry list is saved. Completed paid calls count toward `maxCostUsd` even if a later call leaves an unresolved outcome. `oneshot-gtm payments list` shows the holds to reconcile.

Before rolling back to a build without retry-list support:

1. Stop scheduled runs, wait until no finder run is active, stop all workers, and back up the affected workspace's ledger and finder configurations. In `product_research_cache`, inventory every `local-search-retry:<hash>` entry and its matching `local-search-progress:<hash>` cursor, including earlier configurations that may be restored later. Keep the saved candidate list as the reconciliation record; an empty or missing cache entry is not proof of completed work.
2. Reconcile payment holds. For each configuration, use the current build with its original industries, locations, `locationsPerRun`, and `minSites` mode to drain the saved work. Draining configuration B does not clear A's retries. Compare every saved candidate with the backup and record whether it was queued or deliberately accounted for, including candidates dropped by retry limits, eviction, changed eligibility, or mode changes. Do not treat deletion or expiry as a completed candidate.
3. Retry entries older than 30 days are not loaded by the finder. Account for each saved candidate through verified queue records or an explicit recorded disposition before removing that stale retry entry, with all workers stopped. Removal alone does not handle the work. If the original configuration or a candidate's disposition cannot be established, retain the backup and current build; do not roll back.
4. After draining, wait until no finder run is active, stop all workers again, and recheck every relevant retry entry. Start the older build only when every candidate in the reconciliation record is accounted for and the remaining retry arrays are empty (or stale entries were removed after accounting). If work remains, resume the current build with the matching configuration and repeat. Account for A's saved retries before restoring A after rollback: an older build reads its advanced cursor but ignores its retry list, leaving those candidates behind until rediscovery.

A local people-search or enrichment deadline stops further purchases immediately: the underlying call may still settle. The reported run cost covers completed receipts only; the paid cache records a late receipt or unresolved hold when that call finishes. Successful location observations are saved before advancing the cursor, including when a later location halts the run.

A finder you keep rejecting pauses itself. When fewer than 10% of its reviewed rows were approved over 30 days, with at least 100 reviewed, scheduled runs skip it. `find watch --ignore-approval-rate` runs it anyway.

## Website team pages

Small practices and firms are often missing from the people index, but their own site names the owner and managers. When a domain search finds no named person, `local-business` (local engine), `list-page` and `local-registry` read the company's site before giving up:

1. The homepage is read and up to two team pages are picked from its links. A link counts when the last part of its path, or its text, is one of `about`, `about-us`, `our-team`, `team`, `meet-the-team`, `meet-the-doctors`, `our-doctors`, `leadership` or `staff`. Earlier entries win.
2. A model lists the people each page names with the title the page gives them. A name or title not written on the page is dropped. "Dr." and credentials such as "DDS" are removed from the name.
3. The person whose title matches the earliest `jobTitles` entry is picked. Without a match, someone whose title says they run the business (owner, partner, director, manager and so on) is picked instead. In `list-page` with `jobTitles`, only a match is picked, as from the index.
4. Their email is found by name at the domain and verified, then the person gate runs as usual. The row carries `nameSource: "website-team-page"` and `nameSourceUrl`, the page that named them.

Each page read is one web read, cached for 12 hours across workspaces, and counts toward `maxCostUsd`. No read starts once the cap is spent. A read whose payment is unresolved skips that company under the usual hold rules. Every attempt logs `finder.team_page` with its outcome. A failed read or extraction, or a site with no team page, leaves the company skipped as before (`finder.skipped_findemail`, `no-named-contact`).

Set `teamPagePaths` on the trigger to replace the list, for example `["about", "our-providers"]`. `[]` turns the fallback off.

Many practice pages list their dentists, doctors or attorneys without saying who owns the practice. Set `teamPageFirstListed: true` on the trigger (off by default) to take the first practitioner the page lists when no one has a wanted or owner title. A practitioner is someone whose title on the page is a licensed role (dentist and its specialties, doctor, physician, veterinarian, optometrist, chiropractor, attorney, accountant, architect and similar), or whose name carries "Dr." or a credential such as DDS, DMD, MD or JD. Hygienists, assistants, technicians and coordinators never count. Such a row carries:

- `nameSource: "website-team-page-first-listed"`.
- `nameSourceNote`, which says the role is inferred. The draft gets it as a `ROLE NOTE` line and is told not to say they own or run the business.
- `icpAffinity: true`. The person gate judges the pick in [affinity mode](#the-gates), with the note as evidence, so a practitioner title alone is not a wrong-role rejection. Your ICP still decides.

## Audience influencers

`audience-influencers` is off by default. It reads X handles from ICP-pass workspace prospects' source profiles and dossiers, then buys each buyer's following list through the OneShot SDK. Following lists are cached for 14 days; repeat reads from that cache are free. `buyers.engagedOnly: true` restricts buyers to people who replied (email or LinkedIn) or accepted a LinkedIn invitation; an opt-out reply never counts, including a LinkedIn one not yet labelled. `buyers.max` caps the number of distinct buyer handles read, in prospect order.

```json
{
  "buyers": { "icp": "pass", "engagedOnly": false, "max": 150 },
  "minBuyers": 3,
  "minFollowers": 5000,
  "maxFollowers": 150000,
  "limit": 25,
  "maxCostUsd": 10
}
```

The finder counts distinct buyers following each account, excludes buyers themselves and either finder's existing `x-reposters:<handle>` / `audience-influencers:<handle>` queue keys (including sent rows), and drops accounts outside the inclusive follower band, protected accounts, bots, follow-farms and empty bios. A small name-and-bio LLM check excludes organisations. Accounts rank by buyer count, then followers. The top `limit` individual accounts get recent-post reads; those with no dated original post text in the last 60 days are dropped, without filling their slots from lower ranks.

The channels are settled before anything is bought: the trigger's `channels` list, else the workspace's, else email with the X fallback. Email comes from the bio first, then a name and bio-link/company-domain lookup. No email means a manual X DM draft in the `influencer` play. A list without `email` never looks up or queues an email; one listing `x` before `email` queues every account as an X DM without a lookup. A list without `x` drops a candidate with no bio email and no domain before its posts are read, and one whose lookup finds nothing after. A list with neither, including an empty one, runs nothing. Its workspace ask must be configured before drafting. Payloads contain only the buyer count, never buyer identities, plus followers and recent original post text as topic evidence. This finder bypasses generic prospect research: it never buys an X dossier. `dryRun: true`, in the trigger config or passed directly, performs no paid calls and queues nothing; it holds no daily-spend reservation and runs even when the ceiling is reached.

Post reads share the newsfeed path every other finder uses: a cached capture first, one call at a time, a rate limit waits and retries, and after repeated platform failures the breaker pauses reads and the run stops. A trigger run already reserved `maxCostUsd` against the daily ceiling, so its post reads are bounded by that cap rather than refused by their own reservation. `x-reposters` also skips handles under either key. Each finder makes its last check and writes the row under one database write lock, so the other cannot queue the same handle in between, even from another process.

A OneShot purchase (a following or post read, or an email lookup) can end with its outcome unknown: the request timed out, the connection dropped after it was sent, or the process stopped before the receipt was written. It may have been charged, and no receipt arrives. The estimate is recorded on the purchase's [payment hold](./sending.md#unresolved-payments) before the request is sent, and counts against the [daily spend ceiling](./background-monitoring.md#spend-ceiling) from then on. A posted receipt, or a refusal the provider confirms, removes it. Otherwise it keeps counting, on later days too, until the hold is resolved, by you or by the [automatic reconciliation](./sending.md#automatic-reconciliation): the provider can settle the charge at any time. A matching receipt with a cost replaces the estimate even if removing the hold fails. A receipt whose cost is missing keeps the estimate and hold until you [record the confirmed cost](./sending.md#unresolved-payments). Account classification is an LLM call, not a OneShot purchase, so it gets no payment hold: its estimate counts only inside the run's reservation, and a run that stops during the call leaves no receipt or estimate behind once that reservation expires.

`lastRunSummary` includes `buyersRead`, `accountsCounted`, `dropsByReason`, `enqueued` and `costUsd`. Before each paid step, the run checks its estimated price against `maxCostUsd`; receipts replace estimates when available, while failed calls retain their estimate. Reaching the cap stops further spend and preserves counts and rows already queued. Following reads are estimated at $0.04 per buyer, post reads at $0.07, account classification at $0.002 and email lookup at $0.005. Provider price changes can make actual charges differ from these estimates.

## The gates

Three checks, cheapest first. Only a positive reject drops a candidate; an unclear answer moves on.

1. **Prescreen, free.** Skips dud domains (`*.vercel.app`, social hosts, personal email providers) and names that are plainly usernames.
2. **Topic gate, before any spend.** Judges the source: the repo, the event, the announcement.
3. **Person gate.** Judges the human's role against your ICP one-liner. It reads the role text the finder already holds, then the title that comes with a verified email, then one extra lookup if it is still unclear.

What qualifies comes from your ICP, not from the prompt. An ICP about owners who run customer acquisition passes a head of growth and rejects a backend engineer. Change the ICP and the same title flips.

A rejection is a queue row marked `auto: role` with its reason. You can override it. A prospect judged off-ICP after contact stops receiving follow-ups.

Set `personGate: "affinity"` on a trigger whose topic is what you sell. Showing up then counts as fit, whatever the title.

## Held paid lookups

A paid lookup whose outcome is unknown leaves a [payment hold](./sending.md#unresolved-payments). If it was one candidate's lookup (people search at their domain, email lookup or verification, profile enrichment, the fill-the-gap title lookup, a LinkedIn search, or the no-domain fallbacks), every finder skips that candidate and carries on. The skip is logged as `finder.skipped_held`, and the run's `skippedHeld` counts it. No fallback runs for that person: a held verification of a known email does not go on to look up another address. The luma finder keeps a held attendee for retry, since its event drops out of discovery. A lookup refused because its input is already held is skipped the same way. Nothing was sent, so it does not count toward the limit below.

A new hold ends the run instead (`finder.held_stop`, `stopPaid`) when:

- it is the third new hold in the run
- the payment settlement itself is ambiguous
- the outage breaker is open
- it came from the run's own search (a location, list, industry or notice search), not one candidate's lookup

Once a hold ends a run, any candidate lookup still to come is refused before it is bought, and the run's product research, person research and offers are skipped. `oneshot-gtm payments list` shows the holds to reconcile.

## Channels

`channels` lists where a person may be reached, in order of preference. The first one they have an address on wins.

- `["email"]`, the default. No deliverable email, no row.
- `["email", "linkedin"]`. Email when one is found, otherwise LinkedIn.
- `["linkedin"]` or `["linkedin", "email"]`. LinkedIn first; no email lookup is paid when a profile is found.

Set it in `config.json` for the workspace or on one trigger. The trigger wins. A LinkedIn row goes out as a [connection request with a note](./linkedin.md#connection-requests-as-a-first-touch). `linkedinContinuation` makes an email cadence [carry on to LinkedIn](./linkedin.md#continuing-an-email-cadence-on-linkedin).

X is sent by hand: the row gets a DM draft of at most 280 characters. Copy it, send it on X, then **Mark sent**. A person is queued on X only when the finder already holds their handle.

## Countries

Two lists per workspace, under **Setup → Countries** or in `config.json`. Both are empty by default, which changes nothing:

```json
"countries": { "first": ["US", "GB"], "skip": ["DE"] }
```

- **Skip.** A finder does not queue people in these countries and keeps nothing about them, so a later run may look at them again. No first email or LinkedIn connection request goes to them; the refusal names the country. Sequences already running continue.
- **First.** LinkedIn connection requests go to these countries first; see [LinkedIn](./linkedin.md#countries).

A person's country is saved when their [research](#research) finishes: the location on their own profile, else their company's. A finder row that states a country, such as a CSV with a `Country` column, saves it when the row is added. A new row in a skipped country is removed again when its research finishes; a row you added yourself stays, and is held at Send. When the person changes company, a country that came from the company is unknown until the next research.

Only a country field, or the last comma-separated part of a location, is read, as a whole name or code: `Austin, Texas` is the United States and `Houston` is unknown. So is a last part that is both a US state and a country, such as `Georgia` or `CA`. Nothing is guessed from a name, a language or an email domain. **Unknown** is shown on the queue row, is never skipped, and goes last for LinkedIn requests when `countries.first` is set (with both lists empty, ordering is unchanged). Rows from before this setting are unknown until they are researched again.

`local-business`'s `locations` is separate: it chooses what to search for, this setting decides who is reached.

## Research

Every qualified row is researched after the finder run, never behind a click. Reads made during the run count toward the trigger's `maxCostUsd`. If the run spends its cap before it reaches a row, or ends before reading it, the drain reads that company just before it writes the email, unless the row already has an offer or the finder's `productResearch` is off. The drain's read has its own $1 cap per row and does not count toward `maxCostUsd`. Prices are on the [pricing page](https://docs.oneshotagent.com/pricing).

Set `requireCompanyResearch: true` in the workspace's `config.json` to never write a first email about a company nobody has read. The drain then sends such a row back to pending as `company-unread`, and Regenerate says so instead of drafting. So does a row that carries an offer but no research: Regenerate reads the company and writes the offer again. A row whose read is still running stays approved for the next drain.

| Research      | What it adds                                                              | Turn off with                |
| ------------- | ------------------------------------------------------------------------- | ---------------------------- |
| Product       | what the company sells, from its own pages and one outside search         | `productResearch: false`     |
| Person        | current role with start date, history, bio, employer facts                | `personResearch: false`      |
| Live LinkedIn | the profile's own Experience section, read through your connected session | `linkedinProfileRead: false` |
| Recent posts  | LinkedIn or X posts, bought when you approve the row                      | `personNewsfeed: false`      |

Person research corrects the row's title and company and keeps the finder's originals. The result is cached for 90 days across workspaces, so a person is bought once. The person gate runs again on the researched role. A pending row that now fails is rejected with its reason. An approved row is never auto-rejected: the send is held and the reason is shown. A verified address at an employer the history says has ended is flagged `email-at-former-employer`; **Send anyway** still works.

When someone holds several current roles (a job plus a board seat or a side project), the one at the company their work email belongs to is the current role. A profile that names another company while the email lands at the row's own company, with no ended role there (a LinkedIn page still saying "Stealth Startup" after a launch), leaves the row's company, title and domain alone. An address that lands at none of the person's current companies holds the send (`email-mismatch`): the row shows the email domain and the companies research found. Fix the address or the company, or choose **Send to this address anyway**, which covers that exact address only. A drain puts a held row back in pending.

A title can name another employer than the company the finder searched ("Controller at Cedar Craft" for someone found at Lumo). The title may be old, or they may have moved, so the row is queued with a note naming both, and its email or LinkedIn invite is held (`title-company-conflict`) even once the row is approved. Choose **They work at this company**, which covers that title at that company only, or reject the row. Research that corrects either clears it too. An acronym, a legal suffix, joined words, a name matching the company's domain, a board seat or a past job is not a conflict, and an unclear case is not held.

### Live LinkedIn reads

Bought research can trail a live profile by months. **Connect LinkedIn** on Setup connects the [account this workspace selects](./linkedin.md#choosing-this-workspaces-account) for messaging and profile reads. Without an explicit selection, a verified hosted browser session can serve as the fallback when the single account cannot read profiles. Several connected accounts with no selection, or a missing, removed or disconnected selection, pause live reads, including browser fallback. Where the page lists a company, the page wins over the bought history.

- Reads show up as profile views from your account.
- They run 15 seconds apart and stop at `linkedinReadsPerDay` (default 95, counted from 00:00 UTC for a connected account). The platform allows about 100 views a day per account; the rest identify reply senders.
- Opening a row in the queue reads it then, unless it was read in the last 30 days. If the read changes the role or company, the offer and draft are rewritten, unless you wrote the offer.
- An hourly sweep reads the rest: approved rows first, then unread pending rows, newest first, then approved rows whose read is 30 days old.
- A login wall marks the session invalid. `doctor` says so and Setup asks you to reconnect.
- A row whose read failed for its own reason waits three days before another try.
- When LinkedIn holds back the Experience section, the rest of the read (name, headline, whether you are connected) is kept and the Experience list is read again on a later pass.

`config linkedin-session` does the same from the terminal. `--no-live` on a backfill skips the reads.

### Backfill

Run in this order, per workspace:

```bash
oneshot-gtm find research-queue --status live                    # pending and approved rows
oneshot-gtm find research-prospects --scope all --refresh        # everyone already contacted
oneshot-gtm find synthesize-angles --refresh --scope active      # follow-ups pick up the new dossier
```

The last two stop at 250 rows a run; pass `--limit` for more. Researched rows are skipped, so a re-run continues where the last one stopped. `--dry-run` prints counts and an estimate. `--max-cost-usd` bounds a run. `--refresh` re-derives researched rows from research already bought; the shared cache answers it for free. Add `--rebuy` to buy research and posts again. `--cache-only --refresh` never bills; it reuses a cached live LinkedIn read, and `research-queue` leaves alone a row whose live read has left the cache. `find research-products` backfills product research and stops at 5 USD unless you pass `--no-cost-limit`. `find rejudge-offers` re-runs the offer relevance judge on the offers already stored on unsent rows and writes no new offers. A row whose active offer still fails while another passes switches to that one and is listed for a redraft. `--dry-run` prints what would change. `--rewrite-all-weak` writes new offers instead for unsent rows and active sequences whose every offer is weak (never your own or one you approved), reading the firm's research first where it is missing, and prints the cost as it goes; `--dry-run` lists them without a model or research call. `--list-excluded` judges each active sequence's offer against `offerExclusions` and lists the excluded ones, changing nothing. `--sequences` takes every active sequence whose own offer was written under an older offer prompt, brief or `offerExclusions`: it judges the stored offers again, keeps the active one or switches to a candidate that passes, and otherwise writes new offers, holding the sequence with no offer when none passes. Each change drops the stored preview. Your own offer, one you approved and one the first email carried are never changed; the last are listed. `--dry-run` prints each sequence's offer before and after and writes nothing. It still makes one judge call per sequence, but writes no new offers.

### People whose footprint is GitHub

Person research usually finds nothing for them. The `github-stars` gate judges on what GitHub publishes: bio, company, site, location, account age, their own recent repos and a profile README. `find rejudge-github` re-runs that decision on live rows without paid research. Pending rejects move to rejected; approved rows move only with `--reject-approved`.

### Rows moved between workspaces

**move →** on a queue row hands the person and their research to another workspace. The edge, ICP verdict and fit line stay behind; they were written for the other product. The receiving workspace derives its own in the background. A row that does not fit stays pending with the reason shown, because you moved it on purpose. `find rederive --id <n>` or `--moved` runs the same step by hand.

## Review order and sending

The pending list sorts `newest` or `ranked`. The toggle is on the page; `queueReviewOrder` in config sets the default. Ranking only orders the list. It decides nothing else.

Ranking scores every title and every event role alike. If your own approvals show a pattern, say founders and CEOs at meetups approve less often than engineers, or hosts less often than guests, set `priorityPriors` per play. Each value is 0-100; a title with no prior scores 50 and a guest 65.

```json
"priorityPriors": {
  "luma-events": { "execTitle": 35, "host": 45 },
  "repo-interest": { "execTitle": 35 }
}
```

`execTitle` covers founder, owner and C-level titles on `luma-events`, `repo-interest` and the local-business rows of `free-pilot`. `host` is `luma-events` only. Rows already queued keep their score until `find score-prospects --refresh`.

Approved rows go out when you press **Batch send…** or run `find drain <play>`. Both respect the [daily spend ceiling](./background-monitoring.md#spend-ceiling) and [mailbox caps](./sending.md#the-rules). A row that has to wait stays approved, and the drain says why. The drain records already accepted emails even without spend headroom. It starts follow-ups only when the accepted draft, queue revision and trigger match and no other workspace has a live sequence with that person. Otherwise the sent row shows that follow-ups need review.

## Finder-specific keys

- `GITHUB_TOKEN`. Without it the GitHub finders share 60 requests an hour per IP and halt on a `403`. A classic token with no scopes is enough.
- `x-reposters`. Four OAuth1 values for the X API, or `XDATAAPI_KEY` for the xdataapi.io engine (key at xdataapi.io/dashboard). Pick one on Setup or with `config x-engine`. The `twitterapiio` engine no longer runs: twitterapi.io stopped its API on 2026-12-19.
- `LUMA_SESSION_COOKIE`. Optional; it only adds signed-in guest lists.

`init` never asks for these. Setup and `config keys` store them in the workspace's `.env`.

## Institutional buyers

Set `play: "design-partner-loi"` and `buyerType` (`enterprise`, `government` or `hardware`) on a trigger. Its rows then go to the design-partner play: the first email opens with an offer specific to their firm, the second gives one more reason, the last restates it and closes. It works on the `hiring-signal`, `job-change`, `post-funding-auto`, `podcast-guest`, `local-business` and `list-page` finders. Dedupe covers both plays, so switching never lets the same person through twice.

## List pages

`list-page` turns any public list of companies into a source. Each entry in `sources` is `{url, signal}` or [`{companies, signal}`](#companies-you-list-yourself), where `signal` says what being on the list means, for example `runs Backstage`. It routes only to `design-partner-loi`, so it needs `play`, `buyerType` and `yourEdge`.

- A GitHub file, a raw link or a data file is fetched free. Any other page costs one web read. An unchanged list costs nothing to read again.
- Companies are worked `limit` per run, one from each list in turn.
- Set `jobTitles`, most wanted first, to pick the owner by title. A title matches only when it carries every word of a wanted title: `VP of AI` matches `Vice President, Artificial Intelligence`; `CTO` does not match `Director`. A company with no match is left for 30 days, then tried again.
- The people search at each company is priced per row asked, found or not. It asks for `peopleSearchLimit` rows (1 to 25, default 10). Across 1,520 company searches in November, the first matching person was always within the first 10 rows, and in 941 of 943 within the first 5.
- Before that search, one row is asked for. Most companies on a list aren't in the people database (59% of 824 company searches came back empty on 2026-11-16), so a company with no one there costs that one row. Its [team pages](#website-team-pages) are then read (up to three web reads); if they name no one with a wanted title, the company is left alone for 30 days like a title miss. A read cut short by the cap or a failure is not remembered.
- With `jobTitles` set, a company whose match has no email that can be found or delivered to, or is someone already being worked, is also left for 30 days. A platform error is not remembered.
- Without `jobTitles` the pick is any senior title, which at a large company can be PR or recruiting.
- When the people search finds no one, the company's [team pages](#website-team-pages) are read for a wanted title.
- People the page names are kept as context and never emailed.

### More than one kind of buyer

One list often holds two kinds of firm that need a different person and a different offer. Add them under Audiences on the Setup page, or as `audiences` in the workspace config, and each company goes to the first one whose `firm` rule it meets.

```json
{
  "audiences": [
    {
      "id": "no-finance-team",
      "name": "No finance team",
      "who": "Owners of small manufacturers who do the books themselves",
      "jobTitles": ["Owner", "Managing Director"],
      "firm": { "without": ["Finance Manager", "Controller"] },
      "offerId": "overdue-invoices"
    },
    {
      "id": "finance-team",
      "name": "Has a finance team",
      "who": "Finance leads at manufacturers with their own finance team",
      "jobTitles": ["CFO", "Finance Director"],
      "firm": { "with": ["Finance Manager", "Controller"] },
      "angles": "For a finance lead whose team chases by hand: the chasing takes the week",
      "offerId": "disputed-invoices",
      "share": 2
    }
  ]
}
```

- `who` is read wherever the ICP would be, for people in that audience only.
- `firm` takes `with` or `without`, up to four titles. One people search at the company, one row, answers it. An audience with no `firm` takes every company that reaches it, so put it last.
- `without` means no one was found. The people search misses some, so the row says the firm is unconfirmed.
- A company that meets no rule is skipped and left for 30 days. After a failed search it is tried again on the next run.
- `jobTitles`, `angles` and `offerId` replace the finder's titles, its `yourEdge` and the workspace's list of named offers. Leave one out and the audience uses the workspace's.
- `share` splits the day's [first messages](./sending.md#sharing-the-day-between-audiences).
- A company is worked under one audience at a time. Only one rejected there can be found again for another.

A pending row shows its audience and what placed the company there. You can change it on the row; its offer and draft are dropped, because they were written for the old one. Measure counts companies, emails, replies and calls per audience. A person counts once, by the label of their latest own reply; automatic replies and unsubscribes are left out.

Other finders don't sort by audience yet. Their rows use the workspace's own ICP and offers.

### Companies you list yourself

A source can name its companies instead of a page: `{companies, signal}` with no `url`. Each company needs a `name` and a `domain`; `https://`, `www.` and any path are stripped. Nothing is fetched, extracted or verified, since you wrote the list. A company's own `signal` replaces the source's on its row. Everything after that is the same as for a page: the people search at the domain, `jobTitles`, dedupe and `limit`.

```json
{
  "sources": [
    {
      "signal": "named target account",
      "companies": [
        { "name": "Alpha", "domain": "alpha.example" },
        { "name": "Beta", "domain": "https://www.beta.example", "signal": "renewing this quarter" }
      ]
    }
  ]
}
```

Saving a source with both `url` and `companies`, or a company without a name or a domain, is refused with the entry named.

### A list someone else compiled

An `ADOPTERS` file is a company vouching for itself. A blog roundup is someone else saying so. Give that source `verify: {names, via}` and each company's own evidence is checked before any paid contact step.

- `via: ["subprocessors"]`, the default, is for hosted vendors that touch customer data. The company's subprocessor list is fetched from the usual paths. A list that names the vendor confirms it. A real list without the vendor drops the company.
- `via: ["mentions"]` is for self-hosted tools, which never appear on a subprocessor list. The company's site and job posts are searched. This check can only confirm.
- No evidence either way keeps the row, marked unconfirmed. The draft is told not to state an unconfirmed signal as fact.

## Expired and incomplete rows

Expired is a status, not a deletion. You can approve an expired row again; check that its signal still holds. A prospect who already replied cannot be re-approved for cold outreach.

Approving a row the gate rejected early does not give it an email. For approved `github-stars` rows without one, **Find missing emails** on the Run page resumes the lookup and verifies the result. It may bill, and it never sends. A found or missing address is reused for 30 days and a verification for 14, from any workspace ([paid lookups](./workspaces.md#paid-lookups)).

## Community buying requests

`community-buyer-threads` finds Reddit and Hacker News posts asking for what you sell. Set `keywords`, `competitors` or both, up to 20 terms. Defaults: both platforms, the last 7 days, 25 rows, every six hours.

Relevant and uncertain threads wait for review; unrelated ones are saved as rejected. No email lookup is needed. Approve a row, then generate its draft or run `find drain community-reply`. Drafts use your product brief and say you are affiliated.

Nothing posts for you. **Open thread**, **Copy reply**, post it yourself, then **Mark posted**.
