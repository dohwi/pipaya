# Agent CLI sessions

In **Settings → Models**, use **PI SDK** to sign in with a supported subscription or **API** to connect with an API key or a compatible endpoint. Both use pipaya's chat. Internal model roles (such as the system model, compaction, and fallback) use these connections, not terminal-based CLI profiles.

**Claude Code**, **Codex**, and **Antigravity** each have their own tab. Each enabled profile has a separate login directory. Profiles created through the app can use the account email as their name when the CLI makes it available. The card can show the CLI's local account hint; this is not a verified provider identity. Menus and catalogs use the profile’s public display name (a manually chosen non-email name, or the existing profile ID). Neither sign-in nor renaming changes a profile ID, its credential folder, or existing conversation bindings.

An in-app sign-in can be resumed from the same server and profile after leaving the app or returning to its settings. The server keeps the request in memory for up to five minutes from its start; the provider can end it sooner. Reopening or double-clicking does not restart the timer. Cancelling or completing the request clears its link and code; a server restart ends pending requests.

Model switches control the picker, not access to a model already assigned to an existing session. The CLI's default entry stays visible.

Selecting a CLI model opens the official CLI in a terminal in the session's working directory. The first run may ask you to sign in or trust the folder. pipaya does not answer those prompts. A reconnect to a running session restores the current screen. When the CLI process exits, Claude Code resumes by its assigned conversation ID after a completed turn; Codex can resume once its turn hook has reported its conversation ID. Antigravity 1.5.22+ resumes once its hook has reported the root conversation ID. Existing Antigravity sessions without a recorded ID are not matched to old history automatically. If the hook is disabled, overridden, or never runs, pipaya does not guess which conversation to reopen. A raw terminal requires a server with PTY support.

Other sessions' messages and handoff notes wait in the terminal session's inbox. Copy a message and choose where to paste it; pipaya never types it into a CLI prompt. Supported pipaya MCP tools are available from inside the CLI. Scheduled prompts, automatic goal continuation, native chat transcripts, and chat compaction do not run on terminal sessions. Headless `delegate` remains limited to PI SDK/API models: an ACP permission prompt alone cannot enforce a pipaya role's tool allowlist or command guard.

On launch, pipaya links supported active global and bundled skills and global instructions into the CLI profile, leaving existing user files in place. Authentication and conversation history are not shared across profiles. Projects may still need CLI-specific project skills or instruction files.
