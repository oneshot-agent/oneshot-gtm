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

A ledger records its schema version. Opening an older one runs the missing migrations in a single transaction, so a crash leaves it on the old version, not half-migrated. A ledger written by a newer build is never downgraded.

Queue revisions are protected by database triggers even when an older build shares the ledger. An approval stores the revision it was written against in `approved_revision`, which is cleared when the row leaves `approved`. A build from before revisions stores none, so the database refuses every approval it writes (`approval requires the reviewed row revision`) and the row stays as it was: after a rollback, or while an older server still shares the ledger, approve from the current build. The same build rewrites a row without moving its revision, and takes the database's change count as the answer to whether a guarded edit was stored. A trigger that moved the revision for it would raise that count, and the build would report a conflict for an edit it had made. So the database refuses, before anything is stored, that build's edit to the draft or details of a row that is not sent and has no send in flight (`queue edit requires the current oneshot-gtm build: upgrade to change a draft or details`): make the edit from the current build, and upgrade every process that shares the ledger. That includes a found phone number on an approved row, and the details of an unsent row that the older build would refresh after sending the same person an intro outside the queue, which then stays unsent. What that build still writes: a channel switch, which moves the revision and returns an approved row to `pending`, so no drain, old or current, sends content its approval did not cover; the refusal a send in flight leaves on its row; a send it completes, recorded as sent with its approver and review time; and anything on a sent row or a phone lookup's status marker alone, stored with one change reported and the revision and approval left as they were. A failed workspace move restores an approval only onto the revision the row carried when the move reserved it; a row changed meanwhile comes back `pending`. Unresolved sends are stored as `status = 'uncertain', unresolved = 1`, so older workers still hold them. A database guard refuses their retry or acknowledgment; use the current build's [receipt-based resolution](./sending.md#required-thread-retry-keys) to resolve a legacy reply with acceptance evidence.

## Conventions, for anyone querying the files

- **Timestamps** are text, in UTC. Compare across columns with `julianday()`.
- **Money** is USD. Caps and totals are compared in whole cents.
- **Receipts** keep the envelope and identifiers (ids, cost, message and thread ids), not the tool's output. Contact lookups and mail orders are kept whole.

## Size

`doctor` says when more than 20 MB of old receipt payloads could be trimmed. `compact-receipts` shows what it would remove; `compact-receipts --apply` removes it and shrinks the file. Stop that workspace's dashboard first.
