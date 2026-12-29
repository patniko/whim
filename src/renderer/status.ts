import { icon } from './lib/icon';

/**
 * The one place whim tells the user what just happened. It sits outside the
 * views, so a message shows whichever of them is open.
 */

export interface StatusOptions {
  error?: boolean;
  /** Stay until replaced, because the message describes work still going on. */
  lasting?: boolean;
  actions?: Array<{ label: string; run: () => void }>;
}

export interface StatusLine {
  /** Returns how to take this message away again. It does nothing once another one is showing. */
  show(text: string, options?: StatusOptions): () => void;
  hide(): void;
}

const SHORT_MS = 3_500;
/** Long enough to read a problem, or to reach for a button. */
const LONG_MS = 10_000;

/** `host` must be a live region that is always in the page, so changes are announced. */
export function createStatusLine(host: HTMLElement): StatusLine {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const hide = (): void => {
    clearTimeout(timer);
    host.replaceChildren();
  };

  return {
    hide,
    show(text, { error = false, lasting = false, actions = [] } = {}) {
      hide();
      const message = document.createElement('div');
      message.className = error ? 'status-message error' : 'status-message';
      const label = document.createElement('span');
      label.textContent = text;
      message.append(label);

      const button = (content: string | SVGElement, run: () => void, className: string): void => {
        const element = document.createElement('button');
        element.type = 'button';
        element.className = className;
        element.append(content);
        element.addEventListener('click', () => { hide(); run(); });
        message.append(element);
      };
      for (const action of actions) button(action.label, action.run, 'status-action');
      if (error) {
        button(icon('x'), () => {}, 'status-dismiss');
        message.lastElementChild!.setAttribute('aria-label', 'Dismiss');
      }

      if (!lasting) {
        const wait = (): void => {
          clearTimeout(timer);
          timer = setTimeout(hide, error || actions.length > 0 ? LONG_MS : SHORT_MS);
        };
        // Don't take a message away while the user is reading or using it.
        for (const event of ['pointerenter', 'focusin']) message.addEventListener(event, () => clearTimeout(timer));
        for (const event of ['pointerleave', 'focusout']) message.addEventListener(event, wait);
        wait();
      }

      host.setAttribute('aria-live', error ? 'assertive' : 'polite');
      host.append(message);
      return () => { if (message.isConnected) hide(); };
    },
  };
}
