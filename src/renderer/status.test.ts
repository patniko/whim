// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStatusLine, type StatusLine } from './status';

let host: HTMLElement;
let status: StatusLine;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement('div');
  document.body.replaceChildren(host);
  status = createStatusLine(host);
});
afterEach(() => vi.useRealTimers());

const buttons = () => [...host.querySelectorAll('button')];

describe('status line', () => {
  it('clears a message after a moment, without an older timer cutting a newer one short', () => {
    status.show('Saved.');
    vi.advanceTimersByTime(3_000);
    status.show('Restored.');
    vi.advanceTimersByTime(3_000);
    expect(host.textContent).toBe('Restored.');
    vi.advanceTimersByTime(1_000);
    expect(host.textContent).toBe('');
  });

  it('keeps a message about ongoing work until that work ends or something newer is said', () => {
    const done = status.show('Transcribing…', { lasting: true });
    vi.advanceTimersByTime(600_000);
    expect(host.textContent).toBe('Transcribing…');
    status.show('Saved.');
    done();
    expect(host.textContent).toBe('Saved.');

    const again = status.show('Transcribing…', { lasting: true });
    again();
    expect(host.textContent).toBe('');
  });

  it('shows text as text and lets a problem be dismissed', () => {
    status.show('<img src=x onerror=alert(1)>', { error: true });
    expect(host.querySelector('img')).toBeNull();
    expect(host.getAttribute('aria-live')).toBe('assertive');
    host.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click();
    expect(host.textContent).toBe('');
  });

  it('runs an action once and clears the message it belonged to', () => {
    const retry = vi.fn();
    status.show('That failed.', { actions: [{ label: 'Retry', run: retry }] });
    const [button] = buttons();
    button.click();
    expect(retry).toHaveBeenCalledOnce();
    expect(buttons()).toHaveLength(0);
  });

  it('lets an action show the next message', () => {
    status.show('That failed.', { actions: [{ label: 'Retry', run: () => status.show('Trying again…', { lasting: true }) }] });
    buttons()[0].click();
    expect(host.textContent).toBe('Trying again…');
  });

  it('waits while the user is on the message', () => {
    status.show('Launched.', { actions: [{ label: 'Open', run: () => {} }] });
    const message = host.firstElementChild!;
    message.dispatchEvent(new Event('pointerenter'));
    vi.advanceTimersByTime(60_000);
    expect(host.textContent).toContain('Launched.');
    message.dispatchEvent(new Event('pointerleave'));
    vi.advanceTimersByTime(11_000);
    expect(host.textContent).toBe('');
  });
});
