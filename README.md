<div align="center">

<img src="copilot.png" width="96" height="96" alt="" />

# whim

**Capture ideas, put agents to work, and get things done, straight from your menu bar or system tray.**

[![License: MIT](https://img.shields.io/github/license/patniko/whim?color=7c66dc)](./LICENSE)
[![Latest release](https://img.shields.io/github/v/release/patniko/whim?color=7c66dc)](https://github.com/patniko/whim/releases/latest)
![Platforms](https://img.shields.io/badge/platforms-macOS%20·%20Windows-7c66dc)

[Install](#install) · [User guide](./docs/user-guide.md) · [Walkthrough](./walkthrough) · [Architecture](./docs/architecture.md) · [Contributing](./CONTRIBUTING.md)

</div>

Press a shortcut, type or say what needs to get done, and go back to what you were doing. whim notes when it's due, gives
it a page of its own, and can put a GitHub Copilot agent to work on it.

## What it does

- **Capture from anywhere.** `Cmd+Shift+Space` on macOS or `Ctrl+Shift+Space` on Windows opens whim. Type, or press
  `Space` to dictate; speech is transcribed on your computer. Copilot picks out the client and the due date.
- **Write in a canvas.** Every space has a Markdown document with a visual editor, attachments, comments and version
  history.
- **Put agents to work.** Select text, comment, and mention an agent such as `@editor`, or start one from the Workers tab.
  Follow its progress, answer its questions and approve what it does. Agents run on your computer, in a cloud session, or
  as the Copilot cloud agent that opens a pull request.
- **Reuse instructions.** Save them as a skill, then run it when you like or on a schedule. Each run writes its result to a
  space.
- **Get reports.** Ask for a visual report in a comment, and a link to it appears in the canvas.
- **Use it from a browser.** Optional access from your phone or another computer, protected by pairing and HTTPS.
- **Keep work and personal apart** with profiles, each with its own folder and color.

Everything you write stays in a folder you choose, as Markdown files, with a version history in Git.

## Install

You need a GitHub account with [Copilot](https://github.com/features/copilot) access.

1. Download whim from the [latest release](https://github.com/patniko/whim/releases/latest): the `.dmg` for a Mac with
   Apple silicon (macOS 13 or later), or the `.exe` for Windows.
2. Open it. whim lives in the menu bar or system tray and shows you around the first time.
3. Choose a folder for your spaces and sign in with GitHub. If you already use the Copilot CLI or the GitHub CLI on this
   computer, whim uses that sign-in.

Copilot runs inside whim, so there's nothing else to install. whim updates itself.

### Run it from source

You need Node.js 22.12 or later.

```bash
git clone https://github.com/patniko/whim.git
cd whim
npm install
npm start
```

## Learn more

- [User guide](./docs/user-guide.md): everything you can do, and all the shortcuts
- [Walkthrough](./walkthrough): a clickable tour in your browser
- [Reports](./docs/canvas-artifacts.md): visual reports from skills and comments
- [Sandbox](./docs/sandbox.md): limiting what an agent can reach
- [Architecture](./docs/architecture.md), [contributing](./CONTRIBUTING.md) and [releasing](./RELEASING.md)

## License

[MIT](./LICENSE) © Patrick Nikoletich
