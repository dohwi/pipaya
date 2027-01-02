# Agent CLI internals (ACP)

How `server/src/acp/` runs a chat on an agent CLI (Claude Code, Codex, Antigravity, Copilot CLI). For what users see and configure, read [agent-clis.md](agent-clis.md). For the rest of the server, read [architecture.md](architecture.md).

## The idea

A normal chat runs on pi's agent loop inside the server. A CLI chat runs on the CLI's own loop in a child process, and pipaya talks to it over the Agent Client Protocol (NDJSON over stdio).

The new-chat menu can start one short-lived standby process for the selected Claude, Codex, Antigravity or Copilot profile. It overlaps initialization with menu time, without opening a conversation or sending a prompt. Only Antigravity also primes its deferred startup with a supported session list. A cold existing tab can instead use that same standby slot after a longer pointer rest. The server resolves the saved session id, checks the account, binding and workdir, and runs only `initialize`. Resume hints never displace a draft, evict a live CLI or renew the slot. Only the matching tab can claim it, after the ordinary pre-start checks. Loading history and attaching the bridge still require an actual open or send. Older servers safely reject the separate hint endpoint.

A new peer has an immediate first prompt. That session reports its default model, so creation skips a redundant catalog probe.

`AcpAgent` offers the part of pi's `Agent` interface that `SessionManager` uses and emits the same events. Storage, SSE and the apps therefore mostly do not care which kind of chat it is. In `sessions.ts`, `live.acp` is set only for CLI chats.

The CLI owns its context, automatic retries and model calls. Manual retry appends a continuation; native `/compact` invalidates cached guidance. Pipaya's own compaction, overflow recovery and fallback model do not apply. Steers and follow-ups share one array, but listings and mutations use their logical mode. Reclassification preserves message identity so pending deliveries and cancellation still match.

Only consistent per-prompt usage counters on `session/prompt` count toward billing totals. `usage_update` is a context snapshot. A session budget stops queued prompts on missing usage; the next send checks the stored tail even after eviction. Never infer cost or remaining budget from context growth.

## Names

| Name | Meaning |
|---|---|
| kind | `claude`, `codex`, `agy` or `copilot`. `opencode` and `pi` remain only as retired kinds that keep their names (`shared/cli-kinds.ts`) |
| profile | One account: a CLI bound to its own config folder |
| provider | `acp-<kind>` |
| model id | `<profile>` or `<profile>/<CLI model>` |

## Files

| Area | Files |
|---|---|
| Process and protocol | `rpc.ts` (transport), `agent.ts` (`AcpAgent`), `runtime.ts` (builds the agent, permission questions), `standby.ts` (short-lived warm process) |
| Accounts | `profiles.ts` (`AGENT_SPECS`, launch commands), `account.ts`, `login.ts`, `tools.ts` (installs and updates CLIs), `provision.ts` (links skills and instructions) |
| pipaya's tools in the CLI | `bridge.ts`, `bridge-proxy.ts`, `routes/acp-bridge-routes.ts` |
| Transcript | `transcript.ts` (maps updates to pi messages), `native-tools.ts` (per-CLI tool quirks), `live-state.ts` |
| Continuity | `session-ids.ts` (resume), `failover.ts` (account switching) |
| Models and limits | `catalog.ts`, `quota.ts`, `refresh.ts` (background reads) |
| Subagents | `delegate.ts`, `delegate-agy.ts`, `delegate-capability.ts` |
| Retired terminal mode | `legacy-tty.ts`, `claude-transcript.ts` |

## Life of a CLI chat

1. `SessionManager.ensureAcpLive()` creates the live state and calls `attachAcpAgent()`.
2. `AcpBridge.open()` issues a lease for this live session.
3. `createAcpAgent()` resolves the profile and its launch command, then starts the CLI.
4. If `acp_sessions` holds a CLI session id, the CLI reopens that conversation. Otherwise it starts a new one.
5. Session updates become pi events and go through `onAgentEvent()`, like any other chat.
6. The idle sweep protects preparing and finishing CLI processes and sessions with pending work. A distribution decision counts starting chat and delegate reservations once per account, retaining priority order on ties. `live.unsubscribe()` revokes the lease and ends the process. This happens on close, delete, idle eviction, shutdown and account or model changes.

A stop sends `session/cancel` and ends the run after at most 0.5 seconds, whether or not the CLI has confirmed it. A CLI that is still cancelling winds down behind the ended run: it keeps its account slot, the next prompt waits for it, and its process is closed 5 seconds after the stop. A stop during start-up closes the process at once.

A running CLI cannot change its working folder. A requested move waits in `live.acpMove` until the run ends normally.

`SessionManager` records the authenticated composer source and Off opt-in on each in-memory CLI prompt. It selects that source on consumption, carries it only to the same prompt’s account-switch retry, and rechecks the current mode at permission time. Queued peers cannot inherit the owner’s grant. Question guidance also follows each consumed prompt, independently of authorization. Server mutations keep their separate run-wide checks.

There is no separate Pipaya CLI approval setting or connection-local grant. Ordinary requests follow the effective `ask_user` choice. Legacy restrictions only narrow access until the owner explicitly enables questions in the chat; the existing lease remains restricted until retired. A tool preference change retires a lease only if its effective bridge catalog changed; extension reloads still retire leases even when the names match. If an ordinary ACP request would need a question but `ask_user` is disabled, refuse it without opening a card; muting is not authorization. Always ask remains mandatory. Only plain one-time grants can be automatic. Unattended schedules, verified bridge tools and linked skill reads retain their own checks.

## The bridge

The CLI reaches pipaya's own tools (`peer`, `schedule`, `goal`, ...) through an MCP server.

- The CLI starts the server binary again with `--acp-bridge-proxy <lease file>`. `index.ts` handles that flag before loading the rest of the server.
- The lease file (mode 0600) holds the URL and a random bearer token. Only its path appears in the process arguments; never put the token there.
- A lease belongs to one live session, not to the stored chat. Opening a new one revokes the old one. At most 8 calls run at once.
- After model selection and mode restoration, ordinary prompts get a turn-scoped hint for matching model files from the session home cwd. Match the live model value, not the profile or cached catalog. Skip slash commands. Headless workers bind the role to the actual `--model` choice before serializing the transcript.
- CLIs do not get pipaya's default system prompt. Rules they also need, such as how to link files (`FILE_LINK_GUIDE`), are added to `bridgeInstructions` in `runtime.ts`.
- Identify a tool by its structured fields, never by its display title. Each CLI reports MCP calls differently: see `codexMcpInput` and `agyMcpInput`.
- The bridge governs pipaya tools, not the CLI’s own tools. Only permission requests the CLI actually sends reach pipaya.

## Account switching

When resolving an automatic model, `SessionManager.accountFor` skips accounts marked spent and those with a full, unexpired quota window for that model. `shared/model-limits.ts` matches the same account-wide and model-specific windows for the composer and the server. Resolution uses the cache only; missing readings do not rule an account out. Keeping an existing chat on its current account and explicit account choices are unchanged.

For automatic model choices, `distribute` independently enables capacity-aware selection. `SessionManager` rechecks a fresh automatic chat on its first send and counts pending starts until the account semaphore takes over. Idle chats reserve nothing. Optional round robin advances once per new automatic task reservation, not for model previews. A concrete account selection never opts into this routing.

`failover.ts` decides whether to switch and to whom; `SessionManager.recoverOnOtherAccount()` does it.

- Off by default, and set per CLI. The order of accounts in the settings is their priority.
- A chat whose account was picked by hand (`accountPinned`) is not moved.
- A turn that already tried a tool is not repeated: whether the tool took effect is unknown.
- The next account does not know the conversation, so recent transcript is sent with the prompt.
- One run never returns to an account it already tried.

`AcpProfiles.addPending()` allocates an unused login folder or resumes a pending account. The client must not guess a free ID from the account list: a deleted account can still own that folder. Until `settle()` publishes the first sign-in and its name together, ignore identity hints, duplicate matches and cached models. A successful in-app login settles immediately. At expiry the sweep also checks for a terminal sign-in when no login is running.

Device logins use a private connection per attempt. Codex uses `app-server` and matches `account/login/completed` to the device login ID rather than parsing terminal output or accepting an account change. Copilot uses its headless SDK protocol. Both wait for a clean shutdown before publishing the login. Claude and Antigravity keep their pasted-code flows. An owner profile list shares identity reads only within that response; quota results use cached login status instead of building full profile views.

A first Copilot sign-in can already return the full account record. Only after clean exit and binding checks can its validated handle seed the same short-lived owner display cache. Incomplete records or existing accounts still use the ordinary lookup.

The background refresher checks CLI catalogs and, only for providers with plan counters, usage after a run or on a timer. Explicit refresh and login invalidation are independent of these timers. A live session catalog supersedes an older in-flight probe, including its outstanding health checks. The probe can still fill missing defaults and capabilities for listed models. Retiring sessions cannot publish catalog or health updates for a replacement login. API connection model lists are edited or explicitly refreshed separately. Automatic login checks skip disabled accounts. A targeted usage or refresh request checks only that account. Removing, disabling or rebinding a profile invalidates scheduled and in-flight background reads. A new login discards the old plan and catalog before probing again. Explicit sign-in remains available while disabled.

### Tool progress and replay

A tool start carries the complete arguments. Progress can omit unchanged arguments; a corrected name or argument list is sent in full. Clients keep the previous arguments when a progress event has none. During `session/load`, pending tool reports are projected when the batch closes. Later corrections update the call and result together. The replay limit counts the current merged JSON, including updates to related Codex calls, rather than all previous snapshots. `server/scripts/bench-acp-progress.ts` measures decoded notifications offline, not CLI or model latency.

## Subagents on a CLI

For a `delegate` invoked through the bridge, the running card shows the resolved model and thinking level when the call and its arguments match uniquely in the current turn. This live hint is not persisted; final details still require a unique match over the whole turn.

Here the CLI is used **for inference only**. pipaya's loop runs the tools, under the role's allowlist, hooks and command guard. The CLI's own tools must stay disabled; if that cannot be guaranteed, the run must fail. The version and platform checks in `delegate-agy.ts` exist for this reason, so do not relax them without testing the real CLI. Limits and roles: [delegate.md](delegate.md).

`AgyDelegateSession` (`delegate.ts`) decides per step whether to continue agy's conversation or start it over; `AgyConversation` (`delegate-agy.ts`) owns the process. A step may continue only if the transcript is exactly what agy saw plus its own reply. The full prompt is built lazily for restarts and size checks; continued steps format only new entries. A changed login or proxy invalidates reuse. Claude Code still runs one process per step.

## Rules

- Do not read, store or log a CLI's tokens. Login, limits and refresh go through the CLI itself.
- Do not modify the CLI or overwrite files in a profile that pipaya did not create (`.pipaya-managed.json` lists what it did).
- Start processes with a cleaned environment (`agentEnv`), so the server's API keys do not sign the CLI in as someone else.
- Mask secrets in CLI error output before showing it (`redactSecrets`).
- On Windows, keep the preload in `tools.ts` and `windowsHide: true`.

## Retired CLIs

`AcpProfiles.list()` exposes only supported kinds. Whole-list saves and background updates preserve inactive rows and reserve their IDs and login folders. Keep `acp-opencode` and `acp-pi` classified as CLI providers to prevent reuse as API providers. Their conversations remain readable without starting a process. Saving failover or compaction settings writes only supported kinds; on downgrade, retired kinds then use defaults for that setting. See [agent-clis.md](agent-clis.md) for the permission and MCP limitations.

## GitHub Copilot

`@github/copilot` ships a native platform package. Launch it directly for [ACP over stdio](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) and headless SDK sign-in. Both share `COPILOT_HOME` and a profile-local `GH_CONFIG_DIR`; inherited token, host and BYOK overrides are removed. Use the CLI’s connection-owned `account.authenticate` device flow, not terminal output or exit codes. The owner can allow plaintext fallback while opening GitHub for a live device challenge on a private managed profile. Only `plaintext-consent-required` consumes that in-memory decision after rechecking folder safety, or pauses for explicit consent if none was given. Never change CLI settings to enable storage. Closing the process discards a pending decision. When replacing an existing account, select the saved identity in an isolated, tool-free session and remove that session. Only a successful in-app login writes the marker; an ACP authentication refusal overrides it. Never parse credentials for identity or launch a chat to poll quota. For marked, auto-named Copilot profiles, the usage cache reads a single unambiguous GitHub handle via headless `account.list`. The usage route strips the private hint and uses it only as an owner-facing label, never as a profile identity or proof of authentication. Unsupported tool metadata uses generic ACP rendering and permission handling, not a guessed bridge identity.

## Adding a CLI

1. Add the kind to `shared/cli-kinds.ts` and to the places that list kinds explicitly: the schemas in `failover.ts`, and the compaction schema in `profiles.ts`.
2. Describe it in `AGENT_SPECS`: command, profile environment, variables to scrub, login, compaction switches.
3. Add installation in `tools.ts` and the skill and instruction paths in `agentLayout()` (`provision.ts`).
4. Add its limit reader (`quota.ts`, `quotaCommandOf` in `profiles.ts`) and its failure wording (`failover.ts`).
5. Map its tool calls in `transcript.ts`, `native-tools.ts` and `bridge.ts`.
6. Leave subagent use off in `delegate-capability.ts` until its own tools can be blocked.
7. In the client, check `acp-profiles.ts`, `brand.ts` and `limit-strip.ts`.
8. Search for the existing kinds to find anything this list misses: `grep -rnE '"(claude|codex|agy|copilot)"' server/src client/src`.
9. Test with the real CLI: login, a chat with a tool call, a permission question, stop, resume after a server restart, and a spent limit if you can.

The automated tests are `server/test/acp-*.test.ts`.
