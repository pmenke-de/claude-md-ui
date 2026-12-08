import type { Node as PmNode } from '@tiptap/pm/model';
import type { Author } from '../../shared/api.ts';
import { type BlockRow, blockRows } from './blockRows.ts';
import { alignChildren, alignNodes, blockText, childrenOf, isList } from './childRows.ts';

/**
 * What a mark covers: a block (top level or inside a blockquote), a table row or a list item.
 * Changed tables, lists and blockquotes are compared child by child, so a changed word in
 * one cell marks that row, not the whole table.
 */
export type MarkUnit = 'block' | 'row' | 'item';

/** A unit of the current document that differs from the seen state. */
export interface MarkedBlock {
  id: string;
  kind: 'changed' | 'added';
  unit: MarkUnit;
  /** Who changed it last: 'user' when it also differs from Claude's latest revision. */
  by: Author;
  pos: number;
  end: number;
  /** The node at `pos` when the marks were computed. */
  node: PmNode;
  /** The node it replaced (kind 'changed'). */
  oldBlock: PmNode | null;
  /** The table or list around a row or item (as in the current document). */
  container: PmNode | null;
  /** Changed row: indices of the cells that differ. */
  cells?: number[];
  /** Task item whose checkbox changed. */
  task?: 'checked' | 'unchecked';
}

/** Units of the seen state that no longer exist, shown as a marker before `pos`. */
export interface RemovedMarker {
  id: string;
  unit: MarkUnit;
  by: Author;
  pos: number;
  blocks: PmNode[];
  container: PmNode | null;
  /** Siblings around `pos` when the marks were computed (null: start/end of the parent). */
  before: PmNode | null;
  after: PmNode | null;
}

/** Consecutive marks, the unit of next/previous navigation. */
export interface ChangeHunk {
  by: Author;
  pos: number;
  ids: string[];
}

export interface ChangeMarks {
  blocks: MarkedBlock[];
  removed: RemovedMarker[];
  hunks: ChangeHunk[];
}

export const NO_MARKS: ChangeMarks = { blocks: [], removed: [], hunks: [] };

const equal = (a: PmNode, b: PmNode) => a.eq(b);
const sameKind = (a: PmNode, b: PmNode) => a.type === b.type;

function isEmptyParagraph(node: PmNode | undefined): boolean {
  return !!node && node.type.name === 'paragraph' && node.content.size === 0;
}

type Mark = Omit<MarkedBlock, 'id' | 'by'>;
type Removed = { unit: MarkUnit; pos: number; block: PmNode; container: PmNode | null };
type Event = { type: 'same' } | { type: 'mark'; mark: Mark } | { type: 'removed'; removed: Removed };

interface Level {
  oldChildren: PmNode[];
  newChildren: PmNode[];
  /** Absolute positions of `newChildren`. */
  positions: number[];
  /** Position after the last child. */
  end: number;
  unit: MarkUnit;
  container: PmNode | null;
}

function emitRows(level: Level, rows: readonly BlockRow[], out: Event[]) {
  const posOf = (index: number) => (index < level.positions.length ? level.positions[index] : level.end);
  for (const row of rows) {
    if (row.kind === 'same') {
      out.push({ type: 'same' });
    } else if (row.kind === 'removed') {
      out.push({ type: 'removed', removed: { unit: level.unit, pos: posOf(row.before), block: level.oldChildren[row.oldIndex], container: level.container } });
    } else {
      const node = level.newChildren[row.newIndex];
      const pos = level.positions[row.newIndex];
      const oldNode = row.kind === 'changed' ? level.oldChildren[row.oldIndex] : null;
      if (oldNode && refine(oldNode, node, pos, out)) continue;
      const mark: Mark = { kind: row.kind, unit: level.unit, pos, end: pos + node.nodeSize, node, oldBlock: oldNode, container: level.container };
      if (oldNode && level.unit === 'row') mark.cells = changedCells(oldNode, node);
      if (oldNode && node.type.name === 'taskItem' && oldNode.type === node.type && oldNode.attrs.checked !== node.attrs.checked) {
        mark.task = node.attrs.checked ? 'checked' : 'unchecked';
      }
      out.push({ type: 'mark', mark });
    }
  }
}

function changedCells(oldRow: PmNode, newRow: PmNode): number[] {
  const cells: number[] = [];
  newRow.forEach((cell, _offset, index) => {
    const old = index < oldRow.childCount ? oldRow.child(index) : null;
    if (!old || !old.eq(cell)) cells.push(index);
  });
  return cells;
}

function childPositions(node: PmNode, pos: number): number[] {
  const positions: number[] = [];
  node.forEach((_child, offset) => positions.push(pos + 1 + offset));
  return positions;
}

/**
 * Emits finer events for a changed container (table rows, list items, blockquote children)
 * or a list item whose only change is in its nested list. False: mark `newNode` as a whole.
 */
function refine(oldNode: PmNode, newNode: PmNode, pos: number, out: Event[]): boolean {
  const name = newNode.type.name;
  if ((name === 'listItem' || name === 'taskItem') && oldNode.type === newNode.type) return refineItem(oldNode, newNode, pos, out);
  if (name !== 'table' && name !== 'blockquote' && !isList(newNode)) return false;
  const alignment = alignChildren(oldNode, newNode);
  if (!alignment) return false;
  const level: Level = {
    oldChildren: alignment.oldChildren,
    newChildren: alignment.newChildren,
    positions: childPositions(newNode, pos),
    end: pos + newNode.nodeSize - 1,
    unit: alignment.unit,
    container: alignment.unit === 'block' ? null : newNode,
  };
  emitRows(level, alignment.rows, out);
  return true;
}

/** An item whose own text is unchanged but whose nested list (or other container) changed: recurse one level. */
function refineItem(oldItem: PmNode, newItem: PmNode, pos: number, out: Event[]): boolean {
  if (oldItem.childCount !== newItem.childCount || oldItem.attrs.checked !== newItem.attrs.checked) return false;
  let differing = -1;
  for (let index = 0; index < newItem.childCount; index++) {
    if (oldItem.child(index).eq(newItem.child(index))) continue;
    if (differing !== -1) return false;
    differing = index;
  }
  if (differing <= 0) return false;
  const before = out.length;
  if (refine(oldItem.child(differing), newItem.child(differing), childPositions(newItem, pos)[differing], out)) return true;
  out.length = before;
  return false;
}

/** Top-level alignment: like the containers' (similar blocks pair across inserted ones), whole blocks when too large. */
export function topLevelRows(oldChildren: PmNode[], newChildren: PmNode[]): BlockRow[] {
  return alignNodes(oldChildren, newChildren, blockText) ?? blockRows(oldChildren, newChildren, equal, sameKind);
}

/** Events for the whole document, in document order. */
function documentEvents(base: PmNode, current: PmNode): Event[] {
  const oldChildren = childrenOf(base);
  const newChildren = childrenOf(current);
  // The editor may append an empty paragraph after a final list/table; it is not content.
  while (newChildren.length && isEmptyParagraph(newChildren[newChildren.length - 1]) && !isEmptyParagraph(oldChildren[oldChildren.length - 1])) newChildren.pop();
  const positions = childPositions(current, -1).slice(0, newChildren.length);
  const last = newChildren.length - 1;
  const level: Level = { oldChildren, newChildren, positions, end: last >= 0 ? positions[last] + newChildren[last].nodeSize : 0, unit: 'block', container: null };
  const out: Event[] = [];
  emitRows(level, topLevelRows(oldChildren, newChildren), out);
  return out;
}

/**
 * Marks for "changes since the user last looked": `base` is the seen state, `current` the
 * live document. `claudeHead` (Claude's latest revision) separates the user's own later
 * edits from Claude's changes: a unit that overlaps a difference between Claude's revision
 * and the current document is the user's.
 */
export function computeChangeMarks(base: PmNode, claudeHead: PmNode | null, current: PmNode): ChangeMarks {
  const events = documentEvents(base, current);

  const userRanges: [number, number][] = [];
  const userRemoved: PmNode[] = [];
  if (claudeHead) {
    for (const event of documentEvents(claudeHead, current)) {
      if (event.type === 'mark') userRanges.push([event.mark.pos, event.mark.end]);
      else if (event.type === 'removed') userRemoved.push(event.removed.block);
    }
  }
  const markBy = (pos: number, end: number): Author => (userRanges.some(([from, to]) => from < end && pos < to) ? 'user' : 'claude');
  const removedBy = (removed: Removed): Author => {
    const index = userRemoved.findIndex((candidate) => candidate.eq(removed.block));
    if (index !== -1) {
      userRemoved.splice(index, 1);
      return 'user';
    }
    return userRanges.some(([from, to]) => from < removed.pos && removed.pos < to) ? 'user' : 'claude';
  };

  const marks: ChangeMarks = { blocks: [], removed: [], hunks: [] };
  let hunk: ChangeHunk | null = null;
  let lastRemoved: RemovedMarker | null = null;
  const addToHunk = (id: string, by: Author, pos: number) => {
    if (!hunk) {
      hunk = { by, pos, ids: [] };
      marks.hunks.push(hunk);
    }
    if (by === 'claude') hunk.by = 'claude';
    hunk.ids.push(id);
  };
  for (const event of events) {
    if (event.type === 'same') {
      hunk = null;
      lastRemoved = null;
      continue;
    }
    if (event.type === 'removed') {
      const { removed } = event;
      const by = removedBy(removed);
      if (lastRemoved && lastRemoved.pos === removed.pos && lastRemoved.by === by && lastRemoved.unit === removed.unit) {
        lastRemoved.blocks.push(removed.block);
        continue;
      }
      const $pos = current.resolve(removed.pos);
      lastRemoved = {
        id: `r${removed.pos}${by === 'user' ? 'u' : ''}`,
        unit: removed.unit,
        by,
        pos: removed.pos,
        blocks: [removed.block],
        container: removed.container,
        before: $pos.nodeBefore,
        after: $pos.nodeAfter,
      };
      marks.removed.push(lastRemoved);
      addToHunk(lastRemoved.id, by, lastRemoved.pos);
      continue;
    }
    lastRemoved = null;
    const { mark } = event;
    const by = markBy(mark.pos, mark.end);
    const id = `m${mark.pos}`;
    marks.blocks.push({ ...mark, id, by });
    addToHunk(id, by, mark.pos);
  }
  return marks;
}

/** Hunks that contain a change by Claude (the ones counted and navigated). */
export function claudeHunks(marks: ChangeMarks): ChangeHunk[] {
  return marks.hunks.filter((hunk) => hunk.by === 'claude');
}
