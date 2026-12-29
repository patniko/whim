import { getCopilotClient } from './ai';
import { getConfigValue } from './config';

/**
 * The model chosen in Settings, for sessions whose agent doesn't name one.
 * Skipped when this account no longer offers it: a retired model would fail
 * every request, where Copilot's own default still works.
 */
export async function defaultModel(): Promise<string | undefined> {
  const chosen = getConfigValue('model');
  if (!chosen) return undefined;
  try {
    const offered = (await getCopilotClient()?.rpc.models.list({}))?.models;
    if (offered?.length && !offered.some(model => model.id === chosen)) return undefined;
  } catch { /* offline or signed out: the session itself reports that */ }
  return chosen;
}
