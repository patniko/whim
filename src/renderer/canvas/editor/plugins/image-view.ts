import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import type { NodeView } from '@milkdown/kit/prose/view';

export type ImageSrcResolver = (src: string) => Promise<string | null>;

const ABSOLUTE_SRC = /^(https?:|data:|blob:|whim:)/i;

/**
 * Custom node view for markdown images. Absolute/data/blob URLs render directly;
 * workspace-relative paths (e.g. `attachments/foo.png`) are resolved through the
 * host storage bridge into object URLs so on-disk attachments display — the role
 * the previous editor's `storage.readFile` used to serve.
 */
export function createImageNodeView(resolve: ImageSrcResolver) {
  return (node: ProseNode): NodeView => {
    const dom = document.createElement('img');
    dom.className = 'milkdown-image';
    let objectUrl: string | null = null;
    let current = '';

    const apply = (n: ProseNode) => {
      const src = String(n.attrs.src ?? '');
      current = src;
      dom.alt = String(n.attrs.alt ?? '');
      if (n.attrs.title) dom.title = String(n.attrs.title);
      if (!src) return;
      if (ABSOLUTE_SRC.test(src)) {
        if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
        dom.src = src;
        return;
      }
      resolve(src)
        .then((url) => {
          if (!url) return;
          // The image may have changed or gone while its file was being read.
          if (current !== src) {
            if (url.startsWith('blob:')) URL.revokeObjectURL(url);
            return;
          }
          if (objectUrl) URL.revokeObjectURL(objectUrl);
          objectUrl = url.startsWith('blob:') ? url : null;
          dom.src = url;
        })
        .catch(() => { /* leave broken image */ });
    };

    apply(node);

    return {
      dom,
      update: (updated: ProseNode) => {
        if (updated.type.name !== node.type.name) return false;
        apply(updated);
        return true;
      },
      destroy: () => {
        current = '';
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      },
    };
  };
}
