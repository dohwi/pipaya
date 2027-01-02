# Architecture

How the pipaya server and client fit together, and where to make a change. This is a map: details live in the code and in the documents linked below.

## Overview

```
client (Svelte, web or Tauri) ── REST: commands, settings, history ──▶ server (Bun, Fastify)
                              ◀── SSE: events ───────────────────────  │
                                                                       ├─ SQLite (sessions, messages, events, settings)
                                                                       ├─ pi agent loop ──▶ model APIs
                                                                       ├─ agent CLIs over ACP (child processes)
                                                                       └─ MCP servers, server extensions
```

- The server owns runs and schedules. Disconnecting every client does not interrupt a run, but quitting the desktop host stops its bundled server. The in-app updater checks that server for restart blockers before download and again before installation (see [desktop.md](desktop.md)).
- Clients show state and send commands. Several can be connected at once, so a change made on one must reach the others through an event.
- The server serves no UI. The desktop app bundles its own copy of it ([desktop.md](desktop.md)).
- The core stays small. A feature for one purpose belongs in an extension (`server/builtin-skills/pipaya-*-extensions`).

## One message, end to end

1. The composer calls `POST /sessions/:id/messages`. `/mcp:name` references use the footer’s connected-server snapshot for completion and `shared/mcp-mentions.ts` for parsing. Sessions check readiness again before adding a hint, without loading tools or changing permissions. Model picks travel as `$[provider/model]` text, not executable commands. The composer, sent messages and server share `shared/model-mentions.ts`; see [delegation](delegate.md) for policy and fallback behavior.
2. `SessionManager.send()` removes duplicates by `clientRequestId`, runs commands and extension `input` hooks, and adds attachments and hints.
3. If the session is busy, the message is queued as a `steer` (joins the current run) or a `follow_up` (waits for it). Otherwise `run()` starts. A client targeting a specific run echoes its ID from `run_started` or the status snapshot. The server deduplicates accepted requests first and checks the target before processing input and again after hooks and uploads. A different active run returns `409 run_changed`: keep the draft rather than retrying as a new prompt. Older clients and servers can omit the ID.
4. `run()` records the run in `active_runs`, publishes `run_started` and calls the agent: pi's loop, or `AcpAgent` for an agent CLI. Before pi's loop, `autoCompact()` compacts when the context plus the messages about to be sent reaches the threshold; between turns `compactMidRun()` does the same.
5. Agent events reach `onAgentEvent()`. Streaming text goes out as `message_update`. Tool progress is live-only; the session snapshot retains the resolved model and thinking level for each running `delegate` so a late joiner can restore the card. A finished message is saved with `store.appendMessage()` and then published as `message_end`.
6. Before API requests, `image-guard.ts` checks image framing even for small pictures and replaces truncated images with notes in the request only. After a size, picture-count or explicit input-image EOF refusal, `run()` can retry without older pictures, keeping current user attachments and stored history. Other recoveries follow in order: another CLI account, compaction, fallback model. CLI chats use only the account switch.
7. Once retries are exhausted, a failure parks unconsumed client input for manual recovery, even if its sender is offline. An explicit stop instead returns it to the sender via `message_dequeued`. Queue snapshots, events and cancellation carry the same client request ID as the delivered user message. The client uses it to associate attachments and replies with the right input; legacy rows fall back to mode and text. Shutdown leaves the journal intact for startup. Only a successful run drains deferred commands. A native loop stop keeps its queue for resume even when reported as a failure.
8. In the client, `ServerLink` receives each event, the store updates lists and badges, and `ChatState.apply()` updates the open transcript. A question belongs to one pending call and request timestamp. Concurrent duplicates are refused; when a CLI reuses an ID later, completed cards keep their earlier results and only the latest card can show a pending question.

For repeated requests, `context-pruning.ts` reuses the cleared text and byte count for an unchanged tool block, and `image-guard.ts` reuses the hash of unchanged image data. Both use weak block keys. Pruning applies previously cleared entries in the eligibility scan; only newly eligible entries wait for the batch decision. The request still checks the recent-turn boundary, spill path and current image limits; hook-visible replacement blocks are not shared across requests.

The before-prompt and between-step checks use one model record and skip preparation below the configured lead band; neither changes the threshold or recent-history budget. Close to the threshold, `CompactionAhead` (`compaction-ahead.ts`) writes the next summary in the background, and `compact()` uses it when it is due. It lives in memory only, publishes no events and is dropped when the summarized messages, the previous compaction, the models or the settings change. It never holds up a chat: it takes a slot of the connection only when one is free (`givingWay()` in `concurrency-gate.ts`) and gives it back when any other call has to wait. `compact()` first publishes `compaction_started` and waits for a summary still being written, then checks it and stores it with no `await`, event or model look-up in between, since those can run extension code; otherwise it plans from the current settings and runs `session_before_compact` as usual. The tokens of each reply are stored at once by `store.addCompactionUsage()` as a `session_compactions` row that repeats the latest compaction (`upto_seq` -1 when there is none), so they count whether or not the summary is used; `addCompaction()` moves them to the compaction when it is.

Custom API chat requests take model and connection slots before `connection-keys.ts` selects a key. Provider metadata, proxies, key rows and the primary credential commit together before queued requests are woken. Each key row carries its own optional cap across models on that connection. It follows the key ID on reorder; removing the limit makes that key unlimited. When all eligible keys are full, waiters reload the key list and recheck the origin on wake. Optional round robin remembers the last assigned ID in memory per CLI or API connection, across models. Retries do not advance the cursor. Images and discovery keep their one-key path.

A model request that fails before any content is repeated for about 90 seconds (`withUpstreamRetry()`). If it still fails with a network or gateway error, the server checks whether its own machine is offline: TCP connects, without sending data, to port 443 of Cloudflare DNS (`1.1.1.1`, `2606:4700:4700::1111`) and Google DNS (`8.8.8.8`, `2001:4860:4860::8888`). One success means online, and the error stands. Otherwise the run waits, checks again every 15 seconds and repeats the request once the connection is back, for up to 6 hours per request; clients get `run_retrying` with `offline: true`. The check never runs without such a failure, and it is skipped (the error stands) for a private server that failed by itself, when the connection or one of its keys has its own proxy, or when `HTTP_PROXY`/`HTTPS_PROXY` is set. When in doubt the error stands: an unneeded wait would block a run for hours. A connection that comes back after the 6 hours does not start new retries. Subagents and one-shot helper calls do not wait.

Repeated tool calls, cycles and identical tool errors end the run as a retryable error, not a user abort. `run_limit` explains the stop; `run_finished` drives the normal failure notification and unread mark. Intentional budget and turn caps remain pauses. A repeated `bash_job` output read of the same live snapshot waits briefly for output or exit unless the caller supplied `waitSeconds`. Only actual waits are exempt from repetition checks; implicit waits on a silent job are bounded.

A server that died during a run finalizes it at the next start (`recoverInterruptedRuns()`). Separately, `queue-drafts.ts` parks undelivered client input for manual recovery, including a queue between runs. Status and `queue_recovery` carry only a count and the first draft ID. The composer fetches one draft on demand and never runs it or merges it into other work. Only a verified local draft write or explicit discard acknowledges that copy. A missed acknowledgement can offer the same draft again; it cannot cause a send.

Account limits are memory-only. Ordinary reads join any refresh already running; extension polls may use a cached snapshot while it runs. A pi subscription reading received from a chat takes precedence over an outstanding endpoint request. Both usage routes assemble the response from current cache entries after all accounts finish, so a slow sibling cannot restore a discarded reading.

### Goal continuation

`goals.ts` keeps the latest agent checkpoint outside the transcript. The next API run or CLI prompt gets the verified progress and next step as escaped notes, not instructions or consent. A checkpoint never starts a turn or rewrites an in-flight prompt. A user revision detaches the old run from the new objective: it cannot charge usage, recreate a cleared goal or transfer its failure. Explicit stop and shutdown still take precedence. Three consecutive empty automatic runs or three identical replies without other work stop the loop. Reading the goal or repeating the same checkpoint does not count as work. The server records a reason code rather than copying errors into the goal; the client explains it after refetching on `goals_updated` or reconnect.

### Model instructions

`context.ts` discovers common and [model-specific instructions](model-instructions.md) together. It reserves the common budget before interleaving matches, using the same bounded reader and canonical paths. `model-instructions.ts` validates YAML nodes and compares literal ID segments. `SessionManager` binds the resolved API target at run boundaries and retries on another model; live context diagnostics reuse that set. CLI sessions bind the live ACP model at prompt time and CLI delegates use their launch model; both add only model-specific files. The prompt fingerprint covers only rendered paths and bodies, never selectors or diagnostics. The stored snapshot still supplies the base prompt, tools and home cwd, not model choices or a rule database.

This belongs with common instructions: `before_agent_start` can replace or append a prompt but does not run at every fallback or delegate and cannot interleave scopes or account for the shared budget. A new extension hook would duplicate that lifecycle for a single consumer. File transport stays in extensions, outside the core.

Keep the chat's stable instructions and tool schemas small. Put detailed option lists in a tool's read-only result when a read is already part of the workflow (for example `app_settings` → `show`). Separate helper calls build their own prompts: label, group, suggestion and compaction overrides replace only the editable body, not the output or untrusted-input rules. `system-prompts.ts` reuses these builders for the context inspector. A handoff uses the system model when available; snapshots and failed summaries use bounded history instead. Neither authorizes actions in the new session.

System prompts and applicable instruction files are part of the initial context. Tool discovery must not gate their inclusion.

### On-demand built-ins

Native chats apply `builtin-load.ts` after tool selection and switches. Coding, approval, goal and coordination tools stay directly available. `builtin_load` advertises eligible management tools and records names only; the next model step gets the original definitions through the normal tool plan. It never dispatches a nested call. Explicit session overrides set to on and extension replacements stay direct. A conflicting extension name disables this optimization. CLI bridges and subagents keep their own catalogs.

The context inspector and the agent use the same plan. For an unloaded session the inspector collects successful `builtin_load` results in the same revision-checked pass as read-file history; live agents use the in-memory transcript. Successful load results in the retained transcript determine visibility, so a fork, rewind or compaction keeps only the loads in its remaining history. Tool switches and normal dispatch checks still apply. Remote MCP discovery is independent.

## Events

`EventBus.publish()` (`server/src/events.ts`) is the only way to tell clients something.

- **Persisted** events have an increasing `id` and are replayed after a reconnect (`?after=` or `Last-Event-ID`). They are kept for 24 hours; messages are stored separately.
- **Ephemeral** events have `id: 0` and are never replayed: text deltas, tool progress, CLI state. If a client needs that state after a reconnect, it must also be readable over REST.
- SSE and WebSocket streams send the first text, thinking or tool argument fragment immediately. Only subsequent fragments in the same session, block and delta type can be combined, for up to 8 ms or until the size threshold or another event. Raw subscribers still receive every fragment.
- The client reads the event boundary **before** listing sessions, then opens the stream from that boundary. Catalog reads run independently: conversations can open while a model list is slow, but a send cannot rely on stale choices. Authentication and compatibility failures still block the link.
- A reconnect normally replays from the last delivered id and calls `catchUp()` for live state. Clients opt into a retention floor in the activity snapshot and a `replay_reset` control frame on the stream. An expired or rewound cursor triggers a fresh snapshot; `lib/chat-recovery.ts` refreshes visible transcripts, retries failures, and defers hidden ones until opened. Numeric gaps alone are not evidence of expiration: filters and session deletion also skip ids.
- On mobile, replay and delayed frames update conversations without repeating alerts. The first stream ping dates the replay boundary; later pings help distinguish a suspended socket from clock skew. After a long background stay the client refreshes activity even when the socket answers. Unread marks are live-only: a concurrent read or close wins for its session, without discarding other sessions’ marks when run events race the snapshot.
- Loading or reconnecting a transcript never acknowledges it. On Android, `scripts/prepare-android.ts` reports the resumed activity’s real window focus separately from keyboard focus, which the WebView may keep in the background. Until that signal and page visibility agree, the client sends no readable sessions and plays no in-app cues. Live OS delivery remains independent. Only the focused, loaded transcript counts as read. A covering drawer, full file tab, graph or modal blocks reads; a live quick look replaces the underlying chat. Mobile focus can go stale before a blur reaches the server, so a new result needs a subsequent focused report, independent of the OS alert throttle. Presence reports include server switches in their ordering. During a drawer drag, a zoom change or a notification jump, neither an obscured pane nor an old keyboard focus target counts as a read.
- Live notification receipts stay valid through the per-session delivery queue. Recheck before each phone send; a late receipt cannot recall a send already handed off. A slower client permission check must not replace a newer notice from the same chat. Closing a chat cancels outstanding alerts. Match question and completion cancellations separately and withdraw only the affected Android delivery; stopping the server is not a read.

CLI forks seed a fresh conversation from the copied prefix using a bounded, local handoff note. CLI `/btw` requires an explicit match to the configured system model and sends at most 12,000 characters of recent transcript text plus the question, not the CLI's tool payloads or images. API side questions retain their projected context but omit thinking blocks.

For a new chat or fork, `EventBus.commit()` stores the session, any copied history and the replay events in one synchronous transaction. It delivers `session_created` and then (for a branch) `session_forked` only after commit. A listener can read the branch immediately; a failed copy exposes neither a row nor an event.

For a new chat, `POST /sessions?view=chat` can return an initial snapshot with the session, avoiding two more reads before the composer is ready. Only a newly created, idle, empty chat qualifies. The client uses it only on the same live stream if no event for that session except creation arrived during the request. Retries, concurrent changes and older servers use the usual transcript and detail reads. The snapshot never enters the session list. On the tab strip and sidebar a short mouse rest or primary press can prefetch one transcript; this does not focus a pane or mark a chat read. A longer hover in a focused window can also initialize one idle CLI transport for a cold returning tab, without loading its conversation or sending input.

An explicit new chat passes its ID to the pane for one render only. The empty landscape can play its entrance without delaying input or replaying on tab switches, folder replacements or restoration. Reduced motion keeps the original still artwork.

Message buttons, `/fork` and the branch shortcut share a confirmation before launching a branch or opening a rewrite draft. Deleting the source is opt-in for each persisted fork. The client waits for the new transcript to open, then uses a guarded endpoint, never an unconditional delete. The client requests the revision when confirmation opens. The server checks that revision, the idle source, the matching tool permissions and model settings, copied prefix and identical archived image content, and retains sources with session-local tool output; an unsupported server or a failed check leaves the original intact. Rewriting the first message creates only a local draft and never deletes its source.

The client guards interactive launches before waiting for a connection or a POST. Navigation cancels the right to take focus, not a write already in flight. For a manual retry after an uncertain new-chat or fork response, the client reuses a request ID. `SessionRequests` matches it to the caller, source and input, not just the source: two intentional branches are still independent. This is bounded, in-memory retry protection (up to five minutes), not a guarantee across restarts. Older servers ignore the optional ID.

Work status offers manual batch continuation for visible failures, including runs interrupted by server shutdown or a crash, but not user stops. Reading a chat clears an inbox mark, not its eligibility: the server checks the stored error tail and latest run outcome, then rechecks readiness and history revision on each request. Native sessions retry the failed reply, CLI sessions receive a continuation prompt instead of replaying actions, and usage-limited goals resume through the goal manager. A reset time only gates availability; it never starts work.

To add an event, add its name to `server/src/shared/events.ts`. `EventSource` delivers only names registered there. Then handle it in the client and decide what happens to a client that missed it.

## Server (`server/src/`)

| To change | Start at |
|---|---|
| Startup, wiring, shutdown order | `index.ts`, `app.ts`; one server per database in `data-lock.ts` |
| An endpoint | `routes/`, with its schema in `schemas.ts` |
| Sessions, runs, queue, recovery | `sessions.ts` |
| Native media input | `media-input.ts` matches each upload’s directory hash against the session’s permitted working folders, so temporary moves do not redirect or invalidate media. New media references pin the resolved upload directory inside the working folder, including existing internal links. The model destination and original bytes must still match. `media-stream.ts` keeps private video calls within one Responses exchange and carries decoded excerpts across ordinary tool turns by attachment ID. `sessions.ts` releases the run budget and excerpts on settlement or forced stop; they never enter the transcript. |
| Reading and writing sessions and messages | `store.ts` |
| Schema and migrations | `db.ts` ([database.md](database.md)) |
| Built-in tools | `tools.ts`; permissions and blocked commands in `guard.ts`. Refusals identify the matching rule; admin handoff has fixed checks independent of the user’s bash switches. `sessions.ts` distinguishes session overrides from server defaults. The optional `independentApproval` question hint describes a server confirmation independent of `ask_user` (including session home changes); only server-side question policy authorizes answers. |
| Generated images | `image-generation.ts` saves original files, then uses the resize worker for smaller inline previews of large PNGs. Live results share a 512 KiB base64 budget per call. For successful file-backed generations, new history writes keep at most 1 KiB of inline base64 in total; above that, history and subsequent forks keep the saved paths and text instead. Edits by path use the original. |
| Attached files and images | `uploads.ts`; serving files in `routes/file-routes.ts`. Only explicit downloads bypass the preview size cap. `lib/file-download.ts` reads bounded authenticated ranges in order, checking offsets, lengths and the original ETag before saving. Retries never repeat a write. |
| Workspace tree and trash | `routes/workspace-viewer-routes.ts` pages directory listings for the tree and folder preview. `routes/workspace-entry.ts` stages bounded folder copies before publishing, refusing links and `.git` rather than skipping content. A ZIP download snapshots one versioned subfolder into bounded memory, rechecking the root and rejecting links or unsupported contents instead of publishing a partial archive. Trash requires confirmation of the contents and uses a single rename to preserve the whole tree for undo. Separate mounts (as in `compose.yaml`) prevent that move. |
| Searching a transcript, listing its pictures and videos | `transcript-search.ts`, `transcript-media.ts`. Gallery and linked-result pages merge indexed chat roles in descending sequence order without loading tool output. Each message stays on one page. |
| Assistant image history | `session-media.ts` captures local Markdown images asynchronously (two jobs at a time). Chat, gallery, zoom and save prefer the session, message sequence, timestamp and path snapshot. Ordinary file requests still read the workspace first. Content hashes reuse bytes within a session; recent duplicates and forks use hard links where available. Session deletion releases its copies. Up to 8 MiB is kept verbatim; larger raster sources up to 25 MiB may be reduced. When capture is unavailable, older path-only archives or the working file can still be shown. |
| Image previews | `preview-cache.ts` shares bounded cached and in-flight previews between requests, keyed by file version or inline content and requested size. The resize worker uses native JPEG and PNG scaling where available; Photon handles alpha checks and fallback formats. Originals bypass the preview cache. |
| Environment of child processes | `child-env.ts` |
| Stopping work when its client leaves | `client-gone.ts`; `idle-sockets.ts` notices it (Bun reports nothing once a request body was read) |
| Models and connections | `models.ts`, `configuration.ts`, `connection-keys.ts`, `refusal.ts` |
| Retries and fallback | `upstream-retry.ts`, `fallback-model.ts`; waiting for the internet connection in `internet-check.ts` |
| Context size | `compaction.ts`, `compaction-ahead.ts`, `context-pruning.ts`, `context.ts` |
| Agent CLIs | `acp/` ([acp-internals.md](acp-internals.md)) |
| Subagents | `subagents.ts` ([delegate.md](delegate.md)) |
| Messages between sessions | `peers.ts`, `peer-batches.ts`, `peer-inbox.ts` |
| Schedules and goals | `scheduler.ts`, `goals.ts` |
| MCP | `mcp.ts` defers by count or declaration bytes. Discovery and guide-only reads do not consume schema slots. `sessions.ts` budgets explicit and deferred schemas together and restores load receipts in order via `store.ts`. It walks backwards to the newest reset, even an empty one, and reads guide and instruction receipts in one pass without transferring guide bodies to JS. `mcp-json.ts` strips redundant field labels and compacts JSON text before truncation. `mcp-tool.ts` manages servers; `mcp-skills.ts` serves skill metadata. |
| Extensions | `extensions/` (`host.ts`, public API in `types.ts`) |
| Login, devices, access | `auth-policy.ts`, `device-tokens.ts`, `pairing.ts`, `http-hooks.ts` |
| Custom model settings | API connections are curated lists. Reads, startup and CLI polling never import models. Explicit discovery previews changes in the form; saving commits availability and rows together. Forms echo a revision of the saved metadata, availability and key list (order, labels, caps, primary presence and masked proxy URLs; never secret material or cooldowns). Stale forms fail without overwriting another editor; revisioned saves and agent edits recheck references before removing IDs. Explicit refresh merges new IDs and marks missing upstream IDs unavailable without touching tuned fields. `server-settings.ts` exposes metadata only; `sessions.ts` requires an interactive turn and checks the owner policy before each mutation. Only an authenticated owner composer send can start an auto-approved turn; mixing other senders or disabling automatic approval revokes it. The `ask_user` switch alone cannot authorize a write. `configuration.ts` rechecks before commit, and a provider event invalidates model caches. |
| Stable → canary | `seed.ts` handles first start and owner imports; `seed-icons.ts` previews and imports data-folder item icons with server settings. See [canary](canary.md). |
| Icons of MCP servers, skills and roles | `item-icons.ts` (the PNG files, for the app's `/tool-icons` and the agents' `server_settings` → `icons`), `icon-tile.ts` (draws a shape from `shared/icon-shapes.ts` as PNG) |
| Sidebar: agent tool, chosen icons | `sidebar-tool.ts`, `sidebar-icons.ts` (kept apart from the `sidebar` client setting, which older clients replace as a whole; also serves a folder's `.agents/icon.png`) |
| Code shared with the client | `shared/` (no server dependencies) |

### Remote peers

`tools.ts` routes qualified handles to the registered network provider only. `peers.ts` stamps the real sender and hop depth. The provider authenticates the source, checks permissions at the destination and passes the source ID separately to `localPeer`. The destination revalidates options, limits writes by source and globally, and dispatches locally without forwarding. Only explicit pre-dispatch refusals are safe to report as undelivered. Never classify an error from a mutation as a failed preflight.

Managed creation resolves the requested directory on the destination, relative to its default working directory or home (`~/`). Check raw path segments before normalization, then check the real, existing directory against workspace policy. Only management replies expose paths: `get` distinguishes the home from the current worktree and effective tool directory. Plain creation and list replies remain path-free.

Remote messages give the receiving agent an explicit server and session for replies, even if a local group has the same name. Remote `notify:true` adds a best-effort reply request to the message, not a watch or a new wire option. The sender checks the final message length before dispatch. Send receipts reflect the accepted queue mode. At the hop limit, only an explicit, management-authorized `wake:false` can still deliver mail without starting another run.

Plain remote reads count visible dialogue, not tool-only rows. Multi-message scans stop with a notice after a bounded lookback; a single-message query can still reach the latest visible text. Multi-row detail reads still count tool calls and results.

A remote session becomes visible before its first prompt is delivered. If delivery fails, remove it only while idle and empty, with no queued input or passive mail. A user may already have started work in it. The sender gets an uncertain result either way.

`peer-batches.ts` keeps remote and local follow-ups apart. Both carry hop depth through consumption, but a remote prompt must never drain local inbox mail. `sessions.ts` selects question guidance by the origin of the consumed prompt rather than the run’s notification origin. A peer follow-up in a user run therefore receives peer guidance without acquiring user permissions. Remote answers require the built-in `ask_user` marker and a matching pending tool call; extension questions and approvals are not eligible.

### `sessions.ts`

It is large because it coordinates everything around a run. The main entry points:

| Method | Role |
|---|---|
| `send` → `sendInnerBody` | Accept, queue or start a message |
| `run` | One run from start to `run_finished`, with recoveries |
| `onAgentEvent` | Store and publish what the agent does |
| `ensureLive` / `ensureAcpLive` | Build the in-memory session (`Live`) |
| `toolContext` | What the built-in tools may use |
| `abort`, `dispose`, `shutdown` | Stop and clean up |

Put new logic that can stand alone in its own module and call it from here, as `goals.ts` and `session-describer.ts` do. After every `await`, assume the session may have been closed, stopped or changed, and read it again.

The five-minute sweeper keeps up to 12 recent idle native sessions and four idle CLI sessions warm. Surplus sessions qualify after one idle interval, the rest after 30 minutes. It releases in-memory agents, not saved chats. Active or queued work, pending input, background commands, ongoing account moves, goals and clear/rewind operations prevent eviction.

Concurrent workspace viewer reads on the same root share in-flight Git requests by operation, and filename searches by query. No completed snapshot is cached and no write joins the read pool.

## Client (`client/src/`)

Cold opens request the last 12 messages without expanding an entire tool loop. A split turn gets an earlier page in the background. A restored scroll depth, refresh or explicit history jump still uses whole-turn paging. Consecutive assistant steps in a running turn can reuse settled rows after checking their structure; markers, extension entries and replacements use full reconciliation. Highlighted code uses a bounded per-window cache keyed by exact source and grammar, reset on grammar registration.

`lib/nav.ts` groups tabs by the chat home (`cwd`), respecting explicit nesting, split tabs and scheduled chats. `workDir` is for execution (`activeDir` or `cwd`), never project membership. A working-folder switch leaves home and instructions alone. `SessionWorkdirs` commits the override, its transcript marker and both replay events together. Session detail restores markers after reconnect; the client deduplicates by ID, not path, and never adds them to model context. The server owner can adopt the displayed working folder or confirm a browsed destination for an idle chat. Worktree shortcuts remain temporary. The server checks the expected home and override, records the actor and permanent move in the same commit as both events, and uses the same transactional context refresh and CLI safeguards as an approved peer home change.

When closing a chat in the client, `SessionCloseGuard` snapshots the nested conversations from the unfiltered sidebar. Follow `listedUnder` links, not fork ancestry or the flattened split-tab host. A single confirmation covers the selected rows and their work, pins and schedules. `AppStore` closes only those rows, children first, without deleting empty conversations. A new risk or failed close stops the sequence; completed closes remain resumable.

`app_settings` attaches a server-side callback to the pending device request, not to the tool's wait. A device acknowledgement can arrive after the tool times out. Only the requesting chat gets a marker, committed with its replay event. The app compares its state before and after applying the request; the server intersects the acknowledged changes with requested, applied keys. Older clients confirm keys only. The chat merges these markers with folder changes at message boundaries, outside the message reducer and model context.

In a tiled group, `AppStore.splitLayout` omits sessions in separate windows on this client. The sibling fills the gap until the window returns. `GroupView` and pane navigation use that view, but group membership, swaps and saved resizes use the full tree. With no local pane left, keep the window controls available. Single-pane and full modes do not collapse the group.

`lib/workdir-picker.ts` and `lib/project-workdir-picker.ts` put commands in `PaletteSpec.actions` outside the searchable folder list. Revealing the current choice clears the local filter without committing a move. Other actions close the palette before opening a browser or confirmation, or applying a selection.

| To change | Start at |
|---|---|
| REST calls and the event stream | `lib/api.ts` |
| Connection, snapshot, reconnect | `lib/server-link.svelte.ts` |
| Sidebar tree | `lib/projects.ts` → `sidebarTree`: keep a header even for one Git checkout. Manual membership and explicit opt-outs win, followed by Git. Other confirmed folders share one `section` under their outermost listed plain ancestor. A section controls folds, reveal and keyboard traversal; child headings and their conversations share a single fixed inset regardless of path depth. A sole checkout shares its repository header and fold; `FolderTabs` renders the same list for inline and regular folders. The rail follows the same order. A folder never acquires its descendants’ tabs or working directories. `SidebarState` carries forward local standalone folds once repo membership is known; folder pins keep empty folders and tab pins order tabs within them, never pinning ancestors. |
| Chosen sidebar icons | `lib/server-link.svelte.ts` refreshes the server-local map on full and warm opens as well as change events. `components/shell/sidebar/ProjectMark.svelte` retries missing pictures on reconnect using `lib/model-icon-image.ts`’s per-server blob cache. Gallery pictures keep their shape and optional colour alongside the PNG so the picker can reopen on the saved selection. Failed reads do not reset the choice. |
| App state and actions | `lib/store.svelte.ts`, `lib/store/` |
| Lists and badges after an event | `lib/store/event-handler.ts` |
| The open transcript | `lib/chat.svelte.ts` |
| Expanding work history | `WorkBox.svelte` skips height animation for large boxes and bulk toggles. Completed tool rows reserve their exact header height until near the message viewport, then stay mounted until folded. Running calls and questions render immediately. |
| Session context menu | `Pane.svelte` shares `memberMenu` between the split title bar and chat background. Mark empty layout surfaces with `data-pane-space`: `delegatePressMenu` checks the direct hit only, so text selection, controls and nested menus keep their gestures. |
| Linked results | Replies link to live files, not per-message versions. `lib/media-urls.ts` keeps validated blob URLs and ETags. Workspace changes and turn completion invalidate the session, including in detached chats. In-flight reads follow the new revision before publishing. Visible chat images, gallery tiles, `Lightbox` and `FilePreview` recheck without replacing unchanged content. |
| File previews | `FilePreview` and `WorkspaceFilePane` share `PdfPreview`. Desktop browsers with a PDF viewer keep native search and selection. WebViews, mobile and browsers without one lazily render a single page from the existing blob using PDF.js. The worker and its font and decoder resources ship with the client; no document is sent to an external viewer. |
| Local and workspace previews | Unsent attachments use the composer bytes, never a session path. Workspace text with a UTF-16 BOM is decoded read-only; the editor and save endpoint remain UTF-8 only. `video-view.ts` owns playback and uses the bundled Ogg/Theora decoder for local OGV blobs when the browser lacks Theora. `media-zoom.ts` separates the gesture area from the clipping frame. |
| Paths in replies | `Markdown.svelte` delegates clicks and holds to `lib/chat-path.ts`. Only a user gesture resolves the entry. The mounted `WorkspaceFileTree` reveals it after loading the active session’s tree; the owning pane’s composer handles insertion like a tree drop. Files outside the tree can still use the session file viewer, not tree actions. `ChatResultsDialog` uses the same pane and opens links after dismissal. `transcript-media.ts` pages explicit assistant links from the transcript on demand; neither the index nor standalone link cards stat the files. |
| Going to one message of it | `jumpToMessage` in `lib/store.svelte.ts`; `MessageList.svelte` pages back and scrolls |
| Sidebar session placement | `listedUnder` controls only presentation, never peer ownership (`parentId`) or working directory. Local peer creation nests helpers unless `separate` is requested. `lib/nav.ts` resolves the visible host; `Sidebar.svelte` distinguishes row edges (reorder), row body (nest or detach) and right side (split). After a placement or undo the client reveals the resulting row, even in a previously folded project. |
| Keyboard and command palette | `lib/keys.ts` defines bindings and renders key hints; `lib/actions.ts` scopes them before matching, including chord prefixes. A full file tab or graph covers the conversation. With a docked viewer or file tree, `lib/focus-guard.ts` distinguishes file focus (including plain text clicks that leave focus on the body) from chat focus. File keys cannot stop or change the underlying chat; global navigation remains available. Search controls, inline renames and menus also keep chat shortcuts from submitting a draft. Keyboard navigation between mounted split panes transfers input focus, not just the active session. A terminal cannot receive a voice transcript, so a shortcut there can stop an existing recording but not start one. Before a desktop shortcut runs, a focused sidebar button yields to the active pane input so a dialog does not restore focus to a stale button. Local keyboard navigation and text fields keep focus. Effort cycling wraps through the active model’s supported levels from `lib/thinking.ts`. Speed cycling follows the picker’s order from Auto, using explicit model tiers or a catalog lookup. The action queue reads the latest effort or speed after each save; held keys repeat only for navigation. `lib/composer/follow-ups.svelte.ts` scopes suggestion shortcuts to the focused, unlocked transcript so hidden rows never claim keys or chord prefixes. `lib/action-palettes.ts` searches transcripts only on explicit submission to the active server; `Palette.svelte` cancels work when the query or dialog changes. |
| Hints and motion | `main.ts` installs `lib/tooltip.ts` once per window for mouse and keyboard hints. `lib/touch-press.ts` marks the nearest control during a touch without consuming the gesture; `lib/touch-hints.ts` covers tap readouts; `lib/motion.ts` shares timing tokens with `app.css`. |
| Slash commands | `lib/commands.ts` |
| Back button, back swipe, mouse Back | `lib/dialog.ts` (one step per open dialog or drawer), `lib/back-steps.svelte.ts` (steps inside one: tabs, a list's form), `lib/back-trail.ts` (conversations) |
| Screens | `components/<area>/`; shared parts in `components/ui/` |
| Copying Android images | `lib/clipboard.ts` → `PushPlugin.copyImage` → `ClipboardImageProvider`. A private, read-only provider advertises PNG even for type probes made before a clipboard read grant. Only the selected cache URI is shared, not a gallery entry or the update provider. |
| Android keyboard images | `client/.cargo/config.toml` extends Wry’s generated `RustWebView` input connection. `KeyboardImages.kt` in the Android plugin advertises image types for the focused composer and reads only an image committed by the keyboard. A frame-bound AndroidX reply and a per-focus ID route the file to `lib/composer/keyboard-images.ts` → `Composer.svelte`’s normal attachment path, never the next draft. |
| Native desktop code | `src-tauri/src/` |

On a cold server switch or reload, `openServer` captures the saved pane once. Until `attach` resolves it, `Pane` does not mount a session-less composer: a blank draft and its send lock belong to the folder, not the restored conversation. Explicit navigation supersedes the restore. With no saved pane a new chat remains usable during connection.

Rules without UI state go in plain `.ts` files with their own tests. Folder roles: [client/README.md](../client/README.md#layout). Look and spacing: [design-system.md](design-system.md). Text: [i18n.md](i18n.md).

### Transcript and graph lifetime

- Session restore and the event stream do not wait for the full model and tools catalog. A settings-only refresh can replace older model choices, but cannot verify missing tools. A send owns its slot during verification; stopping a run cancels local waits without cancelling a POST the server may already have accepted.
- A hover keeps one speculative transcript beyond the recent chat cache. A different hover cancels the previous requests unless the chat is visible or owns unsent input. Opening it promotes the same transcript. Evicting it also aborts the older-page prefetch.
- For a distant hit, `lib/chat-history.ts` calls `ChatState.readAt` to read a window around the target rather than loading the gap. The latest transcript continues receiving messages; the ranges join only when they meet. A forward page with no progress probes the first later row before jumping across a sparse range.
- `lib/open-chat-search.ts` keeps session and message cursors across bounded batches. It includes unseen arrivals from the active server before declaring completion. Continue a partial search from the palette.
- `markdown-split.ts`, `markdown.ts` and `patch-html.ts` keep settled blocks intact while the end grows. Frame pacing accounts for measured parse time as well as tail length. For a large or dense simple list or a large table, the overflow is escaped text. Finished replies always use the normal sanitized renderer. Bound finished and streaming block caches separately by both entry count and source plus rendered characters per window. Run `bun scripts/bench-streaming.ts` from `client/` to compare parsing and DOM patches without layout.
- The graph uses the activity snapshot's run start and the shared live event stream, not a chat's last edit or an extra history request. A missing start hides the elapsed time. Tool calls are tracked by session and call id from live start/end events, not inferred from history. The graph uses the card’s own workspace for marks. Display ticks never trigger layout. Each server’s first live list replaces unranked cached data. While the same chat structure stays visible, activity changes preserve chat, model and provider order and grid lanes. Changes to the set of visible cards can reflow the grid; roles still follow their callers. A manual position overrides the automatic layout, not its reading order.
- `lib/graph-runs.svelte.ts` polls `server/src/delegate-graph.ts` while visible. `visible-clock.ts` suspends display timers in hidden windows and refreshes immediately on return. Reuse only resolved history; check role files and live state separately. A new subscription cancels the old one. Backfill at most four missing queue snapshots per server at once. Reconcile each with stream changes after its queue cursor; prefer live state if a legacy snapshot races a change.

## Module boundaries

`server/test/module-boundaries.test.ts` checks which way modules may import each other:

- No import cycles. Type-only and dynamic imports do not count.
- Routes translate HTTP and leave the database to the modules they call. Only `app.ts` imports routes, so logic a route shares with the rest of the server goes in its own module.
- `server/src/shared/` imports nothing outside itself, and it is the only server code the client imports.
- The client's `lib/` does not import components. The one exception, `lib/extensions/kit.ts`, hands components to extensions.

When it fails, move the shared part to a module both sides can import instead of adding an exception.

## Compatibility

Client and server are updated separately, so either can be the older one. Adding a field or route is fine, but the client must cope when it is missing. Raise `PROTOCOL_VERSION` (`shared/protocol.ts`) only for a change an older peer cannot handle.

## Checklist for a new feature

1. Can an extension do it? If not, can the core offer something general?
2. Is the state stored, and does it survive a restart?
3. Do other connected clients learn about it, also after a reconnect?
4. Does it work for both normal and CLI chats, or is it clearly unavailable in one?
5. Are paired devices and extensions allowed to call the new route? See `auth-policy.ts`.
6. Are the tests and the affected documents updated?
