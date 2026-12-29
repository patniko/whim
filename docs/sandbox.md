# Sandbox

A sandbox limits what an agent can reach on your computer, whatever you approve. Use it for work you want to leave alone, or
for code you don't know yet. To see one in action, try `@sandbox show me how you work`.

## Turn it on

In **Settings → Agents**, choose an agent and turn on **Run in a sandbox**. It uses the rules of `@agent` unless you turn
that off and set its own:

| Rule | At first | What it does |
|---|---|---|
| Read and change files in the space's folder | On | This is where the agent works. |
| Folders it may also read and change, or only read | None | One full path per line. `~` is your home folder. |
| Folders it must never open | None | Wins over the folders above. |
| Use MCP servers | Off | Tools from other apps, see **Settings → Tools**. |
| Fetch web pages | Off | With whim's own tool, so without letting commands use the internet. |
| Let shell commands use the internet, or the local network | Off | `git fetch` needs the internet, for example. |
| Inside the sandbox | Ask me before it runs commands | **Don't ask** lets everything the sandbox allows happen by itself. |

Changes apply to workers you start or continue from then on. An agent with **Runs on** set to a cloud sandbox or the Copilot
cloud agent doesn't work on your computer, so these rules don't apply to it.

## When a worker wants more

It stops and shows you exactly what it wants: the file, the full command, the address, or the tool. You can answer in its
chat, on the Workers tab, beside the canvas, in the comment thread or on your phone:

- **Allow once** lets it do this one thing.
- **Allow for this worker** is offered for files and MCP servers. It adds just the access it asked for: being allowed to read
  a file doesn't let it change the file.
- **Turn off sandbox** removes every limit until the worker is stopped or whim restarts. You can't do this from a browser.
- **Don't allow** refuses. The worker hears that and carries on without it.

Yolo mode approves what happens inside the sandbox, but never lets a worker out of it. In a scheduled run nobody is there to
ask, so anything beyond the sandbox is refused, and the result says so.

A sandboxed agent's helpers (sub-agents) share its limits. It can't see or steer other workers.

## Where it works

On a Mac, on Linux with Bubblewrap, and on versions of Windows that can isolate programs. On any other computer, whim doesn't
start a sandboxed agent and tells you why.

## How it works

The Copilot runtime enforces the sandbox. The operating system contains the commands, and the runtime checks its own tools
that read and change files.

- `SandboxPolicy` in `src/shared/ipc-contract.ts` holds the rules. `buildRuntimeSandboxConfig` in
  `src/main/agents/sandbox-launch.ts` turns them into the runtime's `permissions.sandbox` option. **Open config preview** in
  Settings shows the result.
- `allowBypass` makes the runtime ask instead of failing. Such a request has `requestSandboxBypass`, and `sandboxBlock` turns
  it into what the user sees. `agents/interaction-broker.ts` asks and passes the answer on.
- A session forgets its sandbox when it's loaded again, so `openSession` in `agents/session-config.ts` sets it up every time.
- An agent that keeps no history has a file system of its own, in which whim opens the files. The runtime can't see where a
  link leads there, so `requireNoWayOut` refuses the ones that lead out of the sandbox.
- For MCP servers whim decides: without **Use MCP servers** the agent starts without them, and a tool of any other server
  asks first.
