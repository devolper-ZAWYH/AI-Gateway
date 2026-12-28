<div align="center">

<img src="./icons/ai-gate.svg" alt="" width="140"/>

# AI Gate

All your AI tools in one desktop app, maintained by ZAWYH.

</div>

ChatGPT, Claude, Gemini, Perplexity, Qwen, Grok and Kimi are built in, and you can add any other web tool. View up to three side by side, switch between them with tabs, and set your own keyboard shortcuts.

## Install

**With Claude (Windows and macOS):** paste the prompt from [SETUP.md](SETUP.md) into Claude Code. It installs what is needed, builds the app, adds the shortcuts and opens it.

**By hand:** install [Git](https://git-scm.com) and [Node.js](https://nodejs.org) 22.12 or newer, then run:

```bash
git clone https://github.com/devolper-ZAWYH/AI-Gateway.git
cd AI-Gateway
npm ci
npm run setup
```

## Privacy and security

- The app has no tracking, and never asks for or stores API keys.
- Sites must ask before using your microphone, camera or clipboard. Clear your answers in **Settings → Advanced → Site permissions**.
- Login cookies are encrypted on your computer.
- The app contacts GitHub and jsDelivr for updates and notices, and Google for the icon of any tool you add yourself.
- What you type into an AI service goes to that service, under the account you signed in with.

## Development

| Command | What it does |
|---|---|
| `npm run electron:dev` | Run the app from source |
| `npm run setup` | Build and install it on this computer |
| `npm run e2e` | Run the tests |
| `npm run electron:build` | Build installers |

See [CHANGELOG.md](CHANGELOG.md) for changes and [WAYLAND_SUPPORT.md](WAYLAND_SUPPORT.md) for Linux notes.

## License

[GPL-3.0-only](LICENSE). Based on [AI Gate](https://github.com/inulute/ai-gate), copyright © 2025 inulute. Modified by ZAWYH since December 2026.
