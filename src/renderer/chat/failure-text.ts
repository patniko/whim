import { describeError } from '../lib/describe-error';

/**
 * What to tell the user for errors that come from the Copilot runtime. Their own text is written for logs.
 * Order matters, the first match wins.
 */
const REASONS: Array<[RegExp, string]> = [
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

/** A sentence for the user, which whim's own errors already are. The rest get `fallback`. The original always goes to the log. */
export function plainFailure(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  if (raw) console.error('[chat]', fallback, raw);
  return REASONS.find(([pattern]) => pattern.test(raw))?.[1] ?? describeError(raw, { fallback });
}
