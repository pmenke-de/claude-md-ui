import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { ChangeMarks, MarkUnit, RemovedMarker } from '../../history/changeMarks.ts';

export const changeMarksKey = new PluginKey<DecorationSet>('changeMarks');

export function removedLabel(unit: MarkUnit, count: number): string {
  if (unit === 'row') return count === 1 ? '1 Zeile entfernt' : `${count} Zeilen entfernt`;
  if (unit === 'item') return count === 1 ? '1 Punkt entfernt' : `${count} Punkte entfernt`;
  return count === 1 ? '1 Block entfernt' : `${count} Blöcke entfernt`;
}

function removedWidget(marker: RemovedMarker): HTMLElement {
  const label = document.createElement('span');
  label.className = 'cm-removed-label';
  label.textContent = removedLabel(marker.unit, marker.blocks.length);
  let element: HTMLElement;
  if (marker.unit === 'row') {
    // A row between rows keeps the table structure valid; it has no height of its own.
    element = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = Math.max(1, marker.container?.firstChild?.childCount ?? 1);
    cell.append(label);
    element.append(cell);
  } else {
    element = document.createElement('div');
    element.append(label);
  }
  element.className = `cm-removed cm-removed-${marker.unit} cm-by-${marker.by}`;
  element.contentEditable = 'false';
  element.dataset.cmId = marker.id;
  return element;
}

/**
 * Decorations for "changes since last seen" (gutter bar + background on changed blocks,
 * rows and items, a stronger background on changed cells, a marker where units were
 * removed). Nothing is written into the document; the marks are computed outside and set
 * with `tr.setMeta(changeMarksKey, marks | null)`.
 */
export function createChangeMarksPlugin(): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key: changeMarksKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, value) {
        const meta = tr.getMeta(changeMarksKey) as ChangeMarks | null | undefined;
        if (meta === null) return DecorationSet.empty;
        if (meta) {
          const doc = tr.doc;
          const size = doc.content.size;
          const decorations: Decoration[] = [];
          // Tables with marked or removed rows get a gutter for the row bars and markers.
          const tables = new Set<number>();
          const noteTable = (pos: number) => {
            const $pos = doc.resolve(pos);
            if ($pos.depth > 0 && $pos.parent.type.name === 'table') tables.add($pos.before());
          };
          for (const block of meta.blocks) {
            if (block.end > size) continue;
            decorations.push(
              Decoration.node(block.pos, block.end, {
                class: `cm-mark cm-unit-${block.unit} cm-${block.kind} cm-by-${block.by}`,
                'data-cm-id': block.id,
              }),
            );
            if (block.unit !== 'row') continue;
            noteTable(block.pos);
            const row = doc.nodeAt(block.pos);
            if (!row || !block.cells || block.kind !== 'changed') continue;
            let cellPos = block.pos + 1;
            row.forEach((cell, _offset, index) => {
              if (block.cells!.includes(index)) decorations.push(Decoration.node(cellPos, cellPos + cell.nodeSize, { class: 'cm-cell-changed' }));
              cellPos += cell.nodeSize;
            });
          }
          for (const marker of meta.removed) {
            const pos = Math.min(marker.pos, size);
            if (marker.unit === 'row') noteTable(pos);
            decorations.push(
              Decoration.widget(pos, () => removedWidget(marker), {
                side: -1,
                key: `${marker.id}-${marker.by}-${marker.blocks.length}`,
                ignoreSelection: true,
                stopEvent: () => true,
              }),
            );
          }
          for (const pos of tables) {
            const table = doc.nodeAt(pos);
            if (table) decorations.push(Decoration.node(pos, pos + table.nodeSize, { class: 'cm-has-rows' }));
          }
          return DecorationSet.create(doc, decorations);
        }
        return value.map(tr.mapping, tr.doc);
      },
    },
    props: {
      decorations: (state) => changeMarksKey.getState(state),
    },
  });
}
