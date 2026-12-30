import { useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import type { Rect } from './geometry';

const MARGIN = 8;
const Z_INDEX = 2147483000;

export type Placement = 'above' | 'below';
export type Align = 'center' | 'start';

export interface AnchoredOptions {
  placement: Placement;
  align: Align;
  gap?: number;
}

interface Size { width: number; height: number; }
interface Viewport { width: number; height: number; }

/**
 * Pure placement math: given the anchor rect, the floating element's measured
 * size, and the viewport, return a left/top that keeps the element fully on
 * screen — flipping to the opposite side when it won't fit and clamping to the
 * viewport with a margin on both axes.
 */
export function computeAnchoredPosition(
  anchor: Rect,
  size: Size,
  viewport: Viewport,
  opts: AnchoredOptions,
): { left: number; top: number } {
  const gap = opts.gap ?? 8;
  const { width, height } = size;
  const { width: vw, height: vh } = viewport;

  let left = opts.align === 'center' ? anchor.left + anchor.width / 2 - width / 2 : anchor.left;
  left = Math.max(MARGIN, Math.min(left, vw - width - MARGIN));

  let top: number;
  if (opts.placement === 'above') {
    top = anchor.top - gap - height;
    if (top < MARGIN) top = anchor.bottom + gap; // flip below
  } else {
    top = anchor.bottom + gap;
    if (top + height > vh - MARGIN) top = anchor.top - gap - height; // flip above
  }
  top = Math.max(MARGIN, Math.min(top, vh - height - MARGIN));

  return { left: Math.round(left), top: Math.round(top) };
}

/** Keep Tab inside a dialog that covers what is behind it. */
export function keepTabInside(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'Tab') return;
  const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input:not(:disabled), button:not(:disabled)'));
  const edge = event.shiftKey ? controls[0] : controls[controls.length - 1];
  if (document.activeElement !== edge) return;
  event.preventDefault();
  (event.shiftKey ? controls[controls.length - 1] : controls[0])?.focus();
}

/** What a floating element is attached to. */
export interface FloatingAnchor {
  /** Where it is now, in viewport coordinates, or null when it can't be told. */
  rect(): Rect | null;
  /** The area it scrolls in, and what is in there. */
  scroller?: HTMLElement | null;
  content?: HTMLElement;
}

const isInView = (rect: Rect, area: DOMRect) => rect.bottom > area.top && rect.top < area.bottom;

/**
 * Keep a floating element next to its anchor and fully on screen, while the page
 * scrolls and either of them changes size. `hideOutOfView` hides it when its
 * anchor scrolls away. Otherwise it stays at the edge, for one that holds text
 * the user is writing.
 */
export function useAnchoredPosition(anchor: FloatingAnchor, opts: AnchoredOptions & { hideOutOfView?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({
    position: 'fixed',
    left: 0,
    top: 0,
    zIndex: Z_INDEX,
    // Hidden until measured, so it never flashes at the wrong spot.
    visibility: 'hidden',
  });

  const place = () => {
    const el = ref.current;
    const rect = anchor.rect();
    if (!el || !rect) return;
    const { width, height } = el.getBoundingClientRect();
    const { left, top } = computeAnchoredPosition(
      rect, { width, height }, { width: window.innerWidth, height: window.innerHeight }, opts,
    );
    const hidden = opts.hideOutOfView && anchor.scroller && !isInView(rect, anchor.scroller.getBoundingClientRect());
    const visibility = hidden ? 'hidden' : 'visible';
    setStyle(previous => previous.left === left && previous.top === top && previous.visibility === visibility
      ? previous : { ...previous, left, top, visibility });
  };
  const placeRef = useRef(place);
  placeRef.current = place;

  // The anchor is a function of the document, so any render can have moved it.
  useLayoutEffect(place);

  const { content } = anchor;
  useLayoutEffect(() => {
    const update = () => placeRef.current();
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    if (ref.current) sizes?.observe(ref.current);
    if (content) sizes?.observe(content);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      sizes?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [content]);

  return { ref, style };
}
