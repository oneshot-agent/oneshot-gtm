# What reaches the model, and when

The model knows only what you put in config, and each field reaches some drafts and not others. The field names do not tell you which. This table does.

| What you wrote                                       | First touch                 | Follow-up                 | Reply                                |
| ---------------------------------------------------- | --------------------------- | ------------------------- | ------------------------------------ |
| `founderName`, `productOneLiner`                     | yes                         | yes                       | yes                                  |
| `yourEdge`, `yourClaim` (from the trigger)           | yes                         | no                        | no                                   |
| `founderCredentials`, `productPortfolio`, `partners` | yes                         | yes                       | no                                   |
| `founderAdmission`                                   | about 1 in 3                | no                        | no                                   |
| `pilotOffer`                                         | yes, as the offer's terms   | yes, as the offer's terms | no                                   |
| `commitment`                                         | yes                         | yes                       | model-written messages               |
| `offerExclusions`                                    | the offer's writer, judge   | the offer's writer, judge | no                                   |
| `offerRules`, `offerChecks`                          | the offer's writer, judge   | the offer's writer, judge | no                                   |
| `offerAnchor`                                        | the offer's writer, judge   | the offer's writer, judge | no                                   |
| `offers`, `approvedTerms`                            | the offer's writer, judge   | the offer's writer, judge | no                                   |
| `messageOpening`                                     | email, with an offer        | email, with an offer      | no                                   |
| `noOfferPlays`                                       | no offer for those plays    | none, but see next row    | no                                   |
| `followUpOfferPlays`                                 | no change                   | the sequence's offer      | no                                   |
| `memberOffer`                                        | `multiplier` only, verbatim | `multiplier` letter only  | no                                   |
| `influencerAsks`, `influencerAskMode`                | `influencer` only, one ask  | `influencer`, same ask    | no                                   |
| `icpOneLiner`                                        | no [^icp]                   | no                        | yes                                  |
| `productBrief`                                       | yes [^offer]                | yes [^offer]              | yes, and the only source of links    |
| `founderVoice`, the [voice card](./voice.md)         | yes                         | yes                       | yes                                  |
| `founderGreeting` [^style]                           | yes                         | yes                       | yes                                  |
| `subjectCase` [^style]                               | yes                         | yes                       | yes, unused (a reply has no subject) |
| Earlier emails on the thread                         | no                          | yes                       | yes                                  |
| `founderCohort`                                      | `accelerator-batch` only    | no                        | no                                   |
| A meeting outcome and your notes                     | no                          | no                        | yes                                  |
| Approved [learned guidance](./learning.md)           | yes                         | yes                       | yes                                  |

[^icp]: `add-prospect`, `profile-intro` and `x-repost-intro` pass it themselves.

[^style]: Always, as a `GREETING` or `SUBJECT CASE` line; unset reads as `Hi` and sentence case. See [Greeting and subject case](./voice.md#greeting-and-subject-case).

[^offer]: With the prospect offer, below. Plays that make no offer (`discovery-interview`, `pmf-survey`, `demo-no-show`, `x-amplify`, `community-reply`, `multiplier`) do not get it. `influencer` makes no offer either and passes the brief itself.

Each play adds its own signal on top: the repo they starred, the event they joined, the cohort they launched in. A reply also gets what the ledger knows about the sender: their research, their angle, any meeting outcome and the gate's verdict.

## The shape worth remembering

**Every outreach message opens with an offer specific to this prospect's firm.** `yourEdge` never reaches a reply.

`productOneLiner` is the only field on all three. Keep it to one sentence. It lands in a one-sentence slot, so the model compresses it and the tail is what gets cut.

Config is source material. No field can force a sentence into an email; every prompt paraphrases what it is given. Put each thing where it has a slot:

| To say                  | Use                                                  |
| ----------------------- | ---------------------------------------------------- |
| proof                   | `founderCredentials`, `productPortfolio`, `partners` |
| one true concession     | `founderAdmission`                                   |
| the argument            | `yourEdge`                                           |
| facts and links         | `productBrief`                                       |
| who it is for           | `icpOneLiner`                                        |
| the offer's terms       | `pilotOffer`, never a price                          |
| what you answer for     | `commitment`, never an amount                        |
| never offered           | `offerExclusions`                                    |
| what counts as an offer | `offerRules`, `offerChecks`                          |
| which anchor to prefer  | `offerAnchor`                                        |
| an offer you reuse      | `offers`                                             |
| a price                 | `approvedTerms`, said on calls only                  |
| a problem before offer  | `messageOpening: "problem"`                          |
| varied openings         | `messageOpening: "mixed"`                            |
| what members get        | `memberOffer`, quoted whole by `multiplier`          |
| an influencer's ask     | `influencerAsks`, one per person                     |

`pilotOffer` replaces the plain breakup on the last step of `repo-interest`, `stack-consolidation`, `competitor-switch`, `hiring-signal` and `post-funding`. A play listed in `noOfferPlays` ends on the plain breakup instead (unless it is also in `followUpOfferPlays`), and so does `accelerator-batch`, always.

`memberOffer` is what an organization's members get when it offers your product to them: credits, setup, an extended trial, in your own words, prices and conditions included. Only `multiplier` reads it. The email quotes it whole, the letter proposes it as its offer and its terms, and the model never writes, shortens or extends it: a draft that does not contain the offer verbatim is held (`multiplier:offer-missing`), nothing rewrites the offer into it, and a price or discount the model adds outside the quoted offer is held too. With it empty the play refuses before any paid call. Set it in `config.json` for the workspace or as `memberOffer` on one trigger; the trigger wins. Example, in a founder's words:

> Six weeks of the Pro plan free for every company in the cohort, a 20-minute onboarding call for each, and a shared Slack channel with our engineers until the programme ends. After that, 30% off the first year for any company that stays.

`influencerAsks` holds the two asks the `influencer` play can make of someone whose audience is your buyers, in your own words. `goal`: you carry one goal for their own company or project, and they post about it only if they like the result. `paid`: you ask for their rates and an open slot, naming no price. `influencerAskMode` says which one a row gets: `goal` (the default), `paid`, or `split`, which gives each row one of the two by a stable hash of its dedupe key, so reply rates can be compared per ask. Set both in `config.json`:

```json
"influencerAsks": {
  "goal": "We carry one goal for your own company or project, start to finish, and you post about it only if you like the result.",
  "paid": "What are your rates for a sponsored post, and do you have a slot open in the next two months?"
},
"influencerAskMode": "split"
```

- Every message of the play makes exactly that one ask and stops: the first email, which opens on the topic of one of their recent posts and quotes no more than a few words of it; one follow-up five days later, as a reply in the same thread; nothing after it. That holds whatever the workspace has turned on: the sequence takes no letter (`directMailMotions`), no call step (`calls.cadenceStep`), no LinkedIn continuation (`linkedinContinuation`) and no timing edit (`cadenceOverrides`).
- A row's channel follows what it carries, whoever queued it: email when the row has one, else X. It moves when an email is added or removed while the row is unsent (the old draft is dropped), and cannot be switched by hand. While the row is being drafted or sent, an edit that would move it is refused whole, so the row never carries an address its channel does not match; make it again a few minutes later. An X row is drafted as a DM of up to 280 characters from the same ask. You send it by hand and record it with Mark sent; it has no follow-up.
- The ask a draft makes is stored on the queue row's draft (`askKey`) and on the first step of the sequence (`influencerAsk`), and the follow-up repeats the ask the first email made.
- The play's founder facts are `founderName`, `productOneLiner`, `productBrief` and the ask. It gets no prospect offer and none of `founderCredentials`, `productPortfolio`, `partners` or `founderAdmission`.
- A draft with a link, a price, a currency amount or the word "free", or one that claims to share their accelerator batch, is held. A number with no currency beside it ("100 per post") is not caught, so read each draft for one. Write the asks without a price or the word "free".
- The follow-up is sent only as a reply in the first email's thread. When that thread can't be used it is held (`no-thread`), in a preview and in the unattended run, and never goes out as a new email. A first email sent through the Smartlead API leaves no thread to reply in: reply from that mailbox yourself and stop the sequence. Otherwise it sends once the sender that sent the first email is one of the workspace's senders and that person's sender again, over direct SMTP, Gmail or OneShot. Redrafting does not clear the hold.
- A first touch for someone none of whose recent posts is known is held too (`influencer:no-recent-post`): it has no post to open on. It clears on a redraft once the row carries dated posts (`recentPosts` lines beginning `YYYY-MM-DD: `) or the finder has read dated posts from their feed. Only parsed dates within the past 180 days count for this play; undated and future posts do not enter its prompt.
- With the ask its mode makes unset (both, under `split`), the play is not ready: it refuses before any paid call and names the key to set. Changing an ask or the mode marks the play's stored drafts and follow-up previews stale.
- A reply comes to you like any other reply, whatever its intent. The app never agrees terms.

## The prospect offer

Most founders sell something. The prospect offer is that offer, made specific to one firm: a job your product would carry to completion there, and what it returns.

After a finder's research, a model works out how the firm makes money, its stage, what this person owns, and the firm's most valuable goals this quarter. It writes five offers, ranked by what each returns to the firm: money in, money not spent, something signed, closed, launched or shipped, a risk closed, hours back. Each is a goal leadership would put on its quarterly plan, carried over weeks of work (by machine, with outside parties, or both) to a counted result this person owns or is one step from. Never a standing service (no offer to track, monitor or alert) and never one pass of checking: vetting, screening, scanning or auditing is a step toward the goal, not the offer. A forecast or analysis alone is insight; the offer is the plan changed on it. Hours saved is the return only when nothing bigger is honest. Each carries the steps your product would take and its return, how the firm would count it. The first is active. Every message that makes the offer opens with it: the first email, each follow-up, the X DM and the letter. On LinkedIn the [templates](./linkedin.md#templates) decide: by default only the last message makes it, and the connection note never does. After the emails it makes a different offer, never the one they didn't answer. The last email restates it and closes.

The active offer also gets five angles: reasons it pays back for this firm. The first message uses one; each follow-up uses another, so every touch brings a new reason behind the same offer. Your `yourEdge` is given to the writer as reasons it may reuse. A row without offer angles uses `yourEdge` as before.

- It needs `productBrief`. The steps may claim only what the brief says your product does. With no brief, no offer is written and each play keeps its own shape.
- With a brief, a first email no offer could be written for is held (`no-offer`), never sent on the terms alone. Regenerate it on `/queue`, or write an offer.
- Every follow-up restates the offer the first email made. The sequence keeps that offer from the first send, with a link to the queue row it started from; changing it on the `/cadences` card changes the sequence, never the row. A sequence with no offer gets one written at its next preview, from that row's research or, with no row, the person's. An email sent from a typed `/run` list or the CLI keeps a sent row on `/queue` for it, linked to the person.
- `pilotOffer` is the general terms every offer carries: a pilot, a trial, a partnership, a service.
- `commitment` is what you answer for on every job: who decides it is done, what happens when it isn't, what you cover when your work goes wrong. Set it under "What you answer for" in Setup. Emails, model-written LinkedIn messages, replies and call briefs then offer to take the job over, and promise that and nothing more. Conditions such as a limit stay with the promise. Offers are written as jobs you can hand back finished. Write only what you will honour. Without it no message makes a promise. Plays that sell nothing, such as `pmf-survey` and `influencer`, never carry it, nor does a play in `noOfferPlays` that is not also in `followUpOfferPlays`.
- `offerExclusions` lists kinds of goal you never offer, one plain-language entry each: `["legal work: drafting or reviewing the prospect's own contracts"]`. The writer is told never to write one and the judge rates one `irrelevant`, so it is never used. Every offer records the exclusions it was written under. Change the list and an unsent row's offer is written again before its next draft, and a sequence's own offer before its next follow-up. Your own text, an offer you approved and the offer the first email carried are kept. `find rejudge-offers` re-judges unsent rows and moves an excluded active offer to the next one that passes; your approval does not keep it, only your own edited text does. With nothing left that passes it is held, and `--rewrite-all-weak` writes the set again. `--sequences` brings active sequences up to date ahead of their next follow-up, and `--list-excluded` lists the ones whose offer is now excluded.
- `offerRules` are your own rules for what counts as an offer, one plain-language entry each. The shipped bar is a goal this firm would plan for, which this person owns, reached with what your brief says the product does, ending in a result they could count. Add what is true of your product on top: how long the work runs, who it involves, what is never the offer. The writer follows every rule and the judge rates an offer that breaks one `weak`, or `irrelevant` where the rule says so. Every offer records the rules it was written under, so changing them writes it again like `offerExclusions`; offers from before the field are kept.
- `offerChecks` turns on pattern checks the writer's output must pass: `awareness` (it leads with track, monitor, report and the like, or promises visibility, insights, dashboards or alerts), `check-lead` (it leads with vet, verify, validate, screen, scan, audit or check) and `system-wrapper` ("put into production", "the system that", "deploy a system"). None run by default. A product that monitors, verifies or audits for a living can leave them off.
- An example for a product that carries long jobs to completion, such as an agent platform:

  ```json
  "offerRules": [
    "An offer is a goal carried over weeks of work to a counted result, done by machine, through outside parties, or both.",
    "A single pass of checking, screening, verifying or auditing is a step, never the offer: the offer is what that work wins.",
    "Never a standing service: no offer to track, monitor, alert or give visibility; the offer is the action taken on what is noticed."
  ],
  "offerChecks": ["awareness", "check-lead", "system-wrapper"]
  ```

- `offerAnchor` says which anchor to prefer where the research allows a choice. `prefer-product`: the writer leads with a goal of the prospect's own product wherever the research says what that product does, the judge rates a firm-anchored offer `weak` where it plainly did, and the product-anchored offers that pass lead the ranked set. Where the research says nothing about their product, a firm-anchored offer is right and loses nothing. `either` (the default) has no preference. Each offer records which anchor it rests on, the same thing `fit` says in prose. Changing it rewrites no stored offer: `find rejudge-offers` sweeps them, and `--rewrite-all-weak` writes the sets again.
- `offers` are your named offers: the offers you make, each defined once. An entry has an `id`, a `name` (your label, which no prompt reads), the `problem` it tests, one discovery `question`, the `work` you propose if the buyer confirms the problem, how the buyer would `verify` success, and optionally the `audience` it is for. The problem is a hypothesis about the firm, never a fact. With named offers, each of a prospect's offers is one of them fitted to that firm, and records which one and which version. The writer returns one to five and declines when none fits. An offer that names none of them is asked for again once, then dropped. An offer written mid-sequence continues the thread first and may fit none.

  ```json
  "offers": [
    {
      "id": "vendor-renewals",
      "name": "Vendor renewals",
      "problem": "Vendor contracts renew unread because nobody owns the dates.",
      "question": "When a vendor contract comes up for renewal, who reads it first?",
      "work": "Review an agreed batch of renewals and flag the ones worth renegotiating.",
      "verify": "Renewals renegotiated, counted against last year's contract prices.",
      "audience": "Finance and operations leaders at firms with many vendors."
    }
  ],
  "approvedTerms": ["A four-week pilot on one agreed batch at $2,000."]
  ```

- A named offer has versions. An edit to its `problem`, `question`, `work`, `verify` or `audience` becomes the next version the next time an offer is fitted. A rename does not. Earlier versions are kept, so an offer and a call keep the wording they were made with.
- `approvedTerms` are the commercial terms you have approved, one entry each, prices included. An offer may name one entry as the term it would run under, copied as you wrote it; any other term fails the check (`terms-not-approved`). Only the [call guide](./calls.md#the-call-guide) says them. No email, LinkedIn message or letter is given them: `pilotOffer` stays the terms a message may mention, with no price.
- A fitted offer keeps facts and hypotheses apart. `evidence` holds quotes copied from the research. `value` (what the firm could recover), `stall` (why the work may have stalled there) and `hypotheses` (what is assumed and still to test) are assumptions, worded as possibilities: a number in one of them that the research lacks fails the check (`hypothesis-as-fact`). `verify` says how the buyer would check success. A fitted offer may repeat a number its own named offer's `work` or `verify` states; any other number must be in the research. Messages are written from the offer, its return and its steps, never from these fields.
- With named offers or approved terms, the judge also scores each offer 0 to 2 on the value the buyer could recover, why the work may have stalled, what your product can deliver, how success would be verified, and your approved terms. The offers that pass are ordered by the total, and a tie keeps the writer's order. When any of them has no scores, the whole set keeps the writer's order. With `offerAnchor: "prefer-product"`, the product-anchored offers that pass still lead, so one can stand ahead of a firm-anchored offer with a higher total. A score never passes an offer the judge did not. With the `decisions` judge, the scores come from one more model call for a set with an offer that passed.
- Every offer records the named offers and approved terms it was written under. Change either and a row still in review has its offer written again before its next draft; an approved row keeps its offer until you regenerate it or it returns to review. A regenerate on an approved row can change its offer, as picking or editing an offer does, so review the row again before it is sent. Your own text and an offer you approved are kept, and a sequence keeps the offer it is carrying.
- Set both in `config.json`, or send them as `offers` and `approvedTerms` to `POST /api/setup`, which refuses an entry with a missing field, a repeated id, a text over its limit or a price in a named offer (prices go in `approvedTerms`) and says why. An entry written straight into `config.json` that does not meet the same limits is ignored whole. With neither set, offers are written, judged and stored without any of this.
- `messageOpening` says what an email that makes an offer opens on. `offer` (the default) opens on the offer. `problem` adds an `OPENING: problem` line to the first email's and each email follow-up's input: the email may open with one line naming a problem this reader very likely has, in their words and stated as a bet ("I'd bet…"), never an observation about them or an invented number, and the offer comes right after it. The opening lint accepts that one line before the offer. LinkedIn, X and call briefs are unchanged. `mixed` gives each prospect one opening by a stable even split, so variety is decided before drafting rather than left to the model: the offer first, a bet (`OPENING: problem`), one industry number the `productBrief` gives (`OPENING: figure`; when the brief has no number such as "47%" or "1 in 5", that email opens on the offer), or a short question naming their problem (`OPENING: question`). Each follow-up moves to the next opening, so nobody gets the same one twice in a row. Every email version records how it actually opened, and under `mixed` the angle editor on Run shows first-email sends and replies by opening. Turning either on marks stored email drafts and previews stale. Set it in `config.json` or send it as `messageOpening` to `POST /api/setup`.
- `noOfferPlays` lists plays that make no offer in this workspace: `["repo-interest", "luma-events"]`. Their intros, follow-ups and letters carry no OFFER block (follow-ups and letters do for a play also in `followUpOfferPlays`), no offer is written or judged for their rows, and neither the `no-offer` nor the `weak-offer` hold applies. Use it for an audience that answers a message about their own work rather than an offer. An offer already stored on a row stays on it, unused, and a running sequence drops its offer from the next follow-up, unless the play is also in `followUpOfferPlays`. Edit `config.json` by hand, and the dashboard picks it up on its next read.
- `followUpOfferPlays` names plays of `noOfferPlays` whose follow-ups still make an offer: `["repo-interest"]`. The first touch stays offer-free. From the first follow-up on (the first email follow-up, or the first LinkedIn message after the connection request), the sequence behaves like an offer play's: one offer is written for it (judged as an intro's is) and every later touch restates it, LinkedIn messages included as the templates decide for any offer play. An email follow-up is held when none can be written (a LinkedIn message is drafted without one), the last step offers `pilotOffer` instead of the plain breakup (`accelerator-batch` still ends on the plain breakup, with the offer and without the terms), and the offer can be changed on `/cadences`. A play not also in `noOfferPlays` is unaffected, and the plays that never make an offer stay offer-free. Off by default. Turning it on marks that play's stored follow-up previews stale; first-touch drafts keep their key. Set it in `config.json` or send it as `followUpOfferPlays` to `POST /api/setup`.
- It is checked before use. Any number must be in the research, any quote must be copied from it, and it cannot borrow your product's own wording, carry a price or a link, or open on an observation about them. `offerChecks` adds the pattern checks you turn on. A researched offer needs a return.
- It shows at the top of the case on `/queue`, with its return and its angles under **How and why**. **Other offers** lists the rest; **Use this offer** makes one active and writes its angles. **Edit offer** saves your text and return, which are never rewritten after that. **Approve offer** sends one rated a weak fit as it stands; a prompt update never rewrites it. **New offers** writes five fresh ones, each a different job from the ones it replaces. Each way the draft is then written again around it; when that fails, press **Generate draft** when no draft is left (an email row after an offer change), or **Regenerate draft** when the existing draft remains (a LinkedIn or hand-sent row, or an unchanged offer whose redraft request failed). On an email row, a change to the offer's text, steps or return removes the stored draft in the same save, on an approved row too, so the draft that existed when the offer changed is not sent. Approving a weak offer keeps the draft. A LinkedIn or hand-sent row keeps its draft when its offer changes. A draft still being written when the offer changes can still be saved afterwards ([#1231](https://github.com/oneshot-agent/oneshot-gtm/issues/1231)).
- Each offer is judged before it is kept. One the judge does not pass is replaced once; a weak one only makes up the five, and holds the send until you rewrite it, pick another or approve it. When none of the five passes, the firm's research is read first if the row has none complete, and the writer tries once more: it is shown the rejected offers and what the judge means by weak, and builds each offer on the most specific fact the research holds. The offers that pass then lead. When none does, the set stays held as before.
- **Regenerate draft** reads the firm's research first when the row has none complete (a homepage read alone is not), then writes the offers again from it. A click waits two minutes at most; research that takes longer lands on the row for the next regenerate.
- **Next offer** in the queue letter's footer steps through the ranked offers, skipping ones rated a weak fit while another is not, and wraps to the first, rewriting the draft each time. **Offer N of M** beside the angle label shows the active position. Rotation is available with at least two candidates, before sending, and only while the active offer is not your own edit.
- It reads the row, the person's and the firm's research, their own pages, recent posts and enrichment. A row found on GitHub also gives it the person's profile and their own repositories (`githubEvidence`, up to 3,000 characters), which the judge reads too.
- How someone was found is what they are looking at, not what they own. A repository they starred, an event they joined or a post they reacted to never becomes their project, and an offer that only restates what your product does is rated weak. With nothing known beyond how they were found (no title, no company, no project of their own, no research), no offer is written and the row says why.
- With thin research it is written from the role and the kind of firm, and tagged so.
- Plays whose message is not an offer get none: `discovery-interview`, `pmf-survey`, `demo-no-show`, `x-amplify`, `community-reply`, `influencer`, which makes one of `influencerAsks`, and `multiplier`, whose offer is `memberOffer` verbatim. The LinkedIn connection note never makes the offer.

## Angles

An edge is usually three or four angles separated by `//`. Each prospect gets the one that fits them. One angle works, and draws a lint warning.

- **Writing one.** Open with who it fits, in terms visible on the row: "For a founder selling to clinics". Then a lesson (a named failure and what was learned) or an opportunity (what this reader could do that peers cannot yet, resting on one number or capability). Anything that must appear in every email does not belong in an angle.
- **How one is chosen.** A separate classifier picks the angle whose opening condition is true of the prospect. The choice is saved, so a regenerate makes the same pick. Follow-ups get a different angle from the intro.
- **Lint on save.** A warning, never a refusal: a missing "who it fits" clause, landing-page phrasing, or an outcome promised with no number behind it.

### What the trigger editor shows

Under `yourEdge`, per angle: offered, rotated away, redrafted, sent, replied, counted in distinct people. An angle offered three times or rotated away twice without a send is marked "never sent", with a **Retire** button. A reply rate appears once a line has 30 sends.

Angles go to whoever they fit, so comparing them is a hint, not a test. For a test, set `angleAssignment: "arm"` on the trigger. Each prospect then gets one angle by an even split and keeps it through the follow-ups.

### Editing an edge

Drafting and regenerating read the trigger's current `yourEdge`, including for rows queued before the edit. An existing draft is not rewritten; regenerate it. A sent email never changes.

### Rotate angle

**Rotate angle** on an unsent draft writes a new preview with the next angle, in order, wrapping at the end. If the trigger has only one angle, the first rotation writes one alternative for that prospect. It does not edit the trigger. Rotating never sends.

A row whose active offer has angles uses those five in place of the trigger's edge: selection, **Rotate angle** and follow-ups all step through them, and nothing new is written.

## The call follow-up

The email drafted after a logged conversation ([Calls](./calls.md#following-up-after-a-conversation)) reads less than a cadence follow-up, on purpose. It gets `founderName`, `productOneLiner`, the voice card with `founderGreeting` and `subjectCase`, the signature, the prospect's name, title and company, what you saved on that one call, the offer the call kept (and the prospect's offer today when it is a different one, which the email is then written toward), and the emails already sent in the thread it replies in. It gets no `productBrief`, no `pilotOffer`, no angle, no learned guidance, and nothing from a transcript or from any other call.

## First-touch format

`firstTouchFormat` tests the shape of the first email. Unset, nothing changes.

- `standard`: the play's own prompt.
- `brief`: at most three sentences and under 70 words, no opening observation, one ask.
- `split`: each prospect is fixed to one arm. `firstTouchSplit` is the share on `brief`, default 0.5.

A brief draft over the limit gets one tighter redraft, and is held if it is still over. Follow-ups are unchanged. The trigger editor shows results per arm. The `influencer` play takes no format: its first email always opens on one of the person's recent posts, which `brief` forbids.
