# Canary channel

From a trusted branch containing the release workflow, run:

```sh
gh workflow run client-release.yml --ref <branch> -f channel=canary
```

Download the `pipaya-canary-*` installer, DMG or APK from the rolling [canary prerelease](https://github.com/dohwi/pipaya/releases/tag/canary). Install it alongside stable; it has its own app data, connection links and update feed. CI builds `X.Y.Z-canary.<run number>` without changing the version on the branch. Android push requires a Firebase client for `work.pipaya.app.canary`.

For a standalone server on Linux or macOS, run the installer from the trusted checkout:

```sh
bash install.sh server --channel canary --branch <branch>
```

The canary service uses port 8789, `~/.pipaya-canary` and a separate checkout. Use `--channel canary` for `update`, `status` and `uninstall` too. It follows the `canary` tag and verifies its commit belongs to the configured branch. A source install reports the checked-in base version, not the CI-only build number. Only choose a branch whose code you trust.

For the macOS client use `bash install.sh client --channel canary`; for Windows use `.\install.ps1 --channel canary` (client only; use WSL for a separate server). Omitting the channel keeps the stable defaults.

Notes:
- `X.Y.Z-canary.N` sorts below stable `X.Y.Z` (semver). That is harmless: each app only reads its own channel's feed.
- Connection links: a canary app shows `pipaya-canary://` links, and either app accepts both schemes when a link is pasted or scanned.
- A canary run can be dispatched from any branch and is signed with the release keys; only dispatch branches you trust.
