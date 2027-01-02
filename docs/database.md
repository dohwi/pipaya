# Database changes

The server keeps its state in one SQLite file. The schema and its migrations live in `server/src/db.ts`; read this before you touch them.

## How migrations run

- `openDb()` sets the pragmas (WAL, `foreign_keys = ON`, ...) and then calls `migrate()`.
- `MIGRATIONS` is an ordered array. Step `i` brings the database to `PRAGMA user_version = i + 1`.
- Each step runs in its own transaction together with its version bump: it is applied completely or not at all.
- A step is either a SQL string or a function `(db) => void`.
- There are no down migrations.

## Adding a step

1. **Append to the end of `MIGRATIONS`.** Never reorder, remove or edit a step that has reached `dev`: canary users have already run it. A step that is no longer wanted becomes a no-op that keeps its place.
2. **Make it safe to run again.** Use `CREATE ... IF NOT EXISTS`, `DROP ... IF EXISTS`, and the `addColumn` / `dropColumn` helpers instead of a bare `ALTER TABLE`.
3. **Say why** in a comment above the step, not only what it does.
4. **Give new columns a default** or allow `NULL`, so existing rows stay valid.
5. **Tie rows to their session** with `REFERENCES sessions(id) ON DELETE CASCADE` when they should disappear with it.
6. Update the reading and writing code (`store.ts` or the module that owns the table).

If two branches each append a step, both get the same version number. Whoever merges second must rebase and move their step to the end. If builds with both layouts were already used, add one more step that reconciles them (see the `extension_execution` / `previews` step).

## Nested session lookup

The partial `sessions_open_children` index covers non-root open sessions only. It accelerates `listed_under` lookups without indexing transcripts or touching the existing `(closed, updated_at, id)` cursor index. The migration is additive and replayable; older builds can ignore the index.

## Goal checkpoints

`session_goals` holds one optional progress and next-step pair, plus an optional automatic stop reason. Older rows start with none. Pause, restart and budget changes preserve the checkpoint; changing the objective or starting a fresh goal clears it. Resuming clears the stop reason. No transcript or raw provider error is copied into these columns.

## Working folder history

`session_workdir_changes` anchors each effective switch immediately before the next message sequence. The increasing ID orders multiple changes at one boundary. These records are not model messages. Native media reads can match an upload’s directory hash against prior working folders since the last permanent home change. A home change records the old and new homes, not a temporary override. Nullable actor metadata keeps legacy rows unattributed. Peer changes keep the original handle for display and session ID for navigation, even if the handle is reassigned. A fork copies its prefix; a transcript rewind removes markers after the boundary without moving the working folder. Session deletion cascades. Existing chats start with no markers; an initial folder is not a move.

`session_settings_changes` anchors one confirmed agent change per row with the same sequence, fork, retry, rewind and deletion rules. It stores only the changed keys and bounded scalar values. Shortcuts, terminal, footer and connection preferences are recorded by key, never as full objects or free text. Pending requests, device reports and skipped reasons are not part of the transcript.

## Remote session ownership

`peer_origin` ties remote delete authority to the creating server identity and sender session ID, not to a name or `parent_id`. Insert it in the session creation transaction only when both identities are known. Never backfill old sessions or copy the row to forks or replacements. Closing preserves the row; deleting the session cascades to it.

## One server per database

Starting a server changes the database: runs left active are finalized as interrupted, and due schedules fire. `index.ts` therefore calls `lockData()` (`server/src/data-lock.ts`) before anything opens the database. It holds a lock on `pipaya.db.lock` for the life of the process, and the system releases it however the process ends. A second server waits 12 seconds, long enough for one that is stopping, and then exits with an error.

Do not delete the lock file while a server runs, and never open it from the server process: on Linux and macOS, a process that closes the file again gives up its own lock.

## Undelivered input

`queue_drafts` (v69) journals waiting client submissions separately from `active_runs` and transcript history. A row holds the original text and attachment bytes, not prompt decorations, file paths added by the server or an authorization to run. Object identity links it to a live message even when texts repeat. Delivery removes it in the transaction that saves the user turn or promotes a deferred prompt to `active_runs`. Cancellation and explicit stops retire waiting copies. On startup any remaining live rows become non-executable recovery copies, including those left during compaction. They survive another restart until acknowledged or the session is deleted. There is no backfill from events: those may be pruned and do not contain the attachments.

## Storage maintenance

Successful built-in image reads keep previews live but omit more than 1 KiB of base64 from new message writes. History and forks retain the file path, metadata and a notice that a new read would show the current file, not a snapshot. User attachments and non-file tool images are unaffected by this write policy.

At startup and every six hours the server scans closed sessions last updated over seven days ago. It replaces inline tool-result images with placeholders, preserving user attachments and text. Each slice reads one payload at a time and resumes after its last committed key, checking eligibility again. The cursor is in memory: restarting repeats the scan safely. Incremental vacuum continues in small batches while it makes progress, even after the scan ends. Between sweeps, a one-minute check starts the same incremental reclamation when at least 16 MiB of unused pages accumulate. It does not scan messages or change retention. SQLite limits the retained WAL to 8 MiB on reset. Shutdown cancels pending batches.

`tool_previews` (v68) holds only small metadata for newly saved large single-text tool results. The source is still `messages.data`. Pages, MCP receipt replay, per-session usage and context metadata can use the preview without reading the full output. A projected row represents one text block; its UTF-8 byte count contributes only after the compaction boundary. Archived tool lookups match the preview ID but return the original row. The cross-session delegate graph keeps its partial-index predicate on the original data. Older rows, forks and writes from an older server fall back to normal decoding; there is no backfill. An update invalidates the preview and a delete cascades. New writes save both in the same transaction. Exact output, model context, search and exports still read the original.

On each open, a missing event-log prefix advances the replay floor conservatively, even after an older binary ran retention on the same file. An empty log uses the last assigned ID. Interior holes do not advance the floor, and an existing higher valid floor is preserved. A malformed floor or one outside the assigned ID range is reset to the current head: older cursors must fetch a snapshot, but the fresh cursor can stream immediately. Replay cleanup records the highest discarded event ID in local settings in the same transaction, never in imported settings. `SessionStore` starts a connection-local graph change counter only after the first graph query; its temporary triggers roll back with writes and disappear on close. SQLite `data_version` covers other connections. No committed cache is served inside an open write transaction.

## Protecting existing data

- Prefer additive changes. Deleting or rewriting rows needs a reason in the comment and a test that shows which rows survive.
- **Rebuilding a table:** SQLite cannot change a constraint in place, so the table is copied, dropped and renamed (see the `events` step). With foreign keys on, `DROP TABLE` first deletes the table's rows, which cascades into tables that reference it. `events` is safe because nothing references it. Do not rebuild `sessions` this way. `PRAGMA foreign_keys` has no effect inside a transaction, so a step cannot turn it off.
- Steps run synchronously before the server listens, and the desktop app waits only 20 seconds for its server. Keep heavy work out of them; `convertToIncrementalAutoVacuum` shows how to defer it until the server is idle.

## Older and newer builds

- An older server does not refuse a newer database: it finds no steps to run and uses the file as it is. Removing or renaming a column, or tightening a constraint, can therefore break a downgrade.
- Stable and canary use separate data folders, so a canary migration does not touch stable's database.
- A new canary imports stable's configuration through `server/src/seed.ts`, which copies the columns both sides share. A new configuration table is not copied until it is added there. The `approval_mode` setting stays local: replacing the tool list clears a previous Off preauthorization. Legacy `cli_restriction:` rows are local and never grant authority. No new rows are written. Deleting the chat or explicitly enabling `ask_user` for it as the owner removes its legacy restriction atomically. See [canary.md](canary.md).

## Tables outside `MIGRATIONS`

A few modules create their own tables when they are constructed, e.g. `connection-keys.ts` and `acp/legacy-tty.ts`. Use `MIGRATIONS` for new tables.

## Tests

`server/test/migrations.test.ts` already checks that every step can run again without changing the schema, and that a new database ends at the latest version. For a step that changes existing rows, add a test that:

1. opens `openDb(":memory:")` and inserts rows in the old shape,
2. runs the step,
3. checks both the changed rows and the rows that must stay the same,
4. runs it a second time.

```sh
cd server && bun test test/migrations.test.ts
```
