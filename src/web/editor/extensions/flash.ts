import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

export const flashKey = new PluginKey<DecorationSet>('flash');

/**
 * Briefly highlights a block (`is-flashing` node decoration). A decoration instead of a DOM
 * class, so it survives re-renders by the collaboration binding.
 */
export function createFlashPlugin(): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key: flashKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, value) {
        const meta = tr.getMeta(flashKey) as { pos: number } | { clear: true } | undefined;
        if (meta && 'clear' in meta) return DecorationSet.empty;
        if (meta) {
          const node = tr.doc.nodeAt(meta.pos);
          if (!node) return value;
          return DecorationSet.create(tr.doc, [Decoration.node(meta.pos, meta.pos + node.nodeSize, { class: 'is-flashing' })]);
        }
        return value.map(tr.mapping, tr.doc);
      },
    },
    props: {
      decorations: (state) => flashKey.getState(state),
    },
  });
}
