// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CommentPopover } from './CommentUI';

afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('opens what an agent links to in its answer, and nothing by itself', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const onOpenLink = vi.fn();
  const nothing = () => {};
  act(() => root.render(
    <CommentPopover
      thread={{
        id: 't', quote: 'churn', anchor: {} as never, comments: [
          { body: '@analyst why?\nSoon please', updatedAt: '2026-01-01T00:00:00Z' },
          {
            body: '@analyst: [Churn drivers](whim://artifact/s1/r1) — **3** drivers\n\n[bad](javascript:alert(1)) ![chart](https://example.com/seen.png)',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
      }}
      anchor={{ rect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) } as never}
      autoFocus={false} draft="" onDraftChange={nothing} mentionCandidates={[]}
      onOpenLink={onOpenLink} onReply={nothing} onResolve={nothing} onDelete={nothing} onClose={nothing}
    />,
  ));
  const [mine, answer] = document.querySelectorAll('.md-comment-body');
  expect(mine.textContent).toBe('@analyst why?\nSoon please');
  expect(answer.textContent).toContain('Churn drivers — 3 drivers');
  expect(answer.querySelector('strong')?.textContent).toBe('3');

  const links = answer.querySelectorAll('a');
  expect([...links].map(link => link.textContent)).toEqual(['Churn drivers']);
  expect(answer.querySelector('img')).toBeNull();
  act(() => links[0].click());
  expect(onOpenLink).toHaveBeenCalledExactlyOnceWith('whim://artifact/s1/r1');
  act(() => root.unmount());
});
