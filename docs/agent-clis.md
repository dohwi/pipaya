# Agent CLI sessions

In **Settings → Models**, use **PI SDK** to sign in with a supported subscription or **API** to connect with an API key or a compatible endpoint. Both use pipaya's chat. Internal model roles (such as the system model, compaction, and fallback) use these connections, not terminal-based CLI profiles.

**Claude Code**, **Codex**, and **Antigravity** each have their own tab. Each enabled profile has a separate login directory. Profiles created through the app can use the account email as their name when the CLI makes it available. Model switches control the picker, not access to a model already assigned to an existing session. The CLI's default entry stays visible.

Selecting a CLI model opens the official CLI in a terminal in the session's working directory. The first run may ask you to sign in or trust the folder. pipaya does not answer those prompts. A reconnect to a running session restores the current screen. When the CLI process exits, Claude Code resumes by its assigned conversation ID after a completed turn; Codex can resume once its turn hook has reported its conversation ID. Antigravity currently starts a new conversation after the process exits. A raw terminal requires a server with PTY support.

Other sessions' messages and handoff notes wait in the terminal session's inbox. Copy a message and choose where to paste it; pipaya never types it into a CLI prompt. Supported pipaya MCP tools are available from inside the CLI. Scheduled prompts, automatic goal continuation, native chat transcripts, and chat compaction do not run on terminal sessions. Headless `delegate` remains limited to PI SDK/API models: an ACP permission prompt alone cannot enforce a pipaya role's tool allowlist or command guard.

On launch, pipaya links supported active global and bundled skills and global instructions into the CLI profile, leaving existing user files in place. Authentication and conversation history are not shared across profiles. Projects may still need CLI-specific project skills or instruction files.
