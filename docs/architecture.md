# Architecture

whim is an Electron app in TypeScript. One main process owns the data, the agents and the windows. Every window, and every
browser that connects to it, is a client that asks the main process to do things and hears about changes.

```mermaid
flowchart LR
  subgraph Clients
    P[Pane, canvas and<br/>Settings windows]
    B[Browser: /desktop/<br/>same interface]
    M[Phone page]
  end
  subgraph Main[Main process]
    H[Command handlers]
    A[Workers and agents]
    S[storage.ts]
    C[Copilot runtime<br/>in-process]
  end
  P -- IPC --> H
  B -- HTTP and WebSocket --> H
  M -- HTTP and WebSocket --> H
  H --> A --> C
  H --> S --> W[Storage worker]
  A --> S
  W --> F[(Workspace folder)]
```

## Where things are

| Folder | What's in it |
|---|---|
| `src/main/` | The main process: startup, windows, tray, storage, Git, exports, updates |
| `src/main/ipc/` | The handlers behind every command, by topic |
| `src/main/agents/` | Running workers: sessions, permissions, sandbox, comments that start agents |
| `src/main/canvas/` | [Reports](./canvas-artifacts.md), called artifacts in the code |
| `src/main/services/` | Schedules, recurring spaces, saving and merging documents |
| `src/main/tools/` | Tools that whim gives to agents |
| `src/main/web/` | Remote web access: server, pairing, certificates, network interfaces |
| `src/renderer/` | The interface. `app.ts` runs the window; lists, chat, canvas and Settings are parts of their own |
| `src/web/` | The phone page, and the shim that runs `src/renderer` in a browser (`desktop/`) |
| `src/shared/` | Types and logic used on both sides, including the command contract |

## Commands and events

`src/shared/ipc-contract.ts` lists every command and event with its types. To add a command:

1. Describe it in `ipc-contract.ts`.
2. Handle it with `registerIpcHandler` in `src/main/ipc/`, which checks the types.
3. Add a method to `src/shared/whim-api.ts`, which the preload script and the browser both use.
4. Decide in `src/shared/web-access.ts` whether a browser may use it. Nothing compiles until you have.

There is one handler per command, whoever calls it. Errors that a user can act on are returned as `{ error }` in plain words,
and shown as they are. `notifyAllWindows` sends an event to every window and browser.

**The open workspace.** A command belongs to the workspace that was open when it was called (`workspace-context.ts`). While
workspaces are switched, commands that need one are refused, and anything still running for the old one can't touch the new
one or announce its results there.

## Storage

The Markdown files in the workspace are the user's documents. Everything else is in an append-only event log, with a SQLite
cache built from it. All of it is read and written by one worker thread, so a slow disk never blocks the interface.
[How whim stores a workspace](../src/main/persistence/README.md) has the format and the rules for changing it.

Git is optional. `workspace.ts` runs it one command at a time. Commits happen shortly after a canvas is closed or a space
changes. A pull merges, and settles conflicts in whim's own files by itself.

## Documents

A space's canvas, its pages, skills and other Markdown files are all *documents*, each with an id
(`src/renderer/document-session.ts`). `services/canvas-editor-state.ts` is the only code that writes them.

- **Every save says which text it started from.** If the file has moved on since, both sets of changes are merged
  (`shared/text-merge.ts`), whoever made the other one: a second window, a phone, an agent or another app. Nobody waits for a
  lock.
- **Untouched text stays as it was written.** The editor (Milkdown) only serializes blocks that were edited.
- **Comments live in the document**, in a `:::whim-comments` block at the end, and merge by id. Properties are YAML at the
  top. The editor sees neither (`shared/canvas-document.ts`).

## Workers

`agent-service.ts` is the way in. Each worker is a session of the Copilot SDK, started and followed by
`agents/sdk-runner.ts`:

- **Where it runs.** On this computer, in a cloud sandbox with the same SDK, or as a job for the Copilot cloud agent
  (`cloud-agent.ts`), which is polled until its pull request is there.
- **How it's set up.** The runtime forgets an agent's sandbox, tools and instructions when it loads a session again. So a new
  session and one that continues both go through `openSession` in `agents/session-config.ts`.
- **What it may do.** Every request for permission, question or form goes through `agents/interaction-broker.ts`. It applies
  yolo mode, shows the request wherever the user is, and takes it back once it's answered anywhere. The runtime enforces the
  [sandbox](./sandbox.md).
- **What it did.** Events are stored as they arrive, so a chat can be read page by page and continued after a restart.

### The Copilot runtime

The runtime is a native library that runs inside whim's main process (`ai.ts`). There's no CLI to install, and no other
process to look after. It also means a crash in the runtime would take whim with it.

Native code can't be loaded from Electron's archive, so the packages are unpacked next to it. The SDK has no option for the
path. `sdk-runtime-start.ts` therefore sets `COPILOT_CLI_PATH` for the moment it takes to start.

Sessions that keep no history use a second client that writes nothing to disk. **Open in Copilot CLI** shares a running
session with the CLI that comes with whim, over a connection that only this computer and account can use (`ahp-host.ts`).

### Reading spaces

Copilot looks for a client and a due date in what the user writes, and decides whether a completed space repeats
(`services/space-reading.ts`). Each question gets a small session of its own, without tools or the coding prompt, that is
deleted afterwards (`askForJson` in `ai.ts`). When Copilot can't be reached, the space goes on a list in `.whim/local` and
is asked about again: on a timer, when Copilot starts, after signing in, and when the computer wakes up.

## Skills and schedules

Skills are folders with a `SKILL.md`. `skill-watcher.ts` keeps an index of them. Schedules are stored per computer, outside
Git, so that two computers don't both run one (`services/skill-schedule-store.ts`). `services/scheduler.ts` starts what's
due, one catch-up run at most, and records each step so that an interrupted run is finished or retried once.

## Remote web access

`web/server.ts` serves two interfaces: the real one at `/desktop/` and the phone page at `/`. Both call the same handlers.

- **Pairing.** The token from Settings is exchanged for a cookie per browser. Wrong tokens lock an address out for a while.
  Requests need the right host name and origin.
- **Encryption.** Anything but this computer needs HTTPS. whim makes a certificate, or uses the user's own.
- **Staying in step.** Events are numbered. A browser that was away asks for what it missed, or reloads when that's too much.
  Commands carry the workspace they were meant for and are refused if it has changed.

## Starting, switching and quitting

`main.ts` shows the pane first and lets everything else follow, so that no failure there can keep whim from opening.
`open-workspace.ts` opens, switches and closes workspaces, one at a time. If the new one can't be opened, whim goes back to
the old one.

whim's pages only run scripts of their own (`page-policy.ts`), since they show text that agents and websites wrote.

Before a window, a workspace or whim closes, `lifecycle.ts` asks every window involved to save. If one can't, nothing closes
until the user decides. After that each step has a time limit, so quitting always ends.

## Building

`scripts/build-renderer.js` bundles the interface with esbuild. The editor, the chat and Settings load when they're first
needed. File names contain a hash of the content, which lets browsers cache them. A service worker keeps the phone page
available offline, but never the user's data.

electron-builder packages the app. `scripts/verify-package.js` starts the packaged app's native parts, since that is what
breaks unnoticed. [Releasing](../RELEASING.md) describes how versions are published.

To see where time goes, start whim with `WHIM_PERF=1`, or add `?perf=1` to the address and call `window.__whimPerformance()`.
Only names, counts and durations are recorded.
