/**
 * What to tell the user when something fails.
 *
 * The main process answers with short codes, and anything it didn't expect
 * arrives as raw exception text. Neither belongs on screen.
 */

const MESSAGES: Record<string, string> = {
  no_workspace: 'Choose a workspace folder first.',
  already_exists: 'Something with that name already exists. Choose another name.',

  destination_missing: 'That folder no longer exists. Choose another one in Settings.',
  destination_not_found: 'That folder was removed from Settings.',
  unsupported_format: "whim can't export to that format.",

  invalid_frequency: 'Choose how often the skill should run.',
  invalid_time: 'Enter a time, such as 09:00.',
  invalid_day: 'Choose a day of the week.',
  invalid_time_zone: "whim doesn't know that time zone. Use a name like America/Los_Angeles.",
  invalid_read_only_servers: 'One of the sources is no longer set up. Reopen this window and choose again.',
};

export interface ErrorWording {
  /** Said when the failure has no wording of its own. */
  fallback: string;
  [code: string]: string;
}

const GENERAL: ErrorWording = { fallback: 'Something went wrong. Please try again.' };

export function describeError(error: unknown, wording = GENERAL): string {
  const text = (error instanceof Error ? error.message : typeof error === 'string' ? error : '')
    .replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '')
    .trim();

  // `merge_stale: Disk changed; retry saving.` is a code too.
  const code = /^[a-z]+(?:_[a-z]+)+\b/.exec(text)?.[0];
  if (code) return wording[code] ?? MESSAGES[code] ?? wording.fallback;

  const isSentence = /^(?:[A-Z@"“]|whim\b)[^\n]* [^\n]*$/.test(text)
    && !/\bE_?[A-Z_]{3,}\b|Error:|\bat .+:\d+:\d+|[{}<>]/.test(text);
  return isSentence ? text : wording.fallback;
}
