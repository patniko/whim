import { BrowserWindow } from 'electron';
import { showNotification, type NotificationButton } from '../notifications';
import { mirrorRendererEvent } from '../web/event-hub';
import { getMainWindow, showMainWindow } from '../window-manager';
import { assertWorkspaceContext, workspaceCallback } from '../workspace-context';
import type { ChatEvent } from '../../shared/chat-types';
import type { IpcEventArgs, IpcEventChannel } from '../../shared/ipc-contract';

interface Prompt {
  agentId: string;
  requestId: string;
}

export interface ApprovalNotificationOptions extends Prompt {
  permissionKind: string;
  intention?: string;
  path?: string;
  /** Exactly what would happen, such as the full command. */
  detail?: string;
  onApprove?: () => void;
  onDeny?: () => void;
}

export interface SandboxBlockNotificationOptions extends Prompt {
  kind: string;
  target: string;
  intention?: string;
  onAllowOnce?: () => void;
}

export interface UserInputNotificationOptions extends Prompt {
  question?: string;
}

export interface ElicitationNotificationOptions extends Prompt {
  message?: string;
}

/**
 * Whether a notification shows all of this text. A long one is cut off, and
 * then nobody could tell what they would be agreeing to.
 */
function fitsNotification(text: string): boolean {
  return text.length <= 120 && !/\p{C}/u.test(text);
}

export class AgentNotifier {
  /** Takes down the notification of a prompt, by request id. */
  private prompts = new Map<string, () => void>();

  /** Send an event to every window and browser. What happens in a chat goes by the name of its agent. */
  notifyRenderer<C extends IpcEventChannel>(channel: C, ...args: IpcEventArgs<C>): void;
  notifyRenderer(channel: `chat:event:${string}`, event: ChatEvent): void;
  notifyRenderer(channel: `subagent:changed:${string}`): void;
  notifyRenderer(channel: string, payload?: unknown): void {
    assertWorkspaceContext();
    const args = payload === undefined ? [] : [payload];
    mirrorRendererEvent(channel, ...args);
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(channel, ...args);
    }
    // Answered, wherever that happened, so there is nothing left to ask.
    if (channel.endsWith('-resolved')) this.takeDown((payload as Prompt).requestId);
  }

  showApprovalNotification(options: ApprovalNotificationOptions): void {
    const { intention, path, detail, onApprove, onDeny } = options;
    this.notifyPrompt(options, {
      title: 'A worker needs your permission',
      lines: [intention, detail ?? path],
      buttons: open => [
        detail && fitsNotification(detail)
          ? { text: 'Approve', press: () => onApprove?.() }
          : { text: 'Open', press: open },
        { text: 'Deny', press: () => onDeny?.() },
      ],
    });
  }

  showSandboxBlockNotification(options: SandboxBlockNotificationOptions): void {
    const { target, intention, onAllowOnce } = options;
    this.notifyPrompt(options, {
      title: 'The sandbox stopped a worker',
      lines: [intention, target],
      buttons: open => [
        ...(fitsNotification(target) ? [{ text: 'Allow once', press: () => onAllowOnce?.() }] : []),
        { text: 'Open', press: open },
      ],
    });
  }

  showUserInputNotification(options: UserInputNotificationOptions): void {
    this.notifyPrompt(options, {
      title: 'A worker has a question', lines: [options.question], buttons: open => [{ text: 'Answer', press: open }],
    });
  }

  showElicitationNotification(options: ElicitationNotificationOptions): void {
    this.notifyPrompt(options, {
      title: 'A worker needs more information', lines: [options.message], buttons: open => [{ text: 'Answer', press: open }],
    });
  }

  /** Tell the user about a prompt they can't see. Clicking it opens the worker that asked. */
  private notifyPrompt(
    { agentId, requestId }: Prompt,
    { title, lines, buttons }: {
      title: string;
      lines: Array<string | undefined>;
      buttons: (open: () => void) => NotificationButton[];
    },
  ): void {
    assertWorkspaceContext();
    if (getMainWindow()?.isVisible() && BrowserWindow.getAllWindows().some(win => win.isFocused())) return;
    const open = () => showMainWindow({ agentId });
    const takeDown = showNotification(
      { title, body: lines.filter(Boolean).join('\n') || 'Open whim to answer.' },
      workspaceCallback(open),
      buttons(open).map(({ text, press }) => ({ text, press: workspaceCallback(press) })),
    );
    this.takeDown(requestId);
    this.prompts.set(requestId, takeDown);
  }

  private takeDown(requestId: string): void {
    this.prompts.get(requestId)?.();
    this.prompts.delete(requestId);
  }
}
