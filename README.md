# pipaya · Coding agents on your own server

[한국어](README.ko.md) · [Install](https://pipaya.app/en/w/installation) · [Quick start](https://pipaya.app/en/w/quick-start) · [Docs](https://pipaya.app/en/w/overview) · [Discord](https://discord.gg/rn3uEghsjh)

Run different coding agents side by side. Let one write the code and another test it, then review the diff from your desktop or phone.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/team-en-dark.webp" />
  <img src=".github/assets/team-en-light.webp" alt="Haru adds a discount coupon while Mina tests that it cannot be applied twice." width="100%" />
</picture>

**Give your CLI pipaya tools.** Start an Antigravity CLI (`agy`) chat in pipaya and ask, “Have Mina check that the coupon can’t be applied twice.” pipaya exposes tools over MCP for that chat. `agy` can use [`peer`](https://pipaya.app/en/w/orchestration) to send the request to Mina’s session.

**Change settings from chat.** Ask `agy` to check your current theme and switch to dark mode. It can read and update your device settings with `app_settings`.

**Reuse your setup across servers.** Edit a skill on your laptop and use it on your desktop. The optional [Server Sync extension](https://github.com/dohwi/pipaya-extensions/tree/main/server-sync) syncs selected skills and shared HTTP(S) MCP server settings between pipaya servers. Credentials stay local by default.

The Windows and macOS apps include a server. For Android, a browser, or a shared server across devices, follow the [installation guide](https://pipaya.app/en/w/installation).

**Keep your server private.** The server token grants admin access, API keys are stored unencrypted, and shell commands are not sandboxed. [Security and private reports](SECURITY.md)

[Contribute](CONTRIBUTING.md) · [Releases](https://github.com/dohwi/pipaya/releases/latest) · [MIT license](LICENSE)
