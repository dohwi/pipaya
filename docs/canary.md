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

Notes:
- The canary **client** uses the canary marketplace catalog (`canary-index.json`). It includes stable listings plus reviewed previews. Stable clients still use `index.json`, even when connected to a canary server. Installing a preview is opt-in; accepting it does not migrate settings or remove its predecessor.
- `X.Y.Z-canary.N` sorts below stable `X.Y.Z` (semver). That is harmless: each app only reads its own channel's feed.
- Connection links: a canary app shows `pipaya-canary://` links, and either app accepts both schemes when a link is pasted or scanned.
- Canary runs are accepted only from `dev` or `main` and are signed with the release keys.

## Branch flow

1. Feature branch from `origin/dev` → PR into `dev` (CI must pass) → squash merge.
2. Canary build from `dev`; use it.
3. Promote: PR `dev` → `main` titled `chore(release): promote dev to main` (squash, CI must pass).
4. Right after the promotion, merge `origin/main` back into `dev` (`git merge origin/main`, push). Without it the next promotion conflicts with the squashed commit.
5. Urgent fixes may go straight to `main`; merge `main` back into `dev` afterwards.
