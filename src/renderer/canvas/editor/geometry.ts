/** Viewport-space rectangle (subset of DOMRect) used to position floating UI. */
export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

/** Inline formatting marks supported by the editor controls. */
export type FormatMark = 'strong' | 'emphasis' | 'inlineCode' | 'strikethrough';
