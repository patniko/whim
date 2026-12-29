/**
 * What to tell the user for errors that come from the main process or the runtime. Their own text is written for logs:
 * codes, class names and stack fragments. Order matters, the first match wins.
 */
const REASONS: Array<[RegExp, string]> = [
  [/no_workspace/, 'Choose a workspace folder in Settings first.'],
  [/persona @?(\S+) not found/i, 'There is no agent called @$1.'],
  [/waiting-approval/, 'Answer the request above first.'],
  [/is failed, cannot/, "This worker can't take more messages. Start a new one to continue."],
  [/still starting|not available yet/i, 'The worker is still starting. Try again in a moment.'],
  [/scheduled run is still running/i, 'Its scheduled run is still going. Wait for it to finish, then try again.'],
  [/history could not be saved/i, "This conversation couldn't be saved. Keep whim open and try again."],
  [/disable sandbox/i, "The sandbox couldn't be turned off. Try again."],
  [/^agent not found$/i, "This worker isn't running right now. Send it a message first."],
  [/session (?:has )?expired|session not found|not found in database/i,
    "This worker isn't available any more. Start a new one to continue."],
  [/rate.?limit|too many requests|\b429\b/i, "Copilot's rate limit was reached. Wait a few minutes, then try again."],
  [/quota|billing|premium request/i, 'Your Copilot plan has no requests left. Check your plan on GitHub.'],
  [/unauthori[sz]ed|\b40[13]\b|authenticat|not (?:signed|logged) in/i,
    "Copilot didn't accept your sign-in. Check your GitHub account in Settings."],
  [/model\b.{0,60}\b(?:not (?:found|supported|available)|unavailable)/i, "That model isn't available. Pick another one."],
  [/context.{0,20}(?:limit|length|window)|too many tokens/i,
    'This conversation has become too long for the model. Start a new worker to continue.'],
  [/ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|fetch failed|network|offline|timed? ?out/i,
    "Couldn't reach Copilot. Check your connection and try again."],
];

/** A sentence for the user. Unknown errors get `fallback`; the original always goes to the log. */
export function plainFailure(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  if (raw) console.error('[chat]', fallback, raw);
  for (const [pattern, text] of REASONS) {
    const match = pattern.exec(raw);
    if (match) return text.replace('$1', match[1] ?? '');
  }
  return fallback;
}
