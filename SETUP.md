# Set up AI Gate with Claude

Works on Windows 10/11 and macOS 13 or later.

## The prompt

Open Claude Code (in the desktop app or a terminal) and paste this:

```text
Set up the AI Gate desktop app on this computer for me.
Repository: https://github.com/devolper-ZAWYH/AI-Gateway
Clone it into my home folder, or update it if it is already there. Then read
SETUP.md in it and follow "Steps for Claude" to the end. Do every step you can
yourself, and only ask me when you need my password, my approval or a click.
```

Claude installs what is missing, builds the app, installs it, adds the shortcuts
and opens it. You may be asked to:

- approve the commands Claude runs, and enter your computer password if Node.js or Git has to be installed
- on Windows, right-click the app once to pin it to the taskbar, because Windows blocks programs from doing that
- sign in to each AI service inside the app

## Steps for Claude

Tell the user in one short line what you are doing at each stage. Never ask for,
type or store their passwords.

### 1. Check the tools

Run `git --version` and `node --version`. Node.js must be 22.12 or newer. If one
is missing or too old, tell the user what you will install and get their OK:

- **Windows:** `winget install --id Git.Git -e` and `winget install --id OpenJS.NodeJS.LTS -e`
- **macOS with Homebrew:** `brew install git node`
- **macOS without Homebrew:** `xcode-select --install` for Git, and the LTS installer from https://nodejs.org for Node.js

Open a new shell afterwards, so the new tools are found.

### 2. Get the code

- **Not there yet:** `git clone https://github.com/devolper-ZAWYH/AI-Gateway.git` in the user's home folder.
- **Already there:** run `git status` in it. If it is clean, run `git pull --ff-only`. If it has local changes, ask before touching them.

### 3. Build and install

In the `AI-Gateway` folder, run these one after the other:

```text
npm ci
npm run setup
```

This takes a few minutes. It closes AI Gate if it is open, so tell the user first.

**In the Claude desktop app on Windows,** run `npm run setup` in the user's
Terminal panel, not in your own shell. Files and shortcuts that your own shell
creates under AppData can be visible only to the Claude app.

`npm run setup` ends with an `Installed:` line. If it prints `Setup stopped:` or
an error instead, fix the cause and run it again. Do not report success without
that line.

### 4. Pin it

- **macOS:** the script has already added the app to the Dock.
- **Windows:** the script prints `TASKBAR_PIN_NEEDED`. If you can control the
  screen and the user agrees, right-click the AI Gate icon in the taskbar and
  choose **Pin to taskbar**. Otherwise ask the user to do that one click. Do not
  try registry or policy workarounds.

### 5. Finish

Check that the AI Gate window is open. Then tell the user where the app is
installed, how to open it, whether it is pinned, and that they sign in to each AI
service themselves.

## Updating

Paste the same prompt again. Logins and settings are kept.

## Removing it

- **Windows:** Settings → Apps → Installed apps → AI Gate → Uninstall.
- **macOS:** quit AI Gate, then move it from Applications to the Bin.
