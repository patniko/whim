import { expect, it } from 'vitest';
import { workerSummary } from './failure-text';

it.each([
  // Summaries are cut off, here before the code that says it was refused.
  ['Failed to get response from the AI model; retried 5 times (total retry wait time: 23.00 seconds) Last error: Failed native model HTTP request: error sending request for url (https://api.githubcopilot.com/chat/completions): client error (Connect): tunnel error: failed to crea',
    "Couldn't reach Copilot. Check your connection and try again."],
  ['Failed to get response from the AI model; retried 5 times. Last error: 503 Service Unavailable', "Copilot didn't answer. Try again in a moment."],
])('explains why a worker failed: %s', (error, expected) => {
  expect(workerSummary({ status: 'failed', summary: `Error: Execution failed: ${error}` })).toBe(expected);
});
