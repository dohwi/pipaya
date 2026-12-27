# Canary channel

Canary builds come from the `dev` integration branch. Feature PRs target `dev`; once a batch has been used on canary, `dev` is promoted to `main` (see "Branch flow" below). Build it with:

```sh
gh workflow run client-release.yml --ref dev -f channel=canary
```

Download the `pipaya-canary-*` installer, DMG or APK from the rolling [canary prerelease](https://github.com/dohwi/pipaya/releases/tag/canary). Install it alongside stable; it has its own app data, connection links and update feed. CI builds `X.Y.Z-canary.<run number>` without changing the version on the branch. Android push requires a Firebase client for `work.pipaya.app.canary`.

For a standalone server on Linux or macOS, run the installer from the trusted checkout:

```sh
bash install.sh server --channel canary --branch dev
```

The canary service uses port 8789, `~/.pipaya-canary` and a separate checkout. Use `--channel canary` for `update`, `status` and `uninstall` too. It follows the `canary` tag and verifies its commit belongs to the configured branch. A source install reports the checked-in base version, not the CI-only build number. Only choose a branch whose code you trust.

For the macOS client use `bash install.sh client --channel canary`; for Windows use `.\install.ps1 --channel canary` (client only; use WSL for a separate server). Omitting the channel keeps the stable defaults.

## Same setup as stable, automatically

On its first start, a canary server copies the configuration of the stable server on the same machine. It looks first at the stable desktop app's bundled server, then at `~/.pipaya`. The installer and the desktop app set `PIPAYA_SEED_FROM`, a PATH-style list of data folders; the first one that holds a `pipaya.db` is used. To start a standalone canary blank, install it with `PIPAYA_SEED_FROM= bash install.sh server --channel canary ...`.

Settings → Backup → Import from stable checks the running canary server’s environment, not the chat shell. Only the owner can import server settings. A missing `PIPAYA_SEED_FROM`, a missing folder, a folder without `pipaya.db` or the canary’s own data folder are separate diagnostics. Correct the service environment and restart it if needed. Device settings may still be available separately.

- **Copied**: settings (default and role models, MCP servers, skills, compaction, retention, tools), API keys, custom providers, extra connection keys, the client extension list and favourites, model icons, [item icons](tool-icons.md), server extensions with their settings, and locale packs.
- **Shared, not copied**: agent CLI accounts (Claude Code, Codex, Antigravity). They point at the stable server's login folders, so both servers use the same login and its token refreshes.
- **Not copied**: conversations, the admin token, paired devices, push registrations, the installation id, extension data (`extension-data/`, each extension's own state of that server), and model-provider OAuth logins. Sign those in again on the canary: a refresh token copied to two servers can sign the other one out.
- It runs once per data folder; `<data>/seeded-from.json` records what was imported. To repair missing icons on an existing canary, use **Import from stable → Merge** with only **Server settings** selected. What the canary already has is kept; only missing rows, extensions and files are added.
- Server settings include PNGs under `icons/mcp`, `icons/tools` and `icons/client` (up to 512×512 and 64 KiB each). Overwrite saves each replaced file at the same relative path in the pre-import backup. Neither mode removes icons absent from stable. A failed icon or folder is counted separately and does not stop other imports. Skill and role icons live beside their definitions outside this transfer; server extension artwork travels with the extension.
- It reads a consistent snapshot of stable's database, even while stable is running, and never writes to stable.

Notes:
- All clients use the same marketplace `index.json`, regardless of client or server channel. `extensions` is the default stable list. Optional `previews` contains full entries matching a stable `id` and `kind`, with a strictly newer `X.Y.Z-canary.N` than stable `X.Y.Z` and a pinned source (client URL + SHA-256 or server Git commit).
- Enable **Use preview releases** separately for each extension on its Marketplace card or its page in Extensions. This choice stays on this device across servers. It changes available installs and updates, not installed versions. Turning it off or losing a preview falls back to stable without downgrading. The switch stays available to opt out. A newer stable version is offered through the normal update flow.
- Keep the published channel and the in-app version identical (`X.Y.Z-canary.N`). The shared parser also accepts `-beta.N` for compatibility, but that is not the release channel. At the same base version SemVer orders `beta` below `canary` below stable, so changing a running Canary series to `beta` would look like a downgrade. Each app reads only its own feed.
- Connection links: a canary app shows `pipaya-canary://` links, and either app accepts both schemes when a link is pasted or scanned.
- Canary runs are accepted only from `dev` or `main` and are signed with the release keys.

## Branch flow

1. Feature branch from `origin/dev` → PR into `dev` (CI must pass) → squash merge.
2. Canary build from `dev`; use it.
3. Promote: PR `dev` → `main` titled `chore(release): promote dev to main` (squash, CI must pass).
4. Right after the promotion, merge `origin/main` back into `dev` (`git merge origin/main`, push). Without it the next promotion conflicts with the squashed commit.
5. Urgent fixes may go straight to `main`; merge `main` back into `dev` afterwards.
