# LinkedIn

LinkedIn forgives little, so nothing here sends on a timer. You send each invite and each message, or you run the batch that does.

OneShot holds the account connection and carries out the actions through its API. No browser automation, no webhook to set up. oneshot-gtm decides who to write to, fills in the text from your [templates](#templates) and stops the cadence when someone answers.

One thing runs unattended, and only while the dashboard server is up (`find watch` does not run it). Every 30 minutes the server records the outcome of sends still pending and checks pending invites:

- **Accepts.** It records them, whatever happened to the cadence since: an invite stays watched after a reply or a stop.
- **Timeout.** It withdraws an invite still pending 21 days after it was sent (`config linkedin-invite-timeout <days>`, `off` for the default). The cadence ends with reason `invite_timeout`, counted on Cadences apart from your stops. A declined invite is not withdrawn; its cadence just ends.
- **Opt-out.** When the person unsubscribes or you stop them as do-not-contact, it withdraws their pending invite on the next check. A plain reply or another stop reason withdraws nothing.

Withdrawing is an action on your LinkedIn account. A failed withdrawal is normally tried again a day later. At the timeout, only the connection that sent the invite can withdraw it. While that connection needs to reconnect or reports an error, the invite stays open and no withdrawal attempts are spent. If OneShot reports a deleted connection or a revoked grant, or the withdrawal fails three times, the cadence ends with `invite_timeout` and timeout retries stop. Withdraw the invite by hand on LinkedIn. A later opt-out still triggers withdrawal if the invite is outstanding. A withdrawn person is never invited again, from any workspace.

**Opt-out after a timeout.** Don't try to stop the ended cadence again. In the workspace that sent the invite, run `oneshot-gtm linkedin invites --status needs_manual_withdraw --json` and check the person's profile and `prospectId`. Run `oneshot-gtm linkedin opt-out <prospect-id>` with that ID. It records do-not-contact across channels in this workspace and stops any live cadences without changing the original `invite_timeout`. The dashboard checks outstanding invites for withdrawal on its next sweep, subject to the daily retry wait.

## Connecting

**Connect LinkedIn** on Setup connects a messaging account. When it can view profiles, the same connection handles [live profile reads](./finders.md#live-linkedin-reads); otherwise Setup offers a browser sign-in. **Replies → Connections & reply preferences → LinkedIn** manages connections afterwards. An account connected from workspace B belongs to B even if workspace A syncs first. Accounts remain in the shared store; their owning workspace supplies the wallet credentials. With [members](./members.md#what-stays-private), an account's conversations are shown only to the member who connected it.

### Choosing this workspace's account

On **Setup → LinkedIn → Send and read profiles as**, choose the connected account this workspace uses. The picker saves `linkedin.accountKey` through Setup. This is the account's shared-store key, not its display name or provider account ID. Two workspaces can select different accounts, or deliberately select the same one.

- With no key and exactly one connected account, that account is used automatically, as before.
- With no key and several connected accounts, invites, cadence LinkedIn messages and live profile reads pause. Setup and `doctor` explain how to choose an account.
- A key whose account is missing, removed or disconnected also pauses those actions. Reconnect it or explicitly choose another connected account. Losing an invite or profile-view permission never switches accounts.
- An explicit selection also prevents profile reads from silently using a browser session instead. Existing cached research remains available.

Clearing the picker restores automatic selection only when exactly one account is connected. Existing pending sends are checked through the account that submitted them; withdrawals still use the account that sent the invite. A cadence does not reuse an earlier invite or conversation from a different selected account.

A new connection asks for `read`, `reply`, `view_profile` and `invite`. An older one adds a missing permission with **Allow profile access** or **Allow connection requests**: you sign in to the same account again and nothing is re-imported.

Conversations are matched to prospects. A human reply stops every live cadence for that person, email included. Auto-responses are recorded and do not count. A reaction LinkedIn stores as a message ("Ada reacted 👍") is a reply like any other.

- **By profile.** A conversation whose other person has a public profile URL, or a provider id a profile read resolved, belongs to the prospect with that profile.
- **By your own send.** Some connections sync people with only a provider id, or with no participants at all. A conversation a cadence recorded sending into on that connection still belongs to that prospect, when exactly one prospect claims it. Their provider id is then remembered as that profile, so their other conversations match too. A profile match or a manual assignment replaces this owner. Message text alone never attributes a conversation: connection notes are shared templates.
- **By the accepted invite.** An accepted connection request's note becomes the first message of a new conversation, and people often answer it there. The invite counts as a send into that conversation. It is found on the connection that sent the invite, never another: the one-to-one conversation with the person a profile read resolved, else the one conversation that opens with this invite's exact note, sent between the invite and a day after its acceptance, with someone of the prospect's name. A conversation whose participants have not synced yet is skipped until they have. Two candidates, or a conversation another prospect owns, has sent into or has an invite leading to (in any workspace, accepted or not), link nothing. OneShot's invitation record carries no conversation id, which is why the inbox is searched. The invitation sweep records the conversation on the invite (`conversationId`, with `conversationVia` `peer` or `note`), and retries until the conversation has synced.
- **Before every step.** A cadence step, LinkedIn or email, first looks in the synced inbox for a human LinkedIn reply from the person since the first LinkedIn step, in the conversations it sent into (an invite's conversation included, recorded or not yet) and in live connections' conversations with the same person. One not recorded yet is recorded, the cadence stops, and nothing is sent. A reply to the invite note therefore stops the first message.

## Connection requests as a first touch

A queue row on the LinkedIn channel gets a connection note from the [templates](#templates), filled in from the same signal an email would use. Keep notes under 200 characters, the limit on a free LinkedIn account; Premium allows 300. Review it on Queue, then **Send** it as reviewed, or include the row in a batch.

- **Daily limit.** OneShot enforces the account's invite limit, 25 per UTC day by default, across every tool that uses the account. At the limit the batch stops and the rows stay approved.
- **Workspace share.** `config linkedin-invites <count>` gives this workspace a share of that limit, so the first workspace to send does not spend the day. Unset (`off`), only the account's limit applies. `0` pauses this workspace's invites; the quota line says "paused". The share never raises the account's limit.
- **What is left.** Queue, Cadences and Setup show it: `LinkedIn invites today: 4 of 12 left · account 9 left`.
- **Withdraw.** **Withdraw invite** on the row, while its invite is pending; otherwise the row says whether it was accepted, withdrawn or ended. Withdrawing ends the person's LinkedIn cadence. It never removes an accepted connection.
- **Switch channel.** An unsent row can move to another channel the person has an address on. Its draft is dropped; Regenerate writes a new one. With calls on, a row that has a phone can also move to **Call**: [a call as the first touch](./calls.md#a-call-as-the-first-touch).

A LinkedIn first touch starts a LinkedIn cadence, never an email one.

| Step             | Due                                       |
| ---------------- | ----------------------------------------- |
| Invite           | when you send it                          |
| First message    | 2 days later, and only once accepted      |
| LinkedIn breakup | 6 days after the first message            |
| Withdrawal       | 21 days after the invite, if not accepted |

Each message appears on Cadences as due. You preview it and send it. Until the invite is accepted the row reads "waiting for acceptance": it is not counted as overdue and can't be selected for a batch. `not connected` and `rate limited` answers leave the step due; they do not fail it. Sending the LinkedIn breakup ends the cadence with status `breakup`.

A LinkedIn reply stops the cadence and is credited to the last LinkedIn message it answers.

**Sending: outcome pending.** OneShot spaces out sends from one account, so a message or invite can still be queued after three minutes. The step then reads "outcome pending", not failed. The 30-minute check records the outcome, and Send checks the same send again instead of sending twice.

**Send after a failure.** When OneShot reports that a message, invite or withdrawal failed, the next Send (or the next day's try) goes out as a new request. A send that may have gone out (outcome pending or unverified) is only checked again under the same request, never resent as a new one. Rate limits differ by how they arrive. An invite answered with HTTP 429 may have gone out: the profile stays held, and the next try resends it under the same request after the invite guard runs again. An invite job that fails with a rate limit sent nothing: the profile is freed and the next try is a new request. Both pause invites for the day.

**A message whose answer was lost.** Before the request, a cadence message or reply records the connection it goes from, whether it is a first message or a reply, where it goes (the profile for a first message, the conversation for a reply), and the submitted text in the same dispatch record. It marks that record immediately before the request leaves. If the answer never arrives, the next try goes out under the same request, from the same connection, as the same kind of send to the same profile or conversation, even after you select another connection or the prospect's profile changes or is removed. OneShot answers with the original instead of sending twice. Retries use the stored text. Both Send and `linkedin reconcile --write` record that text when recovering an accepted send, even if the worker died before saving a pending row and the preview was regenerated. A dispatch an older build recorded before the upgrade has no text tied to its exact request key and still falls back to the pending row or current draft. An upgrade leaves existing text without a recorded request key untrusted, since an older build may have carried it over from a failed attempt. What frees a step is its mark, not the reason a try failed. A try that fails while the record was never marked gives the record up, whatever stopped it: a connection that can no longer send, an account check that failed, or `cadence advance` run for a connection another workspace owns. No request for it ever left, so the next try picks the connection and the destination as a first try does, and a try still held before its request then sends nothing. Once the request may have left, the step stays with its connection. Neither elapsed time nor OneShot answering that it has no such request moves it, because a request can still be on its way. A lost send from before GTM recorded what it sent is neither repeated nor guessed at: the step is skipped with a note, and `oneshot-gtm linkedin reconcile` leaves it alone.

**An older build on the same workspace.** A build from before this record does not mark its request and writes its own connection over the record, so the same message could leave from two connections. Once the current build has opened a workspace, the ledger refuses that build's write before its request leaves: its try fails with `LinkedIn message requires the current oneshot-gtm build: upgrade to send it`, nothing is sent, and the step stays where it is. A later build that keeps this record but not the submitted text is refused the same way when it reserves a request, marks it or gives it up: left to write, it could send its own draft under a request whose stored text is another one. Its try fails with the same message and sends nothing, so the text stored under a request is always the text submitted under it. The same holds after a rollback. Send cadence messages from the current build, and restart the dashboard and any scheduled run on it when you upgrade. A message that build left unanswered before the upgrade is kept as the lost send described above.

**LinkedIn refused this invite.** When LinkedIn refuses an invite (the person can't be invited, `recipient_unavailable`, or OneShot shows the invite was never sent for another refusal), the profile is freed and the row or step carries `linkedin-invite-refused` with LinkedIn's reason. A cadence skips its LinkedIn steps. A rate limit is not a refusal: it carries no such flag and the invite stays due for a later try.

**Already connected.** When a profile read from the last 14 days shows the person as a first-degree connection, no connection request is drafted or sent and no invite is used. The row reads "LinkedIn: already connected"; sending it records the connection, and the first message is due on Cadences at once. The read is checked again at send: if it has aged out or no longer shows a connection, nothing is recorded and the connection request is drafted for review instead. If LinkedIn then answers that you are not connected, the step's next preview is the connection request instead, and the message follows its acceptance.

### The invite guard

Before any invite leaves, the row is checked. A refused row is never sent and never dropped: it returns to pending with the reason as its flag. Fix it and send again.

| Reason                    | Means                                                       |
| ------------------------- | ----------------------------------------------------------- |
| `invalid-profile`         | the URL is not a personal `linkedin.com/in/…` profile       |
| `not-a-person`            | the name is a repo, a handle or a company                   |
| `opted-out`               | they unsubscribed                                           |
| `do-not-contact`          | their company is on the workspace's do-not-contact list     |
| `replied`                 | a human reply exists on any channel                         |
| `cadence-stopped`         | you stopped their cadence                                   |
| `icp-rejected`            | the gate rejected them; an unjudged row passes              |
| `already-invited`         | any workspace invited this profile, or is sending to it now |
| `already-touched`         | the profile is on the suppression list                      |
| `already-in-conversation` | the inbox holds a one-to-one conversation with them         |
| `skipped-country`         | their country is on the workspace's skip list               |
| `guard-unavailable`       | the guard could not read its data, so it refused            |
| `linkedin-invite-refused` | LinkedIn refused the invite and nothing went out            |

### Countries

Set `countries.first` and `countries.skip` on **Setup → Countries** or in `config.json` (both empty by default, leaving invite order and eligibility unchanged):

- **Put first (`countries.first`).** Because only a few LinkedIn connection requests go out each day, people in these countries are sent and ordered first (oldest first within them), then people in other known countries (oldest first), and people whose country is `unknown` last. This applies to LinkedIn first-touch drains, LinkedIn connection requests on Cadences (list, batch preview and batch send) and `linkedin continue-cadences`; running email follow-ups keep their normal due-date order.
- **Skip (`countries.skip`).** The invite guard refuses connection requests to people in skipped countries (`skipped-country`). Unknown is never skipped, and sequences already running continue.

### Before you turn on LinkedIn steps

If the account has sent connection requests from another tool or another workspace, tell oneshot-gtm first. The guard sees conversations. It cannot see a profile that was invited and has not answered. Two imports close that gap. Neither sends anything, and running one twice changes nothing.

```bash
oneshot-gtm linkedin import-touched invited.csv [--source <label>] [--dry-run] [--verbose]
oneshot-gtm linkedin import-touched --from-ledgers [--dry-run]
```

The file is a CSV with a `profile_url`, `linkedin_url` or `url` column, or a JSON array of URLs. `--from-ledgers` copies the invites every other workspace on this machine has recorded. **Already contacted on LinkedIn** on the Setup card takes the same file.

`oneshot-gtm linkedin reattribute [--write]` first links each accepted invite with no conversation recorded to the conversation its note opened, as above. It then records replies in conversations no profile matched but a cadence sent into, including a removed connection's. It lists each invite it links and each prospect whose reply would be recorded and how many cadences that stops; `--write` records them, once. It sends nothing.

`oneshot-gtm linkedin reconcile [--write]` checks sends that were marked failed while OneShot was still sending them, and invites LinkedIn never sent. It reads OneShot's records and prints what it would record; `--write` records it. It sends nothing.

## Rolling back send-based reply attribution

After this version has synced or run `linkedin reattribute --write`, a binary-only downgrade is unsafe. The shared inbox contains provisional identities (`identities.data.fromSend`) and owners (`conversations.data.owner.sent`); an older reader may treat them as verified. Reply event aliases also preserve identity across reconnects. Prefer a rollback build that retains these readers and alias-aware delivery, even if it disables new attribution.

If returning to an older reader is necessary:

1. Stop every GTM server, sweep, cadence runner and CLI writer using the shared inbox, across all workspaces. Keep outbound sends stopped throughout recovery.
2. Back up the shared `linkedin-inbox.sqlite` and every workspace's `ledger.sqlite` (registered, the default home, and any home used through `ONESHOT_GTM_HOME`) using SQLite's backup API, with writers stopped. Retain the current binary and backups together. Inventory provisional identities and owners before changing them.
3. In a transaction on the shared inbox, remove only provisional evidence:

   ```sql
   BEGIN IMMEDIATE;
   DELETE FROM identities WHERE json_extract(data, '$.fromSend') = 1;
   UPDATE conversations SET data = json_set(data, '$.owner', json('null'))
   WHERE json_extract(data, '$.owner.sent') = 1;
   COMMIT;
   ```

   Confirm both provisional counts are zero. Verified profile identities and manual or carried owners must remain. Keep messages, assignments, delivery markers, event aliases and reply events; they are audit evidence, not provisional identity claims.

   An older reader also treats an invite's linked conversation as a send into it. Remove only those links from every ledger the invitation sweep or `linkedin reattribute --write` may have written. That means the default home, each registered workspace, and any home selected with `ONESHOT_GTM_HOME`. Real sends never carry `conversationVia`:

   ```sql
   BEGIN IMMEDIATE;
   UPDATE sequence_events
      SET metadata_json = json_remove(metadata_json, '$.conversationId', '$.conversationVia', '$.conversationLinkedAt')
    WHERE json_valid(metadata_json) AND json_extract(metadata_json, '$.conversationVia') IS NOT NULL;
   COMMIT;
   ```

4. Review the saved owners against each workspace's reply events and stopped cadences. Removing an owner does not undo a reply or reopen a cadence. Keep real replies and opt-outs suppressed; correct any misattribution explicitly. Never bulk-reopen cadences or delete events to make a downgrade appear clean.
5. Before any inbox delivery resumes, the rollback build must retain alias-aware event lookup (`messageEventIds` in `deliverWithHandles`), or reconcile every retained alias against the ledger with a separately verified migration. Otherwise an old reader can duplicate a reply after reconnecting. Test the rollback against copies of the backed-up databases, including a reconnected chat, an existing reply and a manual owner. Resume writers and sending only after those checks pass.

Do not drop or reset the inbox to roll back. Restoring an old ledger snapshot after live sends can lose idempotency records and is not a substitute for this procedure.

## Continuing an email cadence on LinkedIn

Set `linkedinContinuation: true` for the workspace or on one trigger; the trigger wins. For `multiplier` it is on unless the workspace or the trigger sets it to `false`. An email cadence that ends without a reply then carries on three days later:

- an invite. Its note knows the person was already emailed only when `linkedin.writer` is `"model"`; the default templates don't say so,
- a first message once they accept, no sooner than two days after the invite,
- the LinkedIn breakup, after which the cadence ends with status `breakup`.

Someone a recent profile read shows as a connection gets no request: the invite step's preview reads "Already connected: skipping the connection request", and sending it brings the first message forward to now. The read is checked again at send; if it no longer shows a connection, the next preview is the connection request. Someone LinkedIn reports as already connected when the invite goes out has nothing to accept either: their first message goes two days after the invite step. Both messages are written knowing you were already connected, with no thanks for connecting and no mention of a note they never received.

Each step is a draft you review on Cadences. The invite passes the same guard and quota. If the guard refuses, the preview shows the refusal, the step is skipped and the cadence completes. A cadence already running keeps the steps it started with.

**Batch preview.** When the selection holds more connection requests than this workspace has invites left today, only that many are drafted, with `countries.first` countries first (oldest first within them), then other known countries, then `unknown` last — or longest due first when `countries.first` is empty. The rest are held back with the reason; messages are never held. Without a share, the account's remaining caps it when a recent read of it is known.

**Invite expiry.** Off by default. `config linkedin-invite-expiry <days>` completes a cadence whose connection request has been due and unsent for longer than that, with reason `invite_expired`, instead of sending it late. `off` turns it off. It runs with the 30-minute check and calls nothing.

**Cadences enrolled before the setting.** `oneshot-gtm linkedin continue-cadences [--write]` gives them the same steps. Without `--write` it only counts. It touches only people the invite guard would invite today. A cadence still emailing reaches the invite after its last email; one already ended reopens at the invite, spread over the days at the workspace's invite share (the account's 25 when unset; none at a share of `0`). It sends nothing.

A step on a channel the person has no address for is skipped, in any cadence.

## Templates

Every note and message is a template with the person's details filled in. No model writes them, so the same facts always give the same text. Set your own wording on **Setup → LinkedIn copy**; a step you leave blank uses the default.

The last message is the one that names an offer. To have the model write that one from the person's offer and [what you answer for](./prompt-inputs.md), and keep templates for the rest, choose **Templates, and the model for the last message** there, or set `linkedin.writer` to `"model-last"`.

| Step                                    | Used when                                                             | Default                                                                                                                                            |
| --------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connection request                      | we know why they surfaced                                             | `Hi {first_name}, saw {evidence}. Would be good to connect.`                                                                                       |
| Connection request, no evidence         | we don't                                                              | `Hi {first_name}, would be good to connect.`                                                                                                       |
| First message                           | they accepted                                                         | `Hi {first_name}, thanks for connecting. What are you working on right now?`                                                                       |
| First message, already connected        | you were connected before the sequence                                | `Hi {first_name}, what are you working on right now?`                                                                                              |
| Last message                            | the LinkedIn breakup, when the prospect has an offer                  | `Hi {first_name}, last one from me, no reply needed. One thing I'd like to do for you: {offer}. Want me to run a small version? A no is fine too.` |
| Last message, no offer                  | the LinkedIn breakup, when they don't                                 | `Hi {first_name}, last one from me, no reply needed. If I can ever help with something, I'm around.`                                               |
| Connection request after an email reply | [they replied by email](#connecting-with-people-who-replied-by-email) | `Hi {first_name}, we traded emails, so connecting here so the next hello isn't cold.`                                                              |

- **`{first_name}`.** Taken from their name. When the name is a handle or a company, the greeting is dropped: `Hi {first_name}, saw …` reads `Saw …`.
- **`{evidence}`.** Why they surfaced, aged as below, as a clause with its subject: `you starred acme/widgets`, `you're in YC F26`, `Acme Ventures led your seed round`.
- **`{offer}`.** The [offer](./prompt-inputs.md#the-prospect-offer) the sequence makes them. The connection requests can't use it: a note that pitches gets declined. After the emails, the last message makes a different offer, since they didn't answer the first: the next one in the ranked set that passed the judge, or else a new one written to avoid every offer already made. If none passes, the last message uses the no-offer text. `find close-offers` chooses this offer ahead of time for open sequences, so /cadences shows the text that will go. `--dry-run` only counts, and calls no model.
- **Founders.** When their title says founder, co-founder or CEO, the first message is the founder text instead, whether or not you were connected before. Leave it blank and founders get the first message like everyone else.
- **`{company}`.** Only in the founder text: the company they run, under the same check as the model's (below). Stored data has to back it, and a live read of their profile has to show it, which spends one profile read. A stealth company, self-employment, a university or a fund never counts. When it isn't confirmed, they get the first message.
- **A template that can't be filled.** A step whose text needs a value this person doesn't have uses the default for that step.
- **Saving.** Setup refuses an unknown placeholder, or one the step never has, and warns when a template could run past its step's limit.

In `config.json` the templates are `linkedin.templates` (`note`, `noteFallback`, `firstMessage`, `firstMessageConnected`, `firstMessageFounder`, `lastMessage`, `lastMessageFallback`, `friendNote`). To have the model write each note and message instead, set `linkedin.writer` to `"model"`, or pick **Model** on the Setup card. The rest of this page's rules for drafts apply in that mode.

### What the model is told (`writer: "model"`)

- **Evidence, aged.** One short clause for why the person surfaced. Stale claims are dropped: an event or hiring signal after 45 days, a job change after 90, a stack or funding round after 180. A repo star does not age.
- **Their company.** Named only when the title is a founder's, stored data agrees, and a live read of the profile names it. Otherwise no company is passed.
- **The LinkedIn breakup.** It says what the product is, names one goal it could carry out for that reader, and ends with an easy out.
- **Lint.** No link and no pitch phrase in the note. The first message holds to 400 characters and one question, with no link and no meeting ask. The breakup holds to 400 characters with no link, price or unsupported number. A draft that fails gets one repair; what it still breaks shows as a flag and holds the send.

## Connecting with people who replied by email

Invite, message, breakup is built for strangers. Someone mid-conversation with you by email gets something lighter: **Connect on LinkedIn**, a note that mentions the exchange, and nothing after it.

- **Who qualifies.** At least one email reply labelled `interested`, `question`, `partnership` or `meeting`, not flagged for review. Any reply labelled `unsubscribe`, `wrong_person`, `complaint`, `not_interested`, `objection` or `pitch_back` vetoes it. They must still pass the invite guard; only its email-reply and ICP refusals are lifted for them.
- **Where.** On a qualifying thread in Replies, and on the prospect in Queue and Cadences.
- **How.** The button fills in the note from its template. You edit it and press **Send connection request**. No pitch, no question, no link, no meeting ask, 300 characters at most.
- **After.** No cadence, no scheduled message. If they accept, the conversation continues in Replies. Not accepted after 21 days, the invite is withdrawn like any other.

## Replies

Replies shows LinkedIn conversations beside email. Drafts are grounded in the prospect's research and may link only to pages in your product brief. The composer says so in words when a draft links elsewhere, or when the options say nearly the same thing.

LinkedIn replies get the same [reply labels](./sending.md#replies) as email. Replies can filter by label and shows each conversation's label in the list. A LinkedIn reply labelled `unsubscribe` stops the person's cadences in the workspace that owns the conversation and opts them out on every channel, as an email one does, including a reply first imported from another tool. If that stop fails, the next labelling pass retries it. `intel backfill-intent --linkedin` labels older replies; the workspace server applies those labels, including an `unsubscribe`, on its next labelling pass. `--retry-failed` retries ones whose label failed every attempt.

A reply whose payment OneShot refuses is marked not sent, and Send is offered again. It usually means the sending wallet is empty.

What Replies learns from your edits is a proposal you approve; see [learning](./learning.md).

## LinkedIn funnel

**Measure** shows invites sent, pending, accepted and withdrawn, already connected, first messages sent, and replies. It shows the funnel as soon as there is an invite or a known connection in the view. The same numbers come from `oneshot-gtm measure --json` and `GET /api/measure/linkedin` (filters `sinceDays`, `play`, `stepKind`: `first-touch`, `continuation`, `friend`). `oneshot-gtm linkedin invites` lists every invite with its state. All of it is read from this workspace's ledger and inbox. None of it is a number from LinkedIn.

- **Each person once.** A person counts by their newest invite.
- **Accepted.** Counted from the recorded acceptance, else from a one-to-one conversation with the person, else from a first message having gone out. An accept nobody has messaged can be missed, so read the acceptance rate as a floor. "Already connected" is shown apart; people a profile read showed as connected got no invite and are not counted as invites sent.
- **Withdrawn.** `timeout` when oneshot-gtm withdrew it after the wait, `opt_out` when it withdrew it because they opted out, `manual` when you did, `unknown` when no cause was recorded. **Needs manual withdraw** is separate from completed withdrawals and pending invites. Run `oneshot-gtm linkedin invites --status needs_manual_withdraw` to see which invites to withdraw on LinkedIn. Once the dashboard's status check sees OneShot confirm the withdrawal, the invite moves from this list to `manual`.
- **Replies.** Shown two ways: to the first message, and at any point after the invite. The same reply from two sources counts once.
- **Evidence clause.** The funnel splits by whether the note carried an evidence clause.
- **Friend invites.** Invites to people who replied by email are their own row, outside the cold funnel.

## History import

**Import history** downloads every saved conversation, resolves who the senders are, and replays human replies across your workspaces. A historical reply stops that person's cadences, even one that predates enrolment. Running it again duplicates nothing.

A name never establishes identity; only a verified profile, or a cadence's own send into the conversation, does. Unmatched conversations stay visible under their own filter.

The import waits when the day's profile-lookup limit is spent and resumes at the reset. A permission, payment or budget failure stops it for you to review; **Resume** continues where it stopped.

### Conversations without participants

OneShot lists some conversations before it has read who is in them. Replies names those without a new lookup, from the first of:

- the same conversation on a removed connection of the same LinkedIn member, when everyone who wrote in it is one of that copy's participants. The participants carry over; a chat known to have just one other participant can draft as one-to-one;
- who the one person writing in it was identified as;
- the prospect that owns it.

Otherwise it reads "LinkedIn conversation". A name is never guessed.

People a removed connection identified count for the live connection of the same member, so these conversations also match prospects by profile. A profile read records the person's identity when the result includes a provider id and a valid public profile identifier, and a matching live account is stored. This includes a read a cadence step makes before its note or message. A reply already recorded from the removed connection's copy is not recorded again.

OneShot fills participants only inside a history sync run, up to 100 conversations a run, newest first. After an inbox refresh, the scheduler checks accounts connected by the current workspace, when OneShot is configured and demo mode is off. Only connected accounts with read access and conversations with replies lacking participants can buy a new run: at most every 6 hours, never while a sync or backfill run is in progress or OneShot is paused, and not for a day after a run that filled none. Failed attempts back off, and an unresolved purchase keeps its key for retry. `oneshot-gtm linkedin attendees` defaults to a dry run: it reports what would be copied and bought without writing or buying. Add `--write` to copy known details and request a run subject to the same gates. Unresolved participant runs retry on their original connections under their saved request keys, even after disconnection or loss of read access. Account replacement waits for active fills and unresolved participant runs to settle, then preserves the later run's throttle and waiting-chat snapshot. If the replacement connection was removed with an unresolved participant run, replacement fails and keeps that run's pending record.

### Remove or replace a connection

**Remove connection** revokes OneShot's access. Imported messages and their prospect assignments stay.

**Force reconnect** is for when Reconnect fails. It disconnects the account and opens a fresh login; sign in as the same LinkedIn member. Both actions cancel pending sends. After a force reconnect, no imported conversation can be replied to until its history is downloaded again, so resume the import and expect a wait.
