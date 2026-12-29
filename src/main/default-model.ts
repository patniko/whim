import { getCopilotClient } from './ai';
import { getConfigValue } from './config';

/** The last choice that was on offer, so that not every worker has to wait for the list. */
let confirmed: { client: unknown; model: string } | undefined;

/**
 * The model chosen in Settings, for sessions whose agent doesn't name one.
 * Skipped when this account no longer offers it: a retired model would fail
 * every request, where Copilot's own default still works.
 */
export async function defaultModel(): Promise<string | undefined> {
  const chosen = getConfigValue('model');
  if (!chosen) return undefined;
  const client = getCopilotClient();
  // Signing in with another account brings a new client.
  if (client && confirmed?.client === client && confirmed.model === chosen) return chosen;
  try {
    const offered = (await client?.rpc.models.list({}))?.models;
    if (offered?.length) {
      if (!offered.some(model => model.id === chosen)) return undefined;
      confirmed = { client, model: chosen };
    }
  } catch { /* offline or signed out: the session itself reports that */ }
  return chosen;
}
