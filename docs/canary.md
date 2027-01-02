# Canary channel

Canary builds come from the `dev` integration branch. Feature PRs target `dev`; once a batch has been used on canary, `dev` is promoted to `main` (see "Branch flow" below). Build it with:

```sh
gh workflow run client-release.yml --ref dev -f channel=canary
```

Download the `pipaya-canary-*` installer, DMG or APK from the rolling [canary prerelease](https://github.com/dohwi/pipaya/releases/tag/canary). Install it alongside stable; it has its own app data, connection links and update feed. CI builds `X.Y.Z-canary.<run number>` without changing the version on the branch. Android push requires a Firebase client for `work.pipaya.app.canary`.

For a standalone server on Linux or macOS, run the installer from the trusted checkout:

```sh
bash install.sh server --channel canary
```

The canary service uses port 8789, `~/.pipaya-canary` and a separate checkout. Use `--channel canary` for `update`, `status` and `uninstall` too. It follows the `canary` tag and verifies its commit belongs to `dev` by default. The in-app server updater uses the same default even on older installs with no saved branch. An explicit `--branch` or a saved override takes priority. After publication, CI records the previous and current Canary releases as immutable `server-build/X.Y.Z-canary.N` tags. Server update checks match each commit and base version to its highest published build number for display only. Settings and the update dialog show the new and current versions separately, with a Canary badge for each build. Without matching metadata, both show the base version and Canary channel without guessing a number from the client. Only choose a branch whose code you trust.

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
- Canary runs are accepted only from `dev` and are signed with the release keys.

## Release notes

Prepend user-facing highlights to `client/release-notes.json` with a unique, permanent `id` and short `ko` and `en` descriptions. Keep older entries in place. Release validation compares IDs with the previous **same-channel** tag (`canary` or `latest`) and bundles up to eight new highlights. A Stable promotion therefore includes changes already seen on Canary. The first release with the file gives a short catch-up summary. The comparison covers the published build, not a device-specific history of skipped builds.

Write both languages when making the change. If a build has no new entries, the generator uses fixed Korean and English summaries by change type and area, combining duplicates. It never includes raw commit text. Without a recognized change the dialog links to the comparison; rebuilding the same commit reports that the code is unchanged.

The client selects a language locally, without a translation service or wiki request. Each channel’s `latest.json` also carries the same `releaseNotes` snapshot alongside `version` for reuse by the wiki. Its `base` and `sha` pin the comparison; `highlights` contains the paired `ko` and `en` texts. Rolling manifests are not a historical archive.

## Branch flow

1. Feature branch from `origin/dev` → PR into `dev` (CI must pass) → squash merge.
2. Canary build from `dev`; use it.
3. Use `dev` or a [pinned RC](#pinned-canary-candidates) as the promotion source. After at least 24 hours on this exact Canary commit, verify reconnect, navigation, updates and restart on the supported clients. Promote only on request: PR `dev` (or the exact pinned branch) → `main` titled `chore(release): promote dev to main` (squash, CI must pass). The proposed merge tree must equal the tested Canary tree. If it differs, integrate `main` into `dev` and test a new Canary first.
4. Right after the promotion, merge `origin/main` back into `dev` (`git merge origin/main`, push). Without it the next promotion conflicts with the squashed commit.
5. Urgent fixes may go straight to `main`; merge `main` back into `dev` afterwards.

## Pinned Canary candidates

A maintainer may pin a published Canary before continuing development on `dev`. Record the exact `Commit:`, `Version:` and `Build:` run ID from the public Canary release. Confirm that the tag, the matching `server-build/<version>` tag and the successful `client-release.yml` run agree. Push a new lightweight tag `rc/v<target>-canary.<build>` on that SHA; never replace a pin. Create the promotion branch `rc/v<target>-canary.<build>-run.<run-id>` **at exactly that SHA**. A tag or branch does not publish a release. Keep the signed candidate installers for device testing.

The PR gate uses the later of the successful run update and publish job completion, not the rolling release timestamp. Newer Canaries do not reset this clock. The source must remain in `dev` history. The merge must exactly match the tested tree and use current branch tips. Missing evidence, a changed tree or a failed check blocks promotion. Choose and soak a new candidate rather than moving the old pin. Promotion still requires an explicit request, device checks, ordinary merge-back and a separate version bump. Do not use a pinned branch for a commit predating this gate: its PR would execute the old workflow. For those commits, keep the `dev` promotion path until the new workflow ships.

## Release gates and recovery

Require `server`, `client` and `ci-gate` on both branches. On `main`, also require `promotion-gate` from GitHub Actions and an up-to-date base. Only PRs into `main` produce that check name: a green push cannot substitute for promotion validation. The tree comparison applies to `dev` and pinned RC promotions, not version bumps or emergency fixes. The aggregate gate rejects skipped or failed server, client, Windows CLI, browser smoke or Rust audit jobs. Keep the existing checks enabled while adding the gate, after the first green run. Do not enforce PR-only `dev` until maintainers have a restricted path for the ordinary merge-back above. Dependency update PRs target `dev`; handle urgent security updates against the default branch as hotfixes.

Only the `main` tip can publish `latest`; only the `dev` tip can publish `canary`. Signing waits for this repository's exact branch commit in `ci.yml` (push or dispatch) and its successful aggregate gate. Publication checks again and refuses an older base, a non-increasing build number, a divergent commit or an ambiguous previous release. A retry of an identical published set is a no-op. A version alone is not proof that two builds match.

The `recovery-` artifact preserves the signed files and manifest per SHA and attempt for 90 days on Stable or 7 days on Canary, subject to repository limits. The rolling addresses are retained for installed Android and desktop clients. The workflow stages verified files, keeps the previous set by ID, switches the feed last, then verifies the release and downloads before removing backups. The hosting API cannot atomically swap a set of URLs; clients can briefly see a missing or mismatched file.

If a replacement fails, the workflow tries to restore the previous files, tag and metadata. If recovery, cleanup or the runner itself fails, stop dispatching. Inspect both sets by ID and digest against the last verified recovery artifact, branch history and release body before any manual repair. Never mix attempts. Recheck the public files, feed and tag afterward. Ship a higher corrective version to clients that already installed a bad build; do not downgrade an existing database.
