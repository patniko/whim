# User guide

whim is a pane that slides in from the edge of your screen. What you capture in it becomes a **space**: something to get
done, with a page of its own called a **canvas**. **Agents** are the helpers you can call on, and a **worker** is an agent
doing one job for you.

- [Get started](#get-started)
- [Capture](#capture)
- [Spaces](#spaces)
- [Canvases](#canvases)
- [Workers and agents](#workers-and-agents)
- [Skills](#skills)
- [Activity](#activity)
- [Use whim from a browser](#use-whim-from-a-browser)
- [Settings](#settings)
- [Shortcuts](#shortcuts)
- [When something goes wrong](#when-something-goes-wrong)

## Get started

The first time you open whim, it shows you around and then asks for three things:

1. **A folder.** Your spaces are saved there as Markdown files, so you can also open them in any other app.
2. **Your GitHub account.** Copilot runs inside whim. If you're signed in to the Copilot CLI or the GitHub CLI on this
   computer, whim uses that. Otherwise, sign in from your browser or with a code.
3. **A model.** It reads what you capture and runs every agent that doesn't have a model of its own.

There are two ways to open and hide whim: press `Cmd+Shift+Space` on a Mac or `Ctrl+Shift+Space` on Windows, or click its
icon in the menu bar or system tray. Press `?` at any time to see the shortcuts, or to replay the quick start.

The pane hides when you click somewhere else, unless you've started typing or have a chat open. The pin at the bottom keeps
it open and on top. Drag the pane to the other side of the screen if you'd rather have it there.

## Capture

**Type** what needs to get done and press `Enter`. The first line becomes its title, and Copilot picks out the client and
the due date if you mention them. `Shift+Enter` starts a new line.

**Speak** by pressing `Space` while the box is empty, and `Space` again to stop. Your words are turned into text on your
computer and put in the box, so you can check them first. A recording can be up to 8 minutes long, in English. The first one
takes a little longer, because whim downloads what it needs to understand you.

**Start with a blank page** by pressing `Enter` in an empty box. If you don't write anything, the space is thrown away.

**Put an agent to work** by starting with its name: `@editor shorten the launch post`. This works on every tab, and with
the names of your skills too.

You can capture without a connection. A space that says "Waiting for Copilot" is safely stored, and gets its due date once
Copilot can be reached. "Tomorrow" still means the day after you wrote it.

## Spaces

The first tab has the name of your workspace and lists everything that isn't done. Click a space to open its canvas.

- **Finish it** with the circle in front. If the space is something you do regularly, like a weekly status update, whim
  makes the next one.
- **Set a due date** by pointing at the space and choosing the calendar, or by clicking the date it has. Write it the way
  you'd say it: `tomorrow`, `Friday`, `12 Jan`.
- **Focus on it** with the target. It then stays at the top of every tab until you're done.
- **Open its workers and reports** from the labels under the title.

A "Similar" hint means you've done something like this before.

**Search** with `Shift+Tab`. It looks in titles and canvases, and includes what you've finished. Search also works on the
Skills and Workers tabs.

## Canvases

A canvas is a Markdown document. Use the toolbar, or type Markdown and watch it turn into formatted text. The `</>` button
shows the source.

Each canvas opens in its own window, and clicking another space reuses that window. To open a second one, press
`Cmd+Enter` or `Ctrl+Enter` with the space selected. Pinning a canvas keeps it on top and to itself.

### Links and files

- **Link text** with `Cmd/Ctrl+K`, or paste an address over it. Click a link to open it.
- **Link another space** with `Cmd/Ctrl+P`.
- **Add files** of up to 25 MB by pasting them or dropping them where you want them. They're kept in the space's folder,
  but not in Git.
- **Record a clip** of up to 5 minutes with the microphone. The recording and its text are added where your cursor is.

### Comments

Select some text and choose **Comment**, or press `Cmd/Ctrl+Shift+M`. Mention an agent in a comment to have it answer you
or change the text.

A comment moves along with its text. If you delete that text, the comment is still listed under "comments without a place",
where you can answer, resolve or delete it.

### Pages

A canvas can have more pages. Add one from the **⋯** menu, or select text and press `Cmd/Ctrl+Shift+O` to move it to a page.
`Cmd/Ctrl+Shift+F` makes a new space from the selected text.

### Saving

whim saves two seconds after you stop typing, and at least every ten seconds while you type. You, an agent and another
window can all write in the same canvas at once: whim combines the changes. Text you haven't touched is never rewritten.

If something can't be saved, whim says why, keeps your text and tries again. It won't close or quit without asking you
first.

### Version history

Choose **Version history** in the **⋯** menu to see earlier versions by date, read one, or bring it back. whim keeps a
version each time you finish editing. Your current text is kept before an old version returns, so you can change your mind.

This uses Git. In a new, empty folder whim sets it up for you. If your folder already had files in it, the same menu offers
to turn it on: a copy of everything in the folder is then saved, except attachments and files over 50 MB.

If the folder is connected to a repository, for example on GitHub, the bottom of the pane shows whether it's up to date and
lets you push and pull. That's also how you use one workspace on two computers.

### Share a canvas

The share button copies a canvas as Markdown or turns it into a PDF, a Word document or a Markdown file. To save copies
straight to a folder, for example in OneDrive, add it under **Settings → General → Export destinations**. Comments aren't
included.

## Workers and agents

### Give an agent work

| Where | How |
|---|---|
| In a comment | Select text, comment, and mention an agent: `@dev is this still true?` |
| In the text | Write `@editor turn this into a table` on a line and press `Enter` at its end |
| In the pane | Type `@agent` and what it should do |
| On the Workers tab | Type a job, or press `Enter` in an empty box to start with a chat |

These agents come with whim. Change them or add your own under **Settings → Agents**.

| Agent | What it does |
|---|---|
| `@agent` | Anything. It works when you don't name another one. |
| `@editor` | Edits the canvas and explains what it changed |
| `@artifact` | Researches a question and gives you a [report](./canvas-artifacts.md) |
| `@dev` | Changes code, on a branch in a separate Git worktree |
| `@pr` | Hands the job to the Copilot cloud agent, which opens a pull request on GitHub |
| `@cloud` | Works on a temporary machine at GitHub instead of on your computer, and keeps going while whim is closed |
| `@secret-agent` | Keeps no history of the conversation |
| `@sandbox` | Shows how the [sandbox](./sandbox.md) works |

`@pr` needs a workspace that is a GitHub repository with the Copilot cloud agent turned on.

### Follow along

The Workers tab shows what every worker is doing. A dot on the tab means one of them needs you. Click a worker to open its
chat, where you can:

- read what it did, with every command and file change
- send a follow-up, with files if you like, even after it has finished or failed
- choose another model, or stop it
- open its helpers (sub-agents), send them a message, or stop them
- continue in the Copilot CLI, with the terminal button. Both show the same conversation.

A chat follows new messages until you scroll up, and starts again when you scroll back to the end.

**Remote control** (the phone button) gives you a link and a QR code to follow and steer a worker from GitHub, wherever you
are. It's off until you turn it on, and off again after whim restarts.

### Permissions

A worker asks before it runs a command, changes a file, or does something else that could matter. It reads files and public
web pages without asking. If whim is hidden you get a notification, and can often answer right there. When you say no, the
worker stops and waits for you to tell it what to do instead.

- **Yolo mode** (the flame) approves everything for one worker without asking. Use it only for work you'd trust without
  looking.
- **The sandbox** (the lock) limits the files, commands and sites a worker can reach, whatever it's approved for. See
  [Sandbox](./sandbox.md).

## Skills

A skill is a set of instructions you use more than once, such as "prepare my weekly update".

- **Make one** by describing it on the Skills tab, or with **Save as a skill…** in the **⋯** menu of a canvas.
- **Run it** with the play button, or type its name: `@weekly-update focus on the launch`. Each run gets a space.
- **Link it to a canvas** with **Link skills…** in the **⋯** menu. Agents that work there then know it.

Skills are folders in `.agents/skills/` in your workspace, each with a `SKILL.md`. Copy one there and it shows up. This is
the format the Copilot CLI uses too. A skill can also make a [report](./canvas-artifacts.md#skills-that-make-reports).

### Schedules

Choose the clock on a skill to run it every day, on weekdays, every week, every two weeks or every month. Each run makes a
space with the date and writes its result on the canvas. The next run sees that result, so it can leave out what you've
already dealt with.

- **When it runs.** On this computer, while whim is open with this workspace. If a time was missed, the skill runs once when
  you're back.
- **What it may do.** Nobody is there to ask, so a scheduled run can read your workspace, and read from the sources you
  choose. It can't send messages or change anything in them. If something was out of reach, the result says so.
- **What you see.** The skill shows how the last run went. You get a notification when there's something to look at, and
  none when there's nothing to follow up on.

To change a result, open its worker and say what should be different. Try it with
[Missed messages](../examples/skills/missed-messages/SKILL.md), which finds requests you haven't answered.

Schedules belong to one computer. They aren't shared through Git, so a second computer doesn't run them again.

## Activity

The last tab lists what you've finished, day by day. Click a space to open it, or use the arrow to bring it back. Above the
list you can see how much you and your workers got done in the past six months.

## Use whim from a browser

You can open whim on your phone or another computer while it runs on this one. It's off until you turn it on:

1. Go to **Settings → Remote** and turn on **Use whim from a browser**.
2. Choose which networks may reach it. Tailscale or another VPN is the safest choice for using it away from home.
3. Scan the QR code, or open one of the addresses.

Connections from other devices are encrypted. whim makes its own certificate, so browsers warn you the first time. You can
use your own certificate to avoid that.

The QR code opens the full interface. For a lighter one, made for a small screen and a slow connection, remove `/desktop/`
from the address.

Some things only work in the app: Settings, switching workspaces, sharing and exporting, opening reports, attaching files to
a chat, and turning off a worker's sandbox.

**Keep it safe.** Anyone with the QR code or the pairing token can use whim, including the agents on your computer. Settings
shows every paired browser and lets you remove one. **Regenerate** makes a new token and signs everyone out.

## Settings

**Profiles** keep work and personal apart. Each has its own folder, name and color. Click the whim logo to switch, or press
`Cmd/Ctrl+Shift+P`.

**MCP servers** give agents more tools. whim already uses the ones set up for the Copilot CLI in
`~/.copilot/mcp-config.json` and in Copilot plugins. Add others by their command or address. Servers that need environment
variables or headers belong in that file.

**CLI tools** tell agents which commands on your computer to use, and when.

**Agents.** Each one has instructions, a place to run and optionally a model of its own. You can let it start in yolo mode or
in a sandbox, keep no history, or publish a report when it's mentioned.

**Updates** install when you restart whim. You can choose to be asked before they're downloaded.

Your settings are in one file, which every version of whim uses. Your GitHub sign-in isn't in it: that's kept by your
operating system.

| | |
|---|---|
| macOS | `~/Library/Application Support/whim/config.json` |
| Windows | `%APPDATA%\whim\config.json` |

## Shortcuts

Those marked • can be changed under **Settings → Shortcuts**. On Windows, use `Ctrl` for `Cmd`.

| In the pane | |
|---|---|
| Show or hide whim • | `Cmd+Shift+Space` |
| Save what you wrote | `Enter` |
| Search • | `Shift+Tab` |
| Record, in an empty box | `Space` |
| Move between tabs | `←` `→` |
| Move through a list • | `↑` `↓` |
| Open the selected space • | `Enter` |
| Open it in a new window • | `Cmd+Enter` |
| Switch profile • | `Cmd+Shift+P` |
| Close or go back • | `Esc` |
| Help | `?` |

| In a canvas | |
|---|---|
| Comment | `Cmd+Shift+M` |
| New space from the selection | `Cmd+Shift+F` |
| Move the selection to a page | `Cmd+Shift+O` |
| New page • | `Cmd+Shift+N` |
| Link a space | `Cmd+P` |
| Link | `Cmd+K` |
| Bold, italic | `Cmd+B`, `Cmd+I` |
| Inline code, strikethrough | `Cmd+E`, `Cmd+Shift+X` |
| Numbered list, bulleted list, checklist | `Cmd+Alt+7`, `Cmd+Alt+8`, `Cmd+Alt+9` |
| Indent and outdent a list item | `Tab`, `Shift+Tab` |
| Paste without formatting | `Cmd+Shift+V` |
| Go to the toolbar | `Alt+F10` |
| Keep the window on top • | `Cmd+Shift+T` |
| Save now | `Cmd+S` |

## When something goes wrong

- **The shortcut does nothing.** Another app may be using it. Choose a different one under **Settings → Shortcuts**.
- **whim can't open your workspace.** The folder may have moved, or be on a drive that isn't connected. whim opens it as soon
  as it's back, or lets you choose another folder.
- **macOS asks whether whim may control Terminal.** That's how it opens the Copilot CLI. You can change your answer in System
  Settings → Privacy & Security → Automation.
- **Your settings are gone.** If the settings file was damaged, whim starts with a new one and keeps the old one next to it
  as `config.damaged-<time>.json`. Your spaces aren't affected.
- **An update doesn't install.** **Settings → General → Open update log** has the details.

Still stuck? [Open an issue](https://github.com/patniko/whim/issues) with your whim version and what happened.
