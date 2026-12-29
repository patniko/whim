import { app } from 'electron';
import * as fs from 'fs';
import { launchInTerminal } from './platform/terminal';
import { getBundledCopilotCandidates, isLinuxMuslRuntime } from './copilot-runtime-path';

let resolvedBundledCliPath: string | null = null;
let bundledCliResolved = false;

/**
 * The Copilot CLI executable that ships with whim. Terminal sessions always use
 * it, so the app needs no separate CLI install or setup; SDK sessions run in
 * whim's own in-process runtime instead.
 */
export function resolveBundledCliPath(): string | null {
  if (bundledCliResolved) return resolvedBundledCliPath;
  bundledCliResolved = true;

  const candidates = getBundledCopilotCandidates(
    app.getAppPath(),
    process.platform,
    process.arch,
    isLinuxMuslRuntime(),
  );
  resolvedBundledCliPath = candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
  if (resolvedBundledCliPath) {
    console.log(`[session] Bundled CLI: ${resolvedBundledCliPath}`);
  } else {
    console.error(`[session] Bundled CLI not found. Searched:\n  ${candidates.join('\n  ')}`);
  }
  return resolvedBundledCliPath;
}

/**
 * Open the bundled Copilot CLI in a new terminal window. Rejects when the
 * terminal could not be opened, so callers never report a launch that did not
 * happen.
 */
export async function launchCliInTerminal(args: string[], cwd: string, signalPath?: string): Promise<void> {
  const cli = resolveBundledCliPath();
  if (!cli) throw new Error('The Copilot CLI that comes with whim is missing. Reinstall whim to restore it.');
  // Left to itself, the interactive CLI uploads its sessions to GitHub. Nothing
  // whim starts leaves this computer unless the user turns on remote control.
  await launchInTerminal({ command: cli, args: ['--sync-session=off', ...args], cwd, signalPath });
}

/** Resume a CLI-owned session in a new terminal running the bundled CLI. */
export function launchSessionInTerminal(sessionId: string, cwd: string, signalPath?: string): Promise<void> {
  return launchCliInTerminal([`--resume=${sessionId}`], cwd, signalPath);
}
