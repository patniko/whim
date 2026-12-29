import { execFile, execSync, spawn } from 'child_process';
import { promisify } from 'util';

const run = promisify(execFile);

export interface TerminalLaunchOptions {
  /** Executable to run (e.g. the CLI path) */
  command: string;
  /** Arguments to pass to the command; each is quoted for the target shell */
  args?: string[];
  /** Working directory for the terminal */
  cwd: string;
  /** Optional file path to touch when the command exits (exit signal) */
  signalPath?: string;
}

/**
 * Run a command in a new window of the system's terminal: Terminal on macOS, a
 * console window on Windows, or the first known terminal on Linux. Rejects with
 * a message for the user when no window could be opened.
 */
export function launchInTerminal(options: TerminalLaunchOptions): Promise<void> {
  switch (process.platform) {
    case 'darwin':
      return launchMacOS(options);
    case 'win32':
      return launchWindows(options);
    default:
      return launchLinux(options);
  }
}

// ── Shell escaping ──────────────────────────────────────

/** Escape a string for use inside single-quoted POSIX shell arguments */
export function shellEscape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** Escape a string for use inside PowerShell single-quoted strings (double the quotes) */
export function powershellEscape(s: string): string {
  return s.replace(/'/g, "''");
}

/**
 * Quote one argument for a cmd.exe command line. Plain tokens stay readable;
 * anything else (spaces in an install path, `?` and `&` in a URL) is wrapped in
 * double quotes, inside which cmd treats its operators as literal text.
 */
export function cmdQuote(arg: string): string {
  if (arg.includes('"')) throw new Error('Terminal arguments cannot contain double quotes');
  return /^[A-Za-z0-9_\-+=.,:/\\@]+$/.test(arg) ? arg : `"${arg}"`;
}

/** Quote a string as an AppleScript string literal. */
function appleScriptString(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function posixCommand(options: TerminalLaunchOptions): string {
  return [options.command, ...(options.args || [])].map(shellEscape).join(' ');
}

function windowsCommand(options: TerminalLaunchOptions): string {
  return [options.command, ...(options.args || [])].map(cmdQuote).join(' ');
}

// ── macOS: AppleScript + Terminal.app ───────────────────

async function launchMacOS(options: TerminalLaunchOptions): Promise<void> {
  const exitSignal = options.signalPath ? ` ; touch ${shellEscape(options.signalPath)}` : '';
  const shellCommand = `cd ${shellEscape(options.cwd)} && ${posixCommand(options)}${exitSignal}`;
  const script = `tell application "Terminal"
    do script ${appleScriptString(shellCommand)}
    activate
  end tell`;

  try {
    // The first time, macOS asks the user whether whim may control Terminal,
    // and this waits for the answer.
    await run('osascript', ['-e', script], { timeout: 120_000 });
  } catch (error) {
    console.error('[platform/terminal] macOS launch failed:', error);
    throw new Error(String(error).includes('-1743') // errAEEventNotPermitted
      ? "whim isn't allowed to open Terminal. Allow it in System Settings → Privacy & Security → Automation, then try again."
      : 'Terminal could not be opened. Please try again.');
  }
}

// ── Windows: PowerShell + cmd.exe ───────────────────────

async function launchWindows(options: TerminalLaunchOptions): Promise<void> {
  const exitSignal = options.signalPath ? ` & echo.>${cmdQuote(options.signalPath)}` : '';
  // `/s` strips only the outermost quotes, so every quoted argument survives.
  const cmdArgs = `/s /k "${windowsCommand(options)}${exitSignal}"`;
  // Stop makes a failed Start-Process exit non-zero, so its error is reported;
  // progress records would otherwise reach stderr as CLIXML noise.
  const script = `$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; Start-Process -FilePath 'cmd.exe' -ArgumentList '${powershellEscape(cmdArgs)}' -WorkingDirectory '${powershellEscape(options.cwd)}'`;
  // Passed as UTF-16 base64, the script keeps non-ASCII paths intact (stdin
  // would be read in the console's code page) and its text never meets another
  // command line's quoting rules.
  const encoded = Buffer.from(script, 'utf16le').toString('base64');

  try {
    await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 30_000 },
    );
  } catch (error) {
    console.error('[platform/terminal] Windows launch failed:', error);
    throw new Error('A terminal window could not be opened. Please try again.');
  }
}

// ── Linux: try common terminal emulators ────────────────

interface LinuxLauncher {
  cmd: string;
  buildArgs: (shellCommand: string) => string[];
}

const LINUX_LAUNCHERS: LinuxLauncher[] = [
  {
    cmd: 'gnome-terminal',
    buildArgs: (c) => ['--', 'bash', '-c', c],
  },
  {
    cmd: 'konsole',
    buildArgs: (c) => ['-e', 'bash', '-c', c],
  },
  {
    cmd: 'xfce4-terminal',
    buildArgs: (c) => ['-e', `bash -c ${shellEscape(c)}`],
  },
  {
    cmd: 'x-terminal-emulator',
    buildArgs: (c) => ['-e', `bash -c ${shellEscape(c)}`],
  },
  {
    cmd: 'xterm',
    buildArgs: (c) => ['-e', `bash -c ${shellEscape(c)}`],
  },
];

async function launchLinux(options: TerminalLaunchOptions): Promise<void> {
  const exitSignal = options.signalPath
    ? ` ; touch ${shellEscape(options.signalPath)}`
    : '';
  const command = `cd ${shellEscape(options.cwd)} && ${posixCommand(options)}${exitSignal}`;

  for (const launcher of LINUX_LAUNCHERS) {
    try {
      execSync(`which ${launcher.cmd}`, { timeout: 2_000, stdio: 'ignore' });

      const proc = spawn(launcher.cmd, launcher.buildArgs(command), {
        detached: true,
        stdio: 'ignore',
      });
      proc.unref();
      if (proc.pid) return;
    } catch {
      continue;
    }
  }
  throw new Error('No terminal app was found. Install one, such as GNOME Terminal or xterm, and try again.');
}
