# Sending and deliverability

A cap you can talk past is not a cap. A new sender starts at 10 a day, earns 10 more each week, and stops at 50. Once the day's quota is used no more cold email leaves, first emails and follow-ups alike; the step stays due until midnight.

Mail leaves through a pool of sender identities: OneShot sending domains, your own Gmail or Workspace accounts, and Smartlead-hosted mailboxes, in any mix.

## Adding identities

- **OneShot domain and mailbox.** Setup, or `identities add`. Pick an active address on a provisioned domain, or review and buy domain/address setup separately. Setup never sends an email. `domains list`, `pause` and `resume` manage them.
- **Gmail or Workspace.** `gmail auth`, a one-time OAuth, or **Connect Gmail account** in Setup. Enable the Gmail API on your Google Cloud client. A Desktop client supports the CLI and loopback Setup; Setup from another machine needs a Web application client. With Web-client credentials, host connections also need registered loopback redirect URIs, as described below.
- **Smartlead.** `smartlead connect`, or Setup. Smartlead warms and hosts the mailbox. New mailboxes start on direct SMTP when credentials resolve, otherwise on the Smartlead API. An existing SMTP sender never falls back to the API. `doctor` names every mailbox still on the API and the command that switches it: `identities send-via <id> smtp`.

`identities test-send <id> --to you@example.com --dry-run` shows what a test would send.

## Connecting Gmail from another machine

First configure [member access and an allowed HTTPS host](./members.md). Open that workspace's Setup page from the other machine. Under Email, copy the exact redirect URI shown: `<origin>/api/gmail/auth/callback`. The scheme, hostname, port and path must all match.

1. In Google Cloud, enable the Gmail API and create an OAuth client of type **Web application**.
2. Add the copied URI to that client's **Authorized redirect URIs**. Each workspace port needs its own URI.
3. In Setup → Credentials, save `GMAIL_CLIENT_ID` and `GMAIL_CLIENT_SECRET` from that same Web client.
4. Choose **Connect Gmail account** and sign in as the mailbox to connect.

For `redirect_uri_mismatch` or an error saying the redirect must use loopback, register the exact URI and replace both credentials with the Web client's values, then retry. A Desktop client cannot use the remote hostname. Google can show this error without calling the app back; return to Setup yourself in that case. Callback errors that reach Setup explain the same fix.

The workspace stores one `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` pair. After switching it to the Web client, loopback Setup uses that client too, and `gmail auth` defaults to those credentials. Register each loopback redirect you use on the same Web client's **Authorized redirect URIs**:

- **Setup:** `<origin>/api/gmail/auth/callback`, with the exact scheme, loopback hostname (`localhost`, `127.0.0.1` or `[::1]`) and workspace port you open in the browser.
- **`gmail auth`:** `http://127.0.0.1:<port>`, where the callback server chooses an ephemeral port on each run. Use the decoded `redirect_uri` from the consent URL printed by that run; register it and reopen that URL while the command is still waiting. This can fail: [Google says redirect URI changes can take five minutes to a few hours to apply](https://support.google.com/cloud/answer/15549257?hl=en), but the CLI stops waiting after five minutes. Retrying may choose a different port, so the previous registration may not help. If registration has not taken effect before the command times out, use loopback Setup on the host machine instead: register its exact callback URI as above, wait for the change to propagate, then choose **Connect Gmail account**. Its stable workspace port lets you retry with the same registered URI.

Without these registrations, Google rejects the Web client's loopback redirect. Switching a workspace to Web-client credentials does not migrate previously connected mailboxes: reconnect them using that client.

## The rules

- **One sender per person.** Every email to a prospect comes from the identity that sent the first one, across plays and steps.
- **Ramp.** 10 a day, plus 10 a week, to 50. Editable per identity on Setup. Mailboxes on one OneShot domain share one ramp within a workspace, because reputation belongs to the domain. Two workspaces on the same domain each count their own, so give each workspace its own domain. Gmail and Smartlead mailboxes ramp per account, and a Smartlead mailbox never exceeds its own Smartlead limit.
- **Defer, never exceed.** Capacity is reserved before a send starts, so two sends at once cannot both take the last slot. A send whose outcome is unknown still counts toward the cap. At the cap, steps stay due and rows stay approved. First emails and follow-ups share the cap, and whichever is sent first uses it. A follow-up counts toward its own mailbox's cap and never moves to another mailbox: Cadences shows it as held at today's cap.
- **Cap 0 pauses a mailbox.** Set an identity's daily cap to 0 to stop cold email from it, for example while its domain is on a blocklist. New people go to other mailboxes. An email already being sent when you save the cap still finishes. Its follow-ups are held, not failed or stopped, and are not counted as overdue. They keep their sender and draft, and go again once you raise the cap. Replies you write to people who answered still go from it, so a reply-only mailbox works at cap 0.
- **One person, one product at a time.** A workspace does not first-touch someone another [workspace](./workspaces.md) emailed in the last 7 days. The draft is flagged `contacted-elsewhere`. Cadences shows the step as held and a batch skips it. You can override on a single manual send.
- **Drafts follow your setup.** A stored draft (a queue draft or a follow-up preview) is sent word for word, so each is stamped with the setup it was written under: voice card and its overrides, learned preferences, admission, credentials, cohort, product one-liner, brief and terms, offer exclusions, whether the play makes an offer, the signature, and the drafting and offer prompt versions. Change any of them and the drafts written before read **stale**, and so does every draft written before the stamp existed. Cadences and Queue show the badge. A batch send skips a stale row, and Send next or Send asks you to confirm. Regenerate or re-preview to clear it. When a LinkedIn note you reviewed turns stale, the unattended drain drafts it again and holds the new one for your review.
- **Title and company agree.** When a prospect's stored title names another employer than their company, a follow-up preview is flagged `title-company-conflict`. The unattended runner and a batch skip it; **Send next** names both and asks you to confirm, for that step and that title and company only. The prospect's own title and company are judged, so correcting the queue row after its first email does not clear this. If you [confirmed where they work](./finders.md#research) on the queue row, its follow-ups are not held.
- **No duplicates.** Each campaign send, except through the Smartlead API, carries a key for what it is (workspace, play, recipient, step), not its text. An email confirmed sent is never sent again. One whose outcome is unknown is not resent while it is unresolved. It is retried with the recorded content only if Sent still does not show it 10 minutes after the attempt. SMTP retries reuse the recorded Message-ID; Gmail retries send a new message with a new Message-ID. Where Sent cannot tell, it is flagged for you and not resent.

`sends check --since 7d` lists every keyed send and what the Sent folder showed. Sends through the Smartlead API carry no key, so their copies in Sent are counted and a send that appears twice, or not at all, is flagged.

**A Gmail send cut off at the deadline (#905).** Every Gmail API request has a 30-second deadline covering the whole exchange, headers and body alike, so a hung send is given up on this side long before the five-minute stale-claim demotion and its row is persisted as `failed` or `uncertain` while the claim is still fresh, instead of a `pending` claim ageing into the demotion. The local abort does not end a request Google already received; the persisted row is what the confirm sweep reconciles. What the deadline means for the row depends on where it hit:

- A deadline before the send itself (the profile lookup) is a definite failure: nothing went out, the row is `failed` and may be retried at once.
- A deadline on `/messages/send` is an unknown outcome, not a failure. The request may have reached Google before the abort. The row is `uncertain`, a retry under the same key is refused, and the confirm sweep reconciles it against Sent: a copy there means Google accepted the message, so the row is confirmed and later attempts reuse that result instead of sending again. Only a send the sweep still finds missing after the settle window (`UNCERTAIN_SETTLE_MS`, 10 minutes from the attempt) is settled `failed`, and a retry then resends the recorded content unchanged.

The abort bounds how long this side waits and asks Google to stop; it does not prove Google never processed a request that had already arrived, and a Sent search that finds nothing within a finite window is the policy's evidence of "not sent", not a proof of cancellation. The design accepts that residual window rather than retrying on the deadline alone, which could send a second message under a different Message-ID after a delivered one.

Gmail replies go through the same claim. A reply sent without a request ID is keyed by its text and the message it answers, so the same text in answer to two emails is two replies. The Sent check confirms a reply from a copy to the same recipient with the same subject whose In-Reply-To names the same message. A copy with the subject but no In-Reply-To neither confirms the reply nor lets it be resent: it is flagged for you. When several sends to one person within half an hour match the same way, each is confirmed only if Sent holds a copy for every one of them; otherwise they are flagged for you and not resent. A retry goes to the recipient the first attempt was claimed for, and after an unknown outcome it also stays in the first attempt's thread. The token refresh before a send has the same 30-second deadline, and since nothing was sent, a refresh cut off there is a definite failure.

## Sharing the day between audiences

With [audiences](./finders.md#more-than-one-kind-of-buyer) set, a drain takes the next approved row from the audience furthest below its `share` of the day's first messages, oldest first within it ([countries put first](./linkedin.md#countries) go ahead for LinkedIn requests). `share` is a weight and defaults to 1: with weights of 1 and 2, the second gets two of every three.

An audience with nothing approved leaves its places to the others. Rows in no audience count together as one group of weight 1. A row a drain picked up but could not send still counts for up to 15 minutes, so the split is close rather than exact. Follow-ups are not shared out: they go when they are due, and they use the same mailbox caps.

## Replies

The inbox poll reads the OneShot inbox, every authorised Gmail account and every Smartlead mailbox. A reply stops the cadence whichever identity sent. A reply delayed by an outage is picked up later, not lost, and one you already archived still counts.

Every inbound is classified. Out-of-office notices, dead-mailbox notices and unsubscribes are recorded and never count as replies. The last two suppress the address for good.

An automatic reply is also read for what it says. Rules handle the clear cases; anything they cannot settle goes to one extraction on the workspace's model, which is skipped when no LLM is configured.

- **Left the company** (left, retired, moved on, mailbox closed): the sequence stops as bounced and the address is suppressed. If the reply names someone at the same company domain who is not already a prospect or queued, they are queued on the same play as a pending row for you to review. It is never approved for you.
- **Out of office**: the next step waits until the return date plus 2 days, or 7 days when no date is given. The due time only moves later. Cadences shows "away until Nov 9". A batch send skips the row, and Send next asks you to confirm.
- **Anything else** (ticket receipts, "thanks for your email"): nothing changes.

Set these in the workspace's `config.json`; every key is optional:

```json
"autoReply": { "oooBufferDays": 2, "undatedDelayDays": 7, "queueSuccessor": true, "stopOnBlock": true }
```

`cadence reclassify-auto --since 14d` reads the stored automatic replies and policy blocks of the window again and prints what it would do for each. Add `--write` to do it. It never sends.

A human reply gets one label: `interested`, `question`, `partnership`, `meeting`, `intro`, `not_now`, `objection`, `complaint`, `not_interested`, `wrong_person`, `unsubscribe`, `pitch_back`, `auto_reply` or `other`. Only `unsubscribe` opts the contact out. The label shapes the drafted answer. **Reply labels** on Setup can route labelling to a classifier that also stores a confidence and marks a weak label "check label". `intel backfill-intent` labels older replies; it writes labels and never sends.

Answering from Replies sends from the mailbox that received the message and threads correctly. Drafts are grounded: a known prospect's stored research, an unknown sender's site, and links only from your product brief. A reply whose outcome is unknown is checked against Sent and never resent on its own.

A LinkedIn reply that only says hello back ("Definitely", "happy to connect", an emoji, or a reaction such as "Ada reacted 👍") gets curious options instead. There is nothing to answer, so each option asks one short question about what they are focused on now, from a different fact on file: their current role and company, the topic of one of their posts, or their company from the stored research. Posts come from the latest capture stored for their profile (usually the one bought on approval), however old; the prompt carries its date, so a post is called recent only when it is. Someone with no capture stored at all gets one recent-posts read bought before their first draft, once, under the daily spend limit. With nothing on file, the question is a plain "what are you focused on right now?" in your voice. These options never describe the product, name it, make the offer, or carry a link; an option that does is flagged and rewritten once. A message counts as a hello when everything they sent since your last message is a reaction or at most eight words with no question, link, address or number, it does not answer a question you asked, it is early in the conversation, and its label is `interested`, `other` or none. The model can still answer it normally when it does ask for something. Options drafted for such a message before curious options existed count as out of date, so they are drafted again like any stale set, unless you edited them.

Reply options are saved when they finish, so closing the conversation while they are drafted loses nothing. They never replace options you edited or cleared, or anything saved while they were drafted: those new options wait behind **Use new suggestions**. A single email draft you already wrote stays the first option.

While the dashboard runs, it drafts options in the background for conversations that newly need a reply, so Replies usually opens with them ready. It drafts up to 3 conversations every 5 minutes, one at a time, newest reply first, and only replies from the last 14 days. It skips archived and snoozed conversations, a reply still being sent, and a conversation you are drafting; opening one it is drafting waits for that draft. Email linked to no prospect is not drafted in the background; its options are drafted when you open it. A LinkedIn conversation not assigned to a prospect is drafted only by the workspace its account belongs to, and only once. A how-it-works question in a LinkedIn conversation is sent to your connected repo for an answer only when you open the conversation. Each draft is one model call (two when a repair is needed) under the daily spend limit, as when you open the conversation. A failed draft is tried again after 6 hours. To draft only when you open a conversation, set this in the workspace's `config.json`:

```json
"replyPredraft": false
```

LinkedIn replies stop email cadences too; see [LinkedIn](./linkedin.md).

## Do-not-contact list

List the companies a workspace must never reach in its `config.json`, by domain, by name, or both:

```json
"doNotContact": { "domains": ["example.com"], "companies": ["Example Group"] }
```

- A domain matches addresses and websites on it and on its subdomains.
- A name matches whether or not the legal form or a place is added: "Example Group" blocks "Example Group, LLC" and "Example Group of Springfield", but not "Example Family Group".
- Anyone who matches is found but never queued for review. The row is rejected and shows why.
- Every email send and LinkedIn invite to them is refused.
- Before a cadence's next step, the cadence stops as do-not-contact on any channel. A pending invite is withdrawn.
- Replies you write from Replies still go.

An edit applies on the next send without a restart. `find do-not-contact` applies a new entry to people already found: it rejects their unsent prospects and stops their active cadences. `--dry-run` lists the matches and changes nothing.

## Smartlead inboxes

While a workspace's dashboard runs, it syncs each Smartlead mailbox about once a minute. Smartlead keeps doing warm-up. **Replies** shows connection status, last sync and import progress. The first import covers 30 days.

- If Smartlead stops providing passwords for a direct SMTP sender, sync marks it **credentials missing**. It contributes no daily capacity. New prospects rotate to available senders. With none available, the drain leaves rows needing a new sender approved without drafting. A pinned retry keeps its sender, and needs working credentials and room under that mailbox's cap. Follow-ups stay due and name the missing mailbox in Cadences rather than switching senders.
- Click **credentials missing** in the status bar to open the first affected mailbox, or open **Replies → Connections & reply preferences → Email** and choose **Connect mailbox**. Check both suggested hosts and ports against your mailbox provider's settings. Enter the IMAP app password and either enter a separate SMTP password or leave it blank to reuse the IMAP password. Confirm the destinations and password choice before **Verify and connect**: testing sends credentials to both servers. Both connections are verified before saving in the workspace's `mailbox-connections.json`, mode 600. Sync returns the mailbox to rotation when credentials resolve.
- Mail that matches no prospect sits under **No match**, where you can attach it to one.
- Read, archive and draft state belong to the workspace. They do not change the mailbox.
- Removing an identity stops its sync and keeps its conversations.

## Phone numbers

Queue can look up a prospect's direct phone number. Each lookup is a paid call (see the [pricing page](https://docs.oneshotagent.com/pricing)), and a number is not guaranteed.

- **One row.** **Find phone** in an approved or sent row's case. The lookup runs in the background and can take a few minutes; the number shows with the row's identity when it lands.
- **Every approved row.** **Find phones** on the approved list looks up each approved row without a number, after you confirm the count.
- **On approval.** `"phoneOnApprove": true` in the workspace's `config.json`, or the toggle under Setup → Queue & time zone, looks up a number for each row you approve. Off by default. It stops at the daily spend ceiling.

With `calls.firstTouch` set to `call`, an unsent email row that gets a number this way becomes [a first call](./calls.md#a-call-as-the-first-touch) instead of an intro email.

A row needs a LinkedIn URL; lookups without one fail, so they are not bought. A lookup that finds no number is kept for 30 days. One the provider could not answer is not kept, and **Find phone** asks again. A number is kept only when the profile it came with is the same person; otherwise the row says it matched another person. A number found after the row was sent also fills the prospect's phone.

## Deliverability

- **Bounces.** Read from connected Gmail mailboxes every 30 minutes. A hard bounce stops the cadence and suppresses the address. A policy block (`5.7.x`) stops the cadence too, since the next step would be refused the same way, but does not suppress the address: it is a verdict on the message, not the mailbox. `autoReply.stopOnBlock: false` keeps blocked cadences running. `doctor` warns above 2% per identity and fails above 5%, once an identity has 20 sends.
- **Inbox placement.** `gmail placement` sends one real message between two of your mailboxes and reports where it landed, with the SPF, DKIM and DMARC verdicts. Run it by hand and rarely; repeated canaries train the receiving filter.

### OneShot domain and address setup

In Setup → Email, choose a domain, mode, and 1–10 comma-separated address local parts. Review the quoted total, billing terms and expiry, then explicitly confirm the purchase. A purchase is immediate and separate from saving configuration. Wait for an active address before adding it as a sender; refresh domain status while provisioning is pending.

Relay is the default for new domains: addresses have no hosted inbox and are not warmed. Hosted mailbox addresses warm individually. Existing domains keep their mode. A blank sender mailbox uses the domain's main address; existing explicitly configured mailboxes remain explicit and must be provisioned.

The CLI exposes the same flow. Replace `REVIEWED_QUOTE_ID` with the quote ID whose terms you accepted:

```sh
oneshot-gtm domains quote example.com --mode relay --addresses agent,sales --json
oneshot-gtm domains buy example.com --quote-id REVIEWED_QUOTE_ID --json
oneshot-gtm domains list
oneshot-gtm identities add
```

For an existing domain, the quote prices additional addresses. An expired quote must be requested and reviewed again. Setup-required or setup-pending responses do not count as sent emails or advance a cadence.

### Unresolved payments

An ambiguous settlement does not mean a lookup found nothing. Payment status and execution status must be reconciled separately: only confirmed non-execution establishes that the operation did not run. A landed payment is credited to the wallet when OneShot confirms the call did not run.

GTM retains a payment hold across processes and restarts, including when a process dies during a guarded call. Accepted jobs that time out or lose their polling connection also stay held, with their request ID retained; they may already have executed. Request deadlines with unknown acceptance retain the submission key when available. An unclassified transport or response-parsing failure also retains the hold because the paid submission may have executed. Explicit SDK refusals and terminal job failures can release it. The held operation is never retried automatically.

An error reply from OneShot is read before anything is held:

- **The job failed.** The reply carries a `request_id` and `status: "failed"` (a page read that answers 502 after its provider gave up, for example). The call ran and failed, so the claim is released with no receipt, and the reply is kept as its note in `payment_resolutions`. OneShot returns a settled charge for a failed job as account credit in its nightly refund sweep. The event log records `payment.refund_pending` with the request and receipt IDs. If the note cannot be written, the claim is kept with its request ID and the call reports a held payment.
- **Refused before payment.** The replay-protection store was down (`proof_store_unavailable`), payment verification could not reach the facilitator (`payment_processing_unavailable`), or a request with the same key was still in flight (`request_in_flight`, HTTP 409). Nothing ran and nothing was charged, so the claim is released the same way. The event log records `payment.refused`. A JSON reply with no error code is read the same way when its message states, in OneShot's words, "Nothing was run or charged" or "no payment has been taken". A plain-text or HTML page never releases a hold.
- **Anything else holds.** No reply at all, a dropped connection, a proxy error page, `settlement_ambiguous`, `payment_already_used`, and `admission_unavailable` (OneShot answers that one with `acceptance: "unknown"`) keep the hold, with the submission key when the reply names one. A reply read while polling an accepted job describes the poll, not the job, so the job stays held.

Use `oneshot-gtm payments list --json` to inspect the operation and its identifiers. The `workspace` is a display name; `ledger_identity` keeps budget attribution stable when the workspace is removed from the registry or reopened by path. A hold that shows an `amount_usd` counts at that estimate against its originating ledger's [daily spend ceiling](./background-monitoring.md#spend-ceiling) until a matching receipt posts or it is resolved. A successful lookup whose receipt has no usable cost also keeps its estimate and hold until the confirmed cost is recorded. Confirm the execution outcome with OneShot before releasing the hold: a payment credit alone does not make retrying safe. If the operation completed, reconcile that result locally instead of repeating it. Reconciliation notes are stored atomically with the hold resolution in the private shared SQLite database; payment diagnostics contain only the hold key and method, plus, for a released reply, OneShot's request and receipt IDs, the HTTP status and a fixed refusal code. Release for another attempt only after confirming non-execution and reconciling payment. Keep the `key` and `claim_token` from the row you inspected. Resolution rejects a replacement claim even if it has the same key. Replace `HOLD_KEY` and `CLAIM_TOKEN` with those inspected values:

```sh
oneshot-gtm payments resolve HOLD_KEY --claim-token CLAIM_TOKEN --note "OneShot confirmed non-execution and payment credited"
```

Releasing a hold permits a subsequent attempt; it does not itself purchase or send anything.

#### Automatic reconciliation

A guarded call stores its identifiers on the hold as soon as OneShot gives them: the submission key before the request is sent, and the request ID when OneShot accepts the job. A process that dies mid-call still leaves them, unless the write itself failed (logged as `payment.hold_note_failed`). A hold without them is reconciled by hand. The hold also records the play and receipt call type from the call's audit context, and every claim names its workspace ledger (`amount_usd` stays 0 when there is no estimate).

Every 15 minutes the dashboard's scheduler checks up to 5 open holds, one at a time. Holds never checked go first, then the ones checked longest ago. The time of each check is stored on the hold, so a hold that keeps waiting cannot crowd out newer ones, across restarts and separate `payments reconcile --write` runs. A hold with neither a request ID nor a recoverable key is reported as left without a lookup and does not use up the batch. It checks only holds for its own wallet, in its own ledger or with no ledger, that are at least an hour old: a younger claim may still belong to a call in flight. Each check is a read-only lookup. It bypasses the outage breaker, so status reads neither pause nor resume paid calls. `GET /v1/requests/:id` reads a stored request ID. Without one, `GET /v1/submissions/recover` reads the submission key (person profile, email and email-status lookups, email, SMS, voice and browser).

| OneShot says                                                                                                                                                                                                                                                                                                                                                                                       | What happens                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| a lookup completed, settled, cost above 0                                                                                                                                                                                                                                                                                                                                                          | the cost is posted as a receipt in the originating ledger (as `payments record` would), then the hold is resolved |
| a lookup completed, settled, cost 0                                                                                                                                                                                                                                                                                                                                                                | resolved                                                                                                          |
| failed, settlement `failed`, `refunded`, `voided` or `credited`                                                                                                                                                                                                                                                                                                                                    | resolved: the charge did not stand                                                                                |
| failed, settlement still `settled`                                                                                                                                                                                                                                                                                                                                                                 | waits: the refund has not run yet                                                                                 |
| still running, or completed but not yet settled                                                                                                                                                                                                                                                                                                                                                    | waits                                                                                                             |
| a person-lookup submission key OneShot has no submission for, once the call has come back (any outcome, including an ambiguous settlement)                                                                                                                                                                                                                                                         | resolved: it was never admitted (these submissions are kept permanently)                                          |
| no request ID and no key, a key for another endpoint OneShot no longer knows, a request OneShot does not know, a malformed answer, a key miss for a call that never returned (its process may only be suspended), a completed charge on a hold with no ledger, a completed email, SMS, voice call, browser task, build, domain purchase or generic tool call (releasing it would let it run again) | left for you; it stays in `payments list`                                                                         |

A browser task's charge is its `billed_cost`, as for a normal receipt; other calls use `cost`. A hold whose row changed while OneShot was being read is left for the next run. If the original call later completes after all, its receipt joins the reconciled one by request ID, so the charge counts once and gains the provider's receipt. Each resolution stores its note, the evidence above, with the hold in `payment_resolutions`. Every decision is logged as `payment.reconcile` (`key`, `method`, `action`, `code`, `requestId`, `applied`), and a lookup error as `payment.reconcile_failed`. The next hold is still checked.

Run the same check by hand. It is a dry run unless you pass `--write`:

```sh
oneshot-gtm payments reconcile            # what each hold would get, nothing changed
oneshot-gtm payments reconcile --write    # record and release as above
```

`--limit` sets how many holds are looked up (default 25), and `--json` prints the decisions. A dry run stores nothing, not even the check time, so repeating it shows the same holds.

Direct following-list and newsfeed lookups keep their estimated charge held until a receipt with a usable cost is stored. A failed receipt write or a response without cost leaves the estimate counted and the purchase held for reconciliation, just as it does inside a finder.

For a confirmed charge with no local receipt or a receipt whose cost is missing, select the originating workspace and post the provider's confirmed amount before resolving the hold:

```sh
oneshot-gtm --workspace acme payments record HOLD_KEY --claim-token CLAIM_TOKEN --request-id REQUEST_ID --cost-usd 0.07 --play influencer --call-type research.newsfeed --note "Provider confirmed completed post lookup"
oneshot-gtm payments resolve HOLD_KEY --claim-token CLAIM_TOKEN --note "Confirmed charge recorded in the originating ledger"
```

`payments record` writes a receipt counted in today's posted spend and links it to the inspected claim, replacing its estimate. If the matching receipt has no cost, it fills that receipt with the confirmed amount and reconciliation note, dating the charge today while preserving its provider payload and call metadata. A receipt linked to the claim with no request ID takes the one you pass. A receipt that already has a cost but no claim is linked only when the hold itself recorded that request ID; otherwise the record is refused, because linking it would drop the hold's estimate on the strength of a typed ID. It keeps the hold against replay. Repeating the same record command counts the charge once; a conflicting existing amount or request is refused for inspection. Select the same ledger even if its registration name changed. For a legacy hold without `ledger_identity`, first establish the originating workspace from your provider records, then pass `--confirm-origin`; names alone cannot prove ownership. A receipt retained as a separate file does not count toward the ceiling.

If a purchase is confirmed complete but its hold remains (for example, local cleanup failed), verify the domain/address state with `oneshot-gtm domains list` and record any missing confirmed charge with `payments record`. Resolve `HOLD_KEY` with its inspected `--claim-token` and a note identifying the completed result; this atomically records the reconciliation and clears the hold. Do not replay the completed purchase. Domain purchases share a hold key across quotes, so clearing a reconciled completed purchase permits a later, separately reviewed address purchase for the same domain.

Before enabling paid audience finding on an existing install, stop all older server, scheduler and CLI processes and upgrade them together. Older builds neither attribute payment holds nor include them in admission. Upgrade assigns a stable, distinct `claim_token` to each older hold whose token was empty; inspect `payments list --json` again after upgrading and use the new token. Inspect existing holds before restarting automation: a hold with no ledger identity or estimate cannot be assigned a budget safely from the old record alone. Reconcile those operations with the provider and post confirmed charges with `payments record --confirm-origin` in the originating workspace before resolving their inspected claims. Do not mix builds or roll back with paid automation running; stop it and reconcile outstanding purchases first.

OneShot replies require a persisted `sendRequestId` for each intended reply. The reply composer supplies it and retains it across edits and retries; both the payment hold and SDK idempotency key use that ID rather than editable message text.

### Required-thread retry keys

A required-thread follow-up stays held when OneShot refuses its reply target. A later retry keeps the local semantic send key, but advances the persisted provider-key generation after a definite refusal. Unknown outcomes keep the generation and exact content that were dispatched. An exact resend whose stored headers conflict with the required thread is held instead of changing those headers.

A required-thread follow-up counts as sent only when its transport is on record accepting it: a row that is `submitted` or `confirmed`, or one that reached `not_found` from `submitted`. A row the confirm sweep settled as `not_found` from an unknown outcome was never shown to be accepted. It is not sent again, and it is not a sent step either: no receipt, no sequence event, no contact touch, and the sequence stays on that step with the note "may have gone out and could not be confirmed" until the founder checks the recipient's thread.

A follow-up that need not thread can also reconcile an accepted send row when credentials or capacity are unavailable. Recovery restores the original contact time, not a new hold. Smartlead API sends keep no send row. The worker whose transport accepted a non-threaded send records the sent step even when another worker has since replaced its sending claim; only the advance is left to the current claim. The next pass acknowledges the recorded step without drafting or sending.

A OneShot follow-up records its reply target with the attempt, and an exact resend replies to that recorded target. A row written before targets were recorded has a `Re:` subject and no target. Nothing on it says which email the first attempt answered, and the target the current attempt carries is not proof of it, so its exact resend is held: no request reaches OneShot, and the row keeps its subject, body and provider key. It is never sent to another thread, or as a new email under another key. A Gmail row from before thread ids were stored keeps the `In-Reply-To` it was written with; its resend takes the current attempt's Gmail thread id only when that attempt answers the same `In-Reply-To`, and otherwise goes out on its stored headers alone. Each of these rules reads the stored subject as the one that went out: a `Re:` subject sent without a thread is stored without the prefix.

Platform contract checked for #1110: `/email/quote` is not behind idempotency middleware, while `/email/send` is (`apps/api-service/src/routes/tools/email.ts` in oneshot-agent/one-shot). Send preparation resolves the reply target before dispatch; its `reply_target_not_found` 404 is a terminal response cached by `middleware/idempotency.ts`, not one of its released statuses. `services/x402-idempotency-store.ts` retains completed responses for 24 hours, matching Redis's 86,400-second window. SDK 0.65.0 supplies the caller's key to send, not quote. A send-stage refusal can therefore replay under the old provider key even after the target becomes available.

Legacy OneShot replies with an unknown outcome and no recorded target enter `unresolved`. Repeated retries leave them held without dispatch or a guessed target. `sends check --since 7d` shows their key and reason. If a local accepted-send receipt identifies the same cadence step, resolve it with:

```sh
oneshot-gtm sends resolve SEND_KEY --receipt-id RECEIPT_ID
```

The command validates the receipt's accepted provider result, request ID, sender, recipient, subject, cadence key and attempt time, then links it to the send. Retry the cadence to record its event and advance without sending again. This disposition supports matching cadence receipts; a different receipt, a payment credit, or today's reply target is insufficient. Without that evidence the attempt remains unresolved. The original subject, body and missing target remain unchanged.
