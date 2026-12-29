import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view';
import type { CanvasPresence } from '../../types';
import { resolveCaretAnchor } from '../anchor';
import { safePluginApply } from './plugin-utils';

/** An agent working in the document, with the name to show for it. */
export interface NamedPresence extends CanvasPresence {
  name: string;
}

interface PresenceState {
  presence: readonly NamedPresence[];
  positions: ReadonlyMap<string, number>;
  set: DecorationSet;
}

export const presencePluginKey = new PluginKey<PresenceState>('whim-presence');

function colorFor(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  return `hsl(${Math.abs(hash) % 360}, 70%, 55%)`;
}

function presenceCaret({ userId, name, color, status }: NamedPresence): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = 'whim-presence';
  wrap.style.setProperty('--presence-color', color ?? colorFor(userId));
  const bar = document.createElement('span');
  bar.className = 'whim-presence-bar';
  const label = document.createElement('span');
  label.className = 'whim-presence-label';
  label.textContent = status ? `${name} · ${status}` : name;
  wrap.append(bar, label);
  return wrap;
}

/** Shows where in the text agents are working. */
export const presencePlugin = new Plugin<PresenceState>({
  key: presencePluginKey,
  state: {
    init: () => ({ presence: [], positions: new Map(), set: DecorationSet.empty }),
    apply(tr, value, _oldState, { doc }): PresenceState {
      return safePluginApply('presence', value, () => {
        const presence = (tr.getMeta(presencePluginKey) as readonly NamedPresence[] | undefined) ?? value.presence;
        if (presence === value.presence && !tr.docChanged) return value;
        const positions = new Map<string, number>();
        const carets = presence.flatMap(person => {
          const before = value.presence.find(({ userId }) => userId === person.userId);
          const known = before?.cursor === person.cursor ? value.positions.get(person.userId) : undefined;
          const pos = known === undefined ? resolveCaretAnchor(doc, person.cursor) : tr.mapping.map(known, -1);
          if (pos === null) return [];
          positions.set(person.userId, pos);
          return Decoration.widget(pos, () => presenceCaret(person), {
            side: 1,
            key: `presence-${person.userId}-${person.name}-${person.status ?? ''}`,
          });
        });
        return { presence, positions, set: DecorationSet.create(doc, carets) };
      });
    },
  },
  props: {
    decorations: state => presencePluginKey.getState(state)?.set,
  },
});
