# Calls

You call prospects yourself, from the dashboard. Nothing here dials unattended and no AI voice talks to anyone. It is off in every workspace until you switch it on.

## Switching it on

**Setup → Calls**, or the CLI:

```sh
oneshot-gtm config calls on
oneshot-gtm config calls first call   # a row with a phone starts with a call instead of the intro email
oneshot-gtm config calls step 3 5     # a call at position 3 of new email cadences, 5 days after the touch before it
oneshot-gtm config calls window 09:00-17:00 weekdays
oneshot-gtm config calls script split # randomize across script techniques (or pin dos|pbo|context|value|question|callout)
oneshot-gtm config calls arms dos,pbo,context,value,question,callout
```

| Setting                | Default               | What it does                                                                                                  |
| ---------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------- |
| `enabled`              | off                   | Shows the Calls page and allows the call step.                                                                |
| `firstTouch`           | `email`               | `call` starts a row that has a phone with [a call](#a-call-as-the-first-touch) instead of the intro email.    |
| `cadenceStep`          | none                  | Puts a call in **new** email cadences. Positions count the first email as 1.                                  |
| `cadenceStep.holdDays` | 3                     | Days a due call waits for you before it is skipped and the emails carry on.                                   |
| `window`               | 09:00–17:00, weekdays | The prospect's local hours. Outside them the Call button is hidden and the row says when it opens.            |
| `scriptStyle`          | `split`               | `split` deterministically assigns one technique per prospect; a technique key pins one style.                 |
| `scriptArms`           | all 6 techniques      | Techniques randomized when `scriptStyle` is `split`: `dos`, `pbo`, `context`, `value`, `question`, `callout`. |

A cadence that is already running keeps its plan: turning calls on never adds a call to it.

## The Calls page

Three lists:

- **Due**: cadences whose next step is a call. A due call with no number says so and links to the prospect's queue row. The dialler never buys a number itself. When the cadence reaches a call and no usable number is stored, the step is skipped at once so the emails keep going.
- **First calls**: approved queue rows whose [first touch is a call](#a-call-as-the-first-touch), highest queue score first. The section shows only when there are any.
- **Call list**: everyone else with a number, best first: a positive latest answer (by email or on a call; a later "not interested" ends it) with no meeting yet, then people connected on LinkedIn, then people in a live cadence by their priority score, then the rest.

Every list applies the same gates as sending: the company do-not-contact list, an opt-out on any channel, an ICP reject and a meeting already held. A bounced email does not stop a call.

**Role** and **Size** above the lists narrow all of them, the same way as on the Queue: role from the person's title, size from the staff count research found or the locations the finder counted. A filtered Call list still fills up to 200 people; it checks the first 10,000 people with a number and says so if it stopped there. The Due list has neither limit. Each row shows the staff and location counts when known.

The local time comes from the number's prefix (libphonenumber's time-zone data). People keep their numbers when they move, so treat it as a hint. A number that could be in several zones must be inside the window in all of them; when they never share an hour of it, the row stays outside the window.

## A call as the first touch

A queue row can start with a call you make instead of the intro email. The row needs a phone number, and calls must be on.

- **One row.** Pick **Call** in the row's channel picker on the Queue. A row with no phone, or a workspace with calls off, is refused.
- **Every row with a phone.** Set `calls.firstTouch` to `call` (**Setup → Calls**, or `oneshot-gtm config calls first call`). A new email row that has a phone starts on the call channel. A row that gets its phone later, from a [phone lookup](./sending.md#phone-numbers), moves to it then, and a draft it had is dropped. Rows with no phone, and rows on LinkedIn or X, start as usual. A person who was already emailed or called is never moved.

Approve the row as usual. Approving a call row sends nothing: no draft is written, no email goes out and no cadence starts. A call row that names nobody (no name, email address or profile URL) is not approved, and says why. The row waits under **First calls** on the Calls page, and the Queue shows it as waiting for its call with a link there. A drain, a run and **Send** leave it alone. A target you type into a run by hand is your own decision: the run emails it even when that person has a row waiting there, and a waiting row for that address in the same play is then recorded as sent by email. A run emails a queue row only once it is approved. You can move it back to email in the channel picker at any time before the call.

With calls switched off, rows already on the call channel wait: nothing lists or sends them. Each says so on the Queue, where its channel picker moves it to email.

A call settles a row only when you make it from that row under **First calls**, and only while the row still waits there. The call is logged for the row's play; a save that names another play is refused. A bridged call keeps the row it was placed from, whichever page saves its outcome, and one placed from Due or the Call list settles no row. A row that left Call, or was approved for a call again, after the bridged call was placed is not that call's to settle, even back on Call. What you log then decides what happens to the row:

| Outcome                                             | What happens to the row                                                                                     |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| No answer, voicemail, gatekeeper, wrong person      | It goes back to the queue as a pending email row. You review the intro email and approve it again.          |
| Wrong number                                        | As above, and the number you dialled is cleared and never offered again.                                    |
| Interested, meeting booked, not now, not interested | It is marked sent, with the call recorded as its first touch. No intro email follows and no cadence starts. |
| Do not contact                                      | It is rejected, and the person is never contacted again on any channel.                                     |

The outcome's other effects are the ones in [Outcomes](#outcomes): a meeting is recorded, a reply is counted.

**After a missed call.** The row is pending again, on the email channel, and the Queue says the first call reached nobody. Nothing is sent until you approve it. The intro is an ordinary cold intro: its writer is given nothing about the call, so it never mentions one. A row with no email address has nothing else to send: it stays under First calls, and after a wrong number it is listed without one so you can look up another. While it waits there the person is not on the Call list, so ring them again from First calls. The row is never put back on the call channel automatically. To ring again first, move it back to **Call** in the channel picker.

**If you reach them later.** With the row back in review, the person is on the Call list, and a call from there, or from Due, changes no queue row: the row the missed call sent back stays in review whatever that call's outcome. Reject it in the queue if you no longer want the intro to go out. A row with no email address never went back to review: it still waits under First calls, the person is not on the Call list, and the next call you make from the row settles it by the table above. A call saved from a panel still open on the row is saved without it, and the panel says where the row is now. A bridged call whose row left Call while it rang is saved without it too, with nothing said. Do not contact rejects only the row the call was made from; the opt-out itself covers every channel.

**Correcting a call.** Only a call's first logged outcome settles the row it was made from. Saving the call again with a different outcome changes the call, and what that outcome does for the person everywhere (a not-now hold, an opt-out), and never the queue row. The panel says the row was left as the first outcome left it: change the row in the queue if it should be different. A call corrected to do not contact leaves the row too; the opt-out itself blocks every channel when anything would be sent.

## The brief

Open a row to see the assigned script technique, the last relevant exchange, the goal and a suggested opening. **Script** has short spoken lines separated by delivery cues (including, for the Door Opener Sequence `dos`, a name-check cue, permission opener with control handoff, pattern-interrupt check, upfront contract, grounded background, two-tier offer and low-pressure close). Choose a response such as an existing solution, a request for email (tentative calendar invite pivot) or a timing concern. You can also switch to qualification, closing (with a post-booking prep question), a switchboard/call-screener request or voicemail. **Take notes** keeps your draft in the panel while you talk. Save it before leaving the prospect.

### The call guide

Above the script, before you dial, the panel shows:

- **Decision maker**: the person's name, title and company.
- **Ask first**: one short question to ask before any pitch.
- **Facts**: the quotes from the research the prospect's offer rests on, shown only for an offer written from research.
- **Hypotheses to test**: what the offer assumes, why the work may have stalled and what the firm could recover. None of it is known until the prospect says so.

With [named offers or approved terms](./prompt-inputs.md#the-prospect-offer) in the workspace config, the brief is built on the prospect's fitted offer:

- **Ask first** is the named offer's own question, adapted to this firm. After a conversation you logged, it asks what your confirmed objection, current process and next step leave open.
- **They confirm** is what to say when they have the problem: the work you would do for them, and how success would be agreed before starting.
- **Not a problem** is a graceful exit when they don't have it or already handle it: it asks what they do today and makes no second pitch.
- **Price** is what to say if they ask about price: one of your approved terms, exactly as you wrote it. The model only picks which one; with no pick, it is the term the offer names. When the offer names none, or you have no approved terms, it is a fixed line that defers until the work is scoped and names no number.

A price in any other spoken line is flagged under **Check the wording** (`price-not-approved`) unless it is one of your approved terms as written: an amount with a currency, an amount per month, year, week, day, hour, seat or user, an amount "flat", a percentage off, a discount, a free trial or a free month. The check is a list of written forms of a price and is advisory: it does not catch every way a price can be said.

The guide is written from the version of the named offer the prospect's offer was fitted from, so editing a named offer changes no brief until the prospect's offer is fitted again. When that version is not in this workspace's ledger, the guide is written without the named offer's wording rather than with today's. Without named offers or approved terms, and for a play that makes no offer, **Ask first** is the brief's first question, the three paths are absent and no price is flagged.

### Comparing script techniques

By default (`calls.scriptStyle: "split"`), each prospect is deterministically assigned one technique (`dos`, `pbo`, `context`, `value`, `question`, or `callout`) so regenerations never switch arms mid-test. Every logged call records the technique shown on its brief. Compare dials, pickups, ICP conversations, positive rate, booked rate (true conversion), dials per booking, rejection rate, and median talk duration on **Measure → Call techniques** or via:

```sh
oneshot-gtm measure calls [--since-days 30] [--play NAME] [--json]
```

Once you see what converts best for your audience, pin a winner in **Setup → Calls** or with `oneshot-gtm config calls script <technique>`.

**Research** shows the saved evidence, including human email and LinkedIn replies, the offer and any supporting excerpt from the product brief. A hypothesis is a question to check. **History** shows prior touches, calls, confirmed commitments and available transcripts. Opening a row buys no new research.

Above the script, **Offer** shows the offer the call is made with and the other offers written for the person. **Use this** on another one switches to it before you dial, and the brief is written again for it. The offer is the cadence's own once the person has a cadence; before that it is the one on their queue row, so a first call starts from the same offers the intro email would. After a first call that reached them, the next brief keeps the offer of the row that call closed. An offer a first email already carried cannot be switched, and neither can the offer on a row a call closed.

Writing a brief uses one paid completion. The next open reuses it while the prompt and relevant evidence stay the same. A due call shares its preview with Cadences. A brief is written from the prospect's current offer and keeps a copy of it, so changing the offer writes a new brief on the next open. So does a change to your approved terms, and a conversation you confirm. Older briefs keep their original offer check until you log a call with the prospect or choose **Regenerate**; either one writes the brief again in the new format. Wording flags are advisory.

## Reviewing a recorded call

After hang-up, review the suggested outcome, editable note, commitments and [conversation fields](#what-a-call-keeps). A tentative invitation still needs confirmation. Choose a timestamp in **Discovery notes** to read the supporting sentence, or search the full transcript. **Copy notes** puts the suggested handoff on your clipboard. Check the details before sharing. Only what you save feeds later outreach.

Analysis uses one model completion per 16,000-character part, split at sentence boundaries when possible. Each part carries forward the previous summary. The limit is eight completions per analysis. For longer recordings the last pass covers the end. Incomplete analyses are labelled and don't preselect an outcome. The full transcript remains available to review. Manual and unrecorded calls use the same script and outcome controls without transcript analysis.

## Outcomes

| Outcome                                        | What it does                                                                |
| ---------------------------------------------- | --------------------------------------------------------------------------- |
| No answer, voicemail, gatekeeper, wrong person | The call step is done; the cadence moves on.                                |
| Wrong number                                   | As above, and the number you dialled is cleared and never offered again.    |
| Interested                                     | Counts as a reply: live cadences stop as replied.                           |
| Meeting booked                                 | As interested, and a meeting is recorded.                                   |
| Not now                                        | The step is done and live cadences wait until the date you pick.            |
| Not interested                                 | Counts as a reply; live cadences stop.                                      |
| Do not contact                                 | Every cadence stops and the person is never contacted again on any channel. |

Replies and the funnel count a call the way they count an email reply. Do not contact is final: a call logged with it cannot be changed to another outcome.

When the call is the person's [first touch](#a-call-as-the-first-touch), the outcome also settles their queue row.

## What a call keeps

**The offer.** Every call keeps the offer it was made with: the text, the steps, the return and the evidence, copied from the brief you read when you pressed **Call**. A bridged call copies it when it starts. A call you dial yourself notes which brief was on screen at the dial and copies its offer when you save, even if the brief was rewritten while you talked. If no brief was on screen yet, it is the first one that appears. A brief written when the prospect had no offer gives the call none, even if an offer is added before you save. An offer fitted from a named offer also keeps which one and which version, its hypotheses and the approved term it named. Changing the prospect's offer or the named offer later never changes a logged call, and saving a call again never changes its offer. **History** shows the offer beside each call.

Each time a brief is written, the offer it was written from is recorded for that prospect, with its evidence. The latest 20 per prospect are kept. This is how a call still finds the offer you read after the offer was edited and the brief replaced. Two briefs written from the same offer with different evidence are kept apart. If the brief you read can't be matched, was written before briefs recorded their offer, or the call was logged with no brief on screen, the call keeps the offer in force when it was logged, and **History** labels it **Offer when logged (not matched to a brief read)**.

**What you confirmed.** When the outcome says you spoke with the prospect (interested, meeting booked, not now, not interested, do not contact), the panel shows three more fields: **Objection**, **Current process** and **Next step**. On a call you dial yourself they are open while you talk. On a bridged call they appear after hang-up. After a recorded call they are filled in from the transcript and marked **suggested**. Edit or clear them. What you save is kept, up to 1,000 characters each. A panel opened on a call you already logged shows its outcome and the fields it has, marked **saved**. The transcript's suggestion fills nothing there, so a field you saved empty stays empty. A save changes only what you changed: a field you leave untouched keeps what was saved, and so does a hold date you don't set, even if you press **Not now** again. The panel does not show that date: for a call already logged as not now, the date box stays empty until you pick a new one. Saving a logged call again with the same outcome changes the call only: cadences are not stopped again, and a hold moves only if you pick a new date. To remove a saved field, empty it and save again. A field you emptied stays empty if the transcript's suggestion arrives afterwards. A call saved with any other outcome keeps none, and changing a call to one of those outcomes removes them. An earlier version of the server sharing this ledger cannot make that change on a call that has these fields: the ledger refuses it, and the outcome and the fields stay as they were. In privacy mode a suggested or saved field is hidden. A save leaves it as it was only while the outcome stays one where you spoke with the prospect. Changing to an outcome where nobody spoke clears all three fields on save, hidden or not.

If the call was changed somewhere else after your panel read it (another tab, say), a save that would write over that change is refused. That covers the note, the kept promises and the hold date as well as the outcome and the three fields: a panel opened on a logged call shows its saved note and promises, sends each only if you change it, and a change over one someone else changed meanwhile is refused. A not-now save whose date was not the one stored (a hold never moves earlier) leaves the panel open and says which date stands. A new date saved on a call already logged as not now moves the hold of that call's own sequence only; if that sequence has ended, the date is set nowhere, and the panel stays open and says so. Logging a call as not now, or correcting another outcome to it, holds every active sequence the person is in. So is a save from a page that never loaded the call's saved fields and would clear or replace one, such as a tab left open across an upgrade. The objection, current process and next step of a call belong to the member who placed it: only they or a workspace owner can set, change or clear them, and a teammate sees them read-only. A teammate can still correct the outcome and the note, except to an outcome that would clear those fields. A call with no recorded member (the local owner's own log, and every call logged before members were added, none of which has these fields) is the owner's: only an owner can write them. The panel then shows the stored outcome and fields in place of yours. Check them, pick the outcome again if you meant to change it, and save.

A field counts as suggested while its text started from the transcript, even after you edit it. Empty it and type your own words, and it is yours. This matters once a recording is deleted: the suggested text leaves the open panel, a suggested field or note saved after the deletion is not written, and what you had saved before stays. What you typed yourself is always saved.

**What later outreach reads.** Follow-up emails and the next call brief read your saved note, these three fields and your confirmed commitments, from the latest three conversations. They never read the transcript's suggestion. Calls that reached nobody (no answer, voicemail, gatekeeper) are listed apart as attempts, the latest three, with the instruction that no conversation happened and none may be mentioned or implied. A call that reached the wrong person or number is left out.

## Following up after a conversation

A call logged **Interested**, **Meeting booked** or **Not now** can be followed by an email written from what you saved on it. Open the prospect, choose **History**, and under that call choose **Draft follow-up**. Edit the subject and body, **Save edit**, then **Send**. The toast after you log such a call says where to find it. Nothing goes out until you press Send.

- **What it is written from.** Your saved note, objection, current process, next step and promises for that call, the prospect's offer today and the one the call kept, the prospect's name, title and company, your [voice settings](voice.md), and the emails already sent in the thread it replies in. Never the transcript, its suggestion or another call. A call with nothing saved gets no draft: save your notes first. Drafting or **Regenerate** uses one paid completion, plus one for each automatic rewrite when the draft fails a writing check.
- **No follow-up** for a call that reached nobody (no answer, voicemail, gatekeeper, wrong person, wrong number), a call with no outcome, or one logged not interested or do not contact.
- **It is sent like a follow-up you reviewed.** It comes from the sender of their earlier emails, as a reply in that thread when there is one; the subject is then the thread's. It gets the writing checks a cadence follow-up gets, with three exceptions, because it states what was confirmed on a real call: it need not name your product (it never introduces the product again), a new thread's subject may say it is following up, and it may name a quarter-end or year-end date when your saved notes on the call name one. A draft that states a price, carries a link or fails a check is held until you edit it or regenerate. An opt-out, a dead mailbox and the [do-not-contact list](sending.md#do-not-contact-list) refuse the send. A prospect with no email address gets none.
- **It is a touch, not a step.** The email is listed with the prospect's other touches. No sequence counts it as one of its steps, so one held by a not-now carries on from where it was.
- **A stale draft is not sent.** Change what you saved on the call, or switch the prospect's offer, after drafting and the card says so; **Regenerate** writes it again. The same goes for a draft whose thread has changed: it replies in the thread of your first email to them, or of an earlier call follow-up when there is no first email, and never goes out as a new email once you reviewed it as a reply. When their offer is no longer the one made on the call, the email is written toward the offer they have now and never says that one was discussed on the call; the same care is taken with an offer the call kept only as the one in force when it was logged. With no offer today, it is written from the one the call kept.
- **One send at a time.** A second click is refused, and so is an edit or a regeneration while a send is under way. While a send is under way or not yet confirmed, saving the call it states is refused too, until the email has gone out or the draft has unlocked. Past the 15 minutes below, that save itself unlocks the draft and goes through. Two things never wait: logging **do not contact**, and deleting the recording. Neither recalls an email the mailbox already has. An offer switched after you press Send does not recall that email. A sent follow-up cannot be edited, regenerated or sent again, and shows the email as it went out. A save from a page that read an older version of the draft is refused; reload it.
- **A send that is not confirmed.** A send refused before it reached the mailbox (an opt-out, the do-not-contact list, a held draft, a mailbox at its cap) leaves the draft editable. So does a reply the mailbox can't put in its thread: it is never sent as a new email on its own, and **Regenerate** then writes the follow-up as a new email with its own subject. After that, what became of the send is read from the [send's own record](sending.md#the-rules) each time the follow-up is opened, edited, regenerated or sent; nothing checks it in the background. If the record shows the mailbox accepted the email, the follow-up is sent, even if the draft was edited since. If it shows the email failed before the mailbox took it, or there is no record on a mailbox that writes one before it sends, the draft is editable again at once. Otherwise the card stays locked and says the outcome is not confirmed. Fifteen minutes after that send started, with still no word, the draft unlocks and says an earlier send was not confirmed: check whether it went out first (the mailbox's Sent folder, where it has one), because **sending again sends the email a second time if the first one did go out**. Send then goes through only from a card showing that line; a press from a page that has not shown it yet is refused, so you see it first. The line stays until the follow-up is sent, through any regeneration, and if the record of any earlier send later shows it was accepted, the follow-up is marked sent with that email. When both sends went out, the prospect's touches list both.
- **Who.** The member who placed the call, or a workspace owner.

## Results by offer

**Measure → Offers** shows what each version of a named offer led to: one row per version, and one for calls and deals made with no named offer. A call counts under the version it kept, and a deal under the version it was recorded under, so editing a named offer starts a new row and leaves the old one as it was. The time range picked on Measure applies. Under a time range, paid and open pilots are those paid inside the range; a contract or loss inside the range counts even when its pilot was paid before it.

| Column                  | What it counts                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| Attempts                | Logged calls made with that version, whatever the outcome.                                                    |
| Conversations           | Those where you spoke with the prospect.                                                                      |
| Objections, next steps  | What you saved in those two fields, grouped ignoring capitals, the five most frequent.                        |
| Paid pilots             | Prospects with a paid pilot recorded.                                                                         |
| Open pilots             | Of those, the ones with nothing recorded since as won, lost or ghosted. An open pilot is never a loss.        |
| Contracts               | Prospects with a won deal.                                                                                    |
| Losses                  | Prospects recorded as lost or ghosted.                                                                        |
| Median days to contract | From the prospect's first logged call with that version to the won deal. No other column is computed from it. |

Objections and next steps are read only from what you confirmed. The transcript's suggestion is never counted.

**Recording a paid pilot.** Log the outcome `pilot_paid` for the prospect: the trophy button on their row in **Cadences**, or **Log outcome** under an email reply. `deal_won` records the contract, and `deal_lost` or `ghosted` a loss. An outcome is recorded under the offer of the prospect's latest call where you spoke. With no such call, or one that kept no offer, it is the offer their sequence carries, or the one on their queue row while they have no sequence. An outcome with no offer on record counts in the row for no named offer.

## Ringing your phone (bridged calls)

OneShot rings you first. After you answer, the dashboard checks the prospect's eligibility again, then asks OneShot to connect you. The prospect sees your verified number. With no verified phone, **Call** opens a `tel:` link for manual dialing.

### Set up your phone

1. Connect the workspace's OneShot wallet. No separate carrier keys, tunnel or webhook are needed.
2. In **Setup → Calls → Your phone**, enter your mobile number with its country code and choose **Verify**. OneShot calls that phone. Answer and enter the code shown in the dashboard.
3. Choose a call limit and recording preference. Save the settings.

Verification belongs to your member identity and OneShot wallet. Workspaces sharing both can use the same verification. A separate wallet needs its own verification. To switch numbers, choose **Remove number** first. Removal applies to this caller ID across workspaces using the same wallet.

### While you call

The live bar follows you between pages. It shows who is on a call and whether the call is being recorded. You can reopen or hang up your own call. Teammates see a read-only status. Only one call per member and one per prospect can be active in the workspace.

OneShot holds the connection for up to 40 seconds while the dashboard confirms the call. If your phone reaches voicemail, or the prospect has opted out or fallen outside the call window, the prospect is not dialled. If a call's start is uncertain, check its status before trying again.

After hang-up, the dashboard polls OneShot for a speaker-labelled transcript if the call was recorded. Your configured model proposes an outcome, a note, commitments and the three conversation fields. Only what you confirm feeds later follow-ups. The server continues checking if you close the tab. Transcripts still pending six hours after the call started are marked failed.

### Cost and limits

OneShot reserves the maximum duration for both sides. Each started minute costs $0.05 on your side and $0.10 on the prospect's side, counted from each answer. A 10-minute limit reserves $1.50. Unused minutes return as credit. See [OneShot pricing](https://docs.oneshotagent.com/pricing) and [transcript analysis](#reviewing-a-recorded-call) for separate model usage.

| Setting             | Default | Effect                                                                                                  |
| ------------------- | ------- | ------------------------------------------------------------------------------------------------------- |
| `bridge`            | OneShot | `null` in config.json keeps manual dialing only.                                                        |
| `bridge.maxMinutes` | 10      | End the call after 1–60 whole minutes from your answer. Set with `oneshot-gtm config calls minutes 10`. |
| `bridge.record`     | `ask`   | Set with `oneshot-gtm config calls record ask\|always\|off`.                                            |

### Moving from Twilio

Existing call logs and saved transcripts stay in the workspace. Upgrading does not transfer or delete previous recordings. Before retiring a Twilio account or its keys, let any calls finish and complete pending transcripts and deletions in the previous GTM version. For a private archive, run this from the new GTM checkout for each workspace you want to export.

```sh
bun scripts/export-legacy-calls.ts /path/to/ledger.sqlite /private/path/legacy-calls.json
```

This read-only export includes past bridged call references and locally saved transcripts. Store it privately. Download any audio you want to retain directly from Twilio. To delete historical recordings and transcripts, use the previous GTM version before upgrading. OneShot cannot manage another provider's media. Remove the old provider credentials from the workspace once you're done, and verify your phone again with OneShot.

### Before changing wallets or rolling back

Stop placing calls. Keep the OneShot-capable server, scheduler, Calls setting and original wallet active until every workspace finishes its calls, transcript processing, deletions and payments. A replacement wallet cannot manage those recordings. An older Twilio build cannot recover a OneShot start. Keep access to the original wallet for later deletion requests on any retained recordings.

Check each workspace with `oneshot-gtm --workspace NAME payments list --json`. Investigate any `bridgeCall` holds. Both counts below must also reach zero in the workspace ledger.

```sql
SELECT count(*) FROM bridge_starts;
SELECT count(*) FROM calls
WHERE provider = 'oneshot' AND (
  coalesce(status, '') NOT IN ('ended', 'failed')
  OR transcript_status = 'pending' OR discard_recording = 1
);
```

If OneShot cannot find a start by its key, keep the hold and check the original wallet's call history and receipts before retrying. A missing result alone cannot prove the call never started. Resolve a hold manually only after confirming the outcome and recording any charge in the original workspace. See [payment recovery](sending.md). A wallet change blocks new bridged calls while the original wallet has outstanding work. To delete a recording after a wallet change, reconnect the original wallet in that workspace and restart the server. GTM clears local transcript data immediately and keeps deletion queued until the correct wallet can confirm it.

Only one server and scheduler may own the ledger during recovery. Never run a legacy scheduler against a ledger with OneShot calls. For an urgent rollback, keep the OneShot-capable process on the original ledger until it finishes. Restore the legacy build only with an isolated, compatible pre-upgrade backup and leave its scheduler off until you reconcile intervening activity.

## Recording consent

Some states and countries require everyone on a call to agree to it being recorded. `record` decides when recording starts:

- **`ask`** (the default, and what an older `true` means): nothing is recorded until you press **They agreed — record** in the dial panel. Once recording, **Stop recording** works the same as below. Ask first ("I record my calls so I can take notes, is that OK?"); the panel shows the line once you're connected. If they say no, don't press it: the call stays unrecorded and has no transcript.
- **`always`**: OneShot starts recording when you answer, before it dials the prospect. Get permission before dialing. If the prospect never answers, GTM requests deletion of your audio. Once connected, press **Stop recording** at any time. The call goes on, the part already recorded is kept and transcribed after the call, and **Record** starts it again. To remove what was recorded, press **They didn't agree to recording — delete it** once the call has ended, or **Delete recording** in the call history: the recording, its transcript, the suggestion and the promises read from it are deleted from the provider and the ledger.
- **`off`**: no recording, transcript or suggestion.

The call uses the recording preference in force when it starts. Only the member who placed the call can hang it up or control recording. If a pause is unconfirmed, retry it or hang up. The caller or a workspace owner can discard the recording after the call. GTM clears its transcript, suggestion and extracted commitments, then retries provider deletion in the background even if Calls is switched off. The call log and manual notes remain.

## Your responsibility

OneShot GTM does not check national do-not-call registers, line types or calling-hour laws. Who you call, when, and whether you may record the call is your responsibility.
