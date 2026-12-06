# Data storage

Your data is on your disk. Nowhere else. Paid calls leave a signed receipt on the OneShot platform; the local ledger keeps each receipt's envelope.

## The files

| File                       | Where                   | Holds                                                                                                                                       |
| -------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `ledger.sqlite`            | each workspace home     | receipts, prospects, the queue, cadences, replies, bounces, meetings, deals, drafts, triggers, learning proposals                           |
| `config.json`              | each workspace home     | your profile, ICP, voice card and settings                                                                                                  |
| `.env`                     | each workspace home     | keys, mode 600                                                                                                                              |
| `events.jsonl`             | each workspace home     | the local event log                                                                                                                         |
| `gmail-tokens.json`        | each workspace home     | Gmail OAuth tokens                                                                                                                          |
| `mailbox-connections.json` | each workspace home     | mailbox credentials you entered by hand, mode 600                                                                                           |
| `shared.sqlite`            | `~/.oneshot-gtm-shared` | shared people, paid lookup caches, contact touches, live sequences, LinkedIn invite counter and suppression list, members and allowed hosts |
| `reply-review.sqlite`      | `~/.oneshot-gtm-shared` | reply threads, drafts and sends from the Replies page                                                                                       |
| `linkedin-inbox.sqlite`    | `~/.oneshot-gtm-shared` | synced LinkedIn conversations and which workspace each belongs to                                                                           |

The `default` workspace home is `~/.oneshot-gtm`; named ones live under `~/.oneshot-gtm-workspaces`. `ONESHOT_GTM_HOME` and `ONESHOT_GTM_SHARED` move them. [Workspaces](./workspaces.md) explains what is shared and why.

## Permissions

These files hold prospect emails, reply bodies and research. On macOS and Linux each database is created owner-only (`0600`) and reset to that when opened. A directory created for them is `0700`. `doctor` warns about any database another user can read. On Windows the files inherit your user profile's ACLs and `doctor` does not check them.

## Backups

The databases run in WAL mode: recent writes sit in a `-wal` file beside the main one. A plain `cp` of `ledger.sqlite` can miss them. Use SQLite's backup command.

```bash
sqlite3 ~/.oneshot-gtm/ledger.sqlite ".backup /path/to/ledger-backup.sqlite"
```

## Upgrades

A ledger records its schema version. Opening an older one runs the missing migrations in a single transaction, so a crash leaves it on the old version, not half-migrated. A ledger written by a newer build is never downgraded. A ledger from before the Bun release record described below is the exception: the current build refuses to open it, before it writes anything, until it is upgraded with every process stopped. Stop the dashboard, CLI runs and any older build that use the workspace, then run `oneshot-gtm adopt-bun-release --all-stopped` on the Bun release every build will use; it runs the migrations and records that release in one transaction, so an adoption that fails or is interrupted leaves the recorded release and the schema as they were. A new workspace, whose ledger has no tables yet, needs no such step.

Queue revisions are protected by database triggers even when an older build shares the ledger. An approval stores the revision it was written against in `approved_revision`, which is cleared when the row leaves `approved`, unless a workspace move is reserving it. Each approval must also increment `approval_write` in that statement, so an older writer cannot reuse a retained revision to overwrite an existing approval’s audit. A build from before revisions stores none, so the database refuses every approval update it writes (`approval requires the reviewed row revision`) except the restore of a failed workspace move described below, and the row stays as it was: after a rollback, or while an older server still shares the ledger, approve from the current build. This guard covers updates, not rows inserted as already approved: no insert is checked against a reviewed revision, and every enqueue path in the product inserts a row as `pending` or `rejected`. The same build rewrites a row without moving its revision, and takes the database's change count as the answer to whether a guarded edit was stored. So when it changes the channel, details or draft of an unsent row, the database stores the edit, moves the revision and reports exactly one change. Bun releases count that change differently: through 1.4.3 a statement's count includes what its triggers wrote, and from 1.4.4 it does not. The ledger holds a trigger for each and records which way the Bun release that created or adopted it counts. An older build cannot read that record, so run every build that shares a workspace, older or current, on one Bun release; an older build on a release that counts the other way still stores its edit, with the revision moved and the approval withdrawn, but reports it as failed. The current build refuses to open a ledger recorded for a release that counts the other way, before it writes anything, so a process started under another Bun release cannot change what an older build already running is counted by. To move a workspace to such a release, stop every process that uses it (the dashboard, CLI runs and any older build), switch Bun, run `oneshot-gtm adopt-bun-release --all-stopped` (it refuses while the workspace's dashboard port still answers), then start everything again on the new release. An approved row returns to `pending` in the same write, so no drain, old or current, sends content its approval did not cover; a row that build sent, from the queue or as an intro outside it, is still recorded as sent with its details, draft, approver and review time. A sent row, and a phone lookup's status marker alone, are stored with the revision and approval left as they were. A revision is always numbered above every one in use, so one that an older build's edit assigned is never handed out again, and a row changed after a page was read stays out of that page's approve-all. A failed workspace move restores an approval only onto the revision the row carried when the move reserved it, and never while another move of the row imported it or may still; a row changed meanwhile comes back `pending`. Unresolved sends are stored as `status = 'uncertain', unresolved = 1`, so older workers still hold them. A database guard refuses their retry or acknowledgment. The one confirmation it takes is the in-flight send's own, carrying the receipt of its accepted OneShot send, which releases the hold. Otherwise use the current build's [receipt-based resolution](./sending.md#required-thread-retry-keys) to resolve a legacy reply with acceptance evidence.

An older build reserves an approved source row as rejected for a workspace move and, when the destination refuses it, restores the approval without a reviewed revision. The database completes that restore against the revision the approval covered, which the reservation keeps on the row. An unchanged row is approved again with its earlier decision. A second overlapping move of that build that fails too leaves the same result. A row whose channel, details or draft changed meanwhile comes back `pending` for review, and so does one approved before approvals stored a revision, one that any other status change touched while it was reserved, or one a current build's move imported or still has in flight. Every other approval that build writes on a reserved row is still refused. A source row is still left rejected with a `moved to <workspace> #<move id>` note when the server that reserved it stops before its restore runs; nothing retries that restore, so prefer the current build for workspace moves.

The current build records each move in the ledger (`queue_moves`) when it reserves the row, and its outcome when the hand-over ends, so every server process sharing the workspace sees it. A failed move restores the row as its reservation found it, and restores nothing while another move of the same row, from any process, imported the person or is still in flight: the row stays rejected with a move note. A move whose server stopped mid-move stops holding restores after an hour.

To recover, open Queue in the source workspace on the current build, select **Rejected**, and find the person or search for `moved to` in the notes. Search every other workspace for the person, not only the destination named in the note: overlapping moves can replace that note, and it does not prove whether an import succeeded. If another workspace holds the intended row, leave the source rejected. If you cannot establish where the person landed, leave it rejected until the move is reconciled. Only after confirming the move failed and no other workspace imported the person, if you want to send from the source, open the source row, review its current recipient, channel and draft, then approve it again. This records a new approval against the revision you just read; it does not recover the earlier approval automatically.

## Conventions, for anyone querying the files

- **Timestamps** are text, in UTC. Compare across columns with `julianday()`.
- **Money** is USD. Caps and totals are compared in whole cents.
- **Receipts** keep the envelope and identifiers (ids, cost, message and thread ids), not the tool's output. Contact lookups and mail orders are kept whole.

## Size

`doctor` says when more than 20 MB of old receipt payloads could be trimmed. `compact-receipts` shows what it would remove; `compact-receipts --apply` removes it and shrinks the file. Stop that workspace's dashboard first.
