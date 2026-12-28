# pipaya · An ADE for people who work with coding agents

[한국어](README.ko.md) · [Install](https://pipaya.app/en/w/installation) · [Quick start](https://pipaya.app/en/w/quick-start) · [Docs](https://pipaya.app/en/w/overview) · [Discord](https://discord.gg/rn3uEghsjh)

pipaya is a **self-hosted agentic development environment (ADE)**. Ask one coding agent to build a feature and another to test it. Review their work in the same app.

Want a button moved? [Draw an arrow on a screenshot](https://pipaya.app/en/w/composer) and send it to your agent. Then [preview the updated HTML file](https://pipaya.app/en/w/workspace-viewer) and check the Git diff without leaving pipaya.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/team-en-dark.webp" />
  <img src=".github/assets/team-en-light.webp" alt="Haru adds a discount coupon while Mina tests that it cannot be applied twice." width="100%" />
</picture>

**Give your CLI pipaya tools.** Start an Antigravity CLI (`agy`) chat in pipaya and ask, “Have Mina check that the coupon can’t be applied twice.” pipaya exposes tools over MCP for that chat. `agy` can use [`peer`](https://pipaya.app/en/w/orchestration) to send the request to Mina’s session.

**Change settings from chat.** Ask `agy` to check your current theme and switch to dark mode. It can read and update your device settings with `app_settings`.

**Reuse your setup across servers.** Edit a skill on your laptop and use it on your desktop. The optional [synchronization extension](https://github.com/dohwi/pipaya-extensions) syncs selected skills and shared HTTP(S) MCP server settings between pipaya servers. Credentials stay local by default.

The Windows and macOS apps include a server. For Android, a browser, or a shared server across devices, follow the [installation guide](https://pipaya.app/en/w/installation).

**Keep your server private.** The server token grants admin access, API keys are stored unencrypted, and shell commands are not sandboxed. [Security and private reports](SECURITY.md)

[Open an issue](https://github.com/dohwi/pipaya/issues/new/choose) · [Contribute](CONTRIBUTING.md) · [Releases](https://github.com/dohwi/pipaya/releases/latest) · [MIT license](LICENSE)
