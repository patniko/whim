import { webAccessFor } from '../../shared/web-access';
import { canReadSetting, canWriteSetting } from '../../shared/settings-access';
import { callRegisteredHandler } from '../ipc/registry';

export class GatewayError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

/**
 * Run a command for a browser.
 *
 * There is one implementation of every command: the handler the desktop
 * registered. This only decides whether a browser may call it, from the
 * classification in `src/shared/web-access.ts`.
 */
export async function invokeWebRemoteCommand(channel: string, args: unknown[]): Promise<unknown> {
  const access = webAccessFor(channel);
  if (access === 'desktop-only') {
    throw new GatewayError('desktop_only', 501, 'This only works in the desktop app.');
  }
  if (access !== 'allow') {
    throw new GatewayError('channel_not_allowed', 403, 'This is not available from a browser.');
  }
  assertArgumentsAllowed(channel, args);
  return callRegisteredHandler(channel, args);
}

/** Some commands are safe for most arguments and not for others. */
function assertArgumentsAllowed(channel: string, args: unknown[]): void {
  if (
    (channel === 'settings:get' && !canReadSetting(args[0]))
    || (channel === 'settings:set' && !canWriteSetting(args[0]))
  ) {
    throw new GatewayError('setting_not_allowed', 403, 'This setting is only available in the desktop app.');
  }

  // `agent:disable-sandbox` is denied because it drops the sandbox around an
  // agent with shell access on the host. Answering a sandbox prompt with
  // `disable` reaches the very same `disableSandboxForSession`, so allowing
  // this channel wholesale handed a remote caller the escalation the deny was
  // there to prevent. Approving a single blocked operation is still fine.
  if (channel === 'agent:resolve-sandbox' && args[2] === 'disable') {
    throw new GatewayError(
      'sandbox_disable_denied',
      403,
      'Disabling the sandbox is only possible on the desktop app.',
    );
  }
}
