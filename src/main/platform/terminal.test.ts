import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Hoisted mocks ───────────────────────────────────────

const { mockExecSync, mockExecFile, mockSpawn } = vi.hoisted(() => ({
  mockExecSync: vi.fn(),
  mockExecFile: vi.fn(),
  mockSpawn: vi.fn(),
}));

vi.mock('child_process', () => ({
  execSync: mockExecSync,
  execFile: mockExecFile,
  spawn: mockSpawn,
}));

import {
  launchInTerminal,
  shellEscape,
  powershellEscape,
  cmdQuote,
  type TerminalLaunchOptions,
} from './terminal';

// ── Helpers ─────────────────────────────────────────────

const baseOptions: TerminalLaunchOptions = {
  command: '/usr/local/bin/copilot',
  args: ['--resume=abc-123'],
  cwd: '/home/user/project',
};

function stubPlatform(value: string) {
  return vi.spyOn(process, 'platform', 'get').mockReturnValue(value as NodeJS.Platform);
}

describe('shellEscape', () => {
  it('wraps strings in single quotes', () => {
    expect(shellEscape('hello')).toBe("'hello'");
  });

  it('escapes embedded single quotes', () => {
    expect(shellEscape("it's")).toBe("'it'\\''s'");
  });

  it('handles multiple single quotes', () => {
    expect(shellEscape("a'b'c")).toBe("'a'\\''b'\\''c'");
  });

  it('handles empty string', () => {
    expect(shellEscape('')).toBe("''");
  });

  it('handles paths with spaces', () => {
    expect(shellEscape('/my path/to dir')).toBe("'/my path/to dir'");
  });
});

describe('cmdQuote', () => {
  it('leaves plain tokens readable', () => {
    expect(cmdQuote('--resume=abc-123')).toBe('--resume=abc-123');
    expect(cmdQuote('C:\\Whim\\copilot.exe')).toBe('C:\\Whim\\copilot.exe');
  });

  it('quotes paths with spaces and URLs carrying cmd metacharacters', () => {
    expect(cmdQuote('C:\\Program Files\\Whim\\copilot.exe')).toBe('"C:\\Program Files\\Whim\\copilot.exe"');
    expect(cmdQuote('ws://127.0.0.1:1/?tkn=a&b')).toBe('"ws://127.0.0.1:1/?tkn=a&b"');
  });

  it('refuses a double quote it cannot carry safely', () => {
    expect(() => cmdQuote('say "hi"')).toThrow('double quotes');
  });
});

describe('powershellEscape', () => {
  it('doubles single quotes', () => {
    expect(powershellEscape("it's here")).toBe("it''s here");
  });

  it('returns plain string if no quotes', () => {
    expect(powershellEscape('hello')).toBe('hello');
  });
});

/** Let the launcher program finish, or fail with what it wrote to stderr. */
function programEnds(stderr?: string) {
  mockExecFile.mockImplementation((_file, _args, _options, done: (error: Error | null) => void) => {
    done(stderr === undefined ? null : new Error(`Command failed: ${stderr}`));
  });
}

describe('launchInTerminal', () => {
  let platformSpy: ReturnType<typeof stubPlatform>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    programEnds();
  });

  afterEach(() => {
    platformSpy?.mockRestore();
  });

  // ── macOS ───────────────────────────────────────────

  describe('macOS', () => {
    beforeEach(() => {
      platformSpy = stubPlatform('darwin');
    });

    it('runs the command in Terminal with every argument quoted for the shell', async () => {
      await launchInTerminal({
        command: '/Applications/Whim Beta.app/copilot',
        args: ['--ahp', 'ws://127.0.0.1:1/?tkn=abc'],
        cwd: "/Users/o'neil/project",
        signalPath: '/path/to/signal',
      });

      const [file, args] = mockExecFile.mock.calls[0] as [string, string[]];
      expect(file).toBe('osascript');
      expect(args[0]).toBe('-e');
      expect(args[1]).toContain('tell application "Terminal"');
      expect(args[1]).toContain(`do script "cd '/Users/o'\\\\''neil/project' && '/Applications/Whim Beta.app/copilot' '--ahp' 'ws://127.0.0.1:1/?tkn=abc' ; touch '/path/to/signal'"`);
    });

    it('says how to allow it when macOS refused, and otherwise only that it failed', async () => {
      programEnds('36:60: execution error: Not authorized to send Apple events to Terminal. (-1743)');
      await expect(launchInTerminal(baseOptions)).rejects.toThrow('Privacy & Security → Automation');
      programEnds('execution error: Terminal got an error (-600)');
      await expect(launchInTerminal(baseOptions)).rejects.toThrow('Terminal could not be opened. Please try again.');
    });
  });

  // ── Windows ─────────────────────────────────────────

  describe('Windows', () => {
    beforeEach(() => {
      platformSpy = stubPlatform('win32');
    });

    it('starts cmd.exe through an encoded PowerShell script with quoted arguments', async () => {
      await launchInTerminal({
        command: 'C:\\Program Files\\Whim\\copilot.exe',
        args: ['--ahp', 'ws://127.0.0.1:1/?tkn=abc', '--resume=abc-123'],
        cwd: "C:\\Users\\Jürgen o'neil",
        signalPath: 'C:\\Users\\o neil\\exit',
      });

      const [file, args] = mockExecFile.mock.calls[0] as [string, string[]];
      expect(file).toBe('powershell.exe');
      expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
      // UTF-16 base64 keeps non-ASCII paths intact on the way to PowerShell.
      const script = Buffer.from(args[3], 'base64').toString('utf16le');
      expect(script).toContain(
        `-ArgumentList '/s /k ""C:\\Program Files\\Whim\\copilot.exe" --ahp "ws://127.0.0.1:1/?tkn=abc" --resume=abc-123 & echo.>"C:\\Users\\o neil\\exit""'`,
      );
      expect(script).toContain("-WorkingDirectory 'C:\\Users\\Jürgen o''neil'");
    });

    it('rejects when no window opened', async () => {
      programEnds('Start-Process : This command cannot be run');
      await expect(launchInTerminal(baseOptions)).rejects.toThrow('A terminal window could not be opened.');
    });
  });

  // ── Linux ───────────────────────────────────────────

  describe('Linux', () => {
    beforeEach(() => {
      platformSpy = stubPlatform('linux');
      mockSpawn.mockReturnValue({ pid: 9999, unref: vi.fn() });
    });

    it('uses the first terminal that is installed', async () => {
      mockExecSync.mockImplementationOnce(() => { throw new Error('not found'); }); // gnome-terminal
      await launchInTerminal({ ...baseOptions, signalPath: '/sig' });
      expect(mockSpawn).toHaveBeenCalledWith(
        'konsole',
        ['-e', 'bash', '-c', "cd '/home/user/project' && '/usr/local/bin/copilot' '--resume=abc-123' ; touch '/sig'"],
        { detached: true, stdio: 'ignore' },
      );
    });

    it('rejects when none is', async () => {
      mockExecSync.mockImplementation(() => { throw new Error('not found'); });
      await expect(launchInTerminal(baseOptions)).rejects.toThrow('No terminal app was found.');
    });
  });
});
