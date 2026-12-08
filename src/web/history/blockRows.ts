import { diffBlocks } from '../../shared/blockdiff.ts';
import type { JSONContent } from '../../shared/markdown.ts';

/** One row of a block-wise comparison, in the order of the new document. */
export type BlockRow =
  | { kind: 'same'; oldIndex: number; newIndex: number }
  | { kind: 'changed'; oldIndex: number; newIndex: number }
  | { kind: 'added'; newIndex: number }
  /** `before`: index in the new document before which the removed block stood. */
  | { kind: 'removed'; oldIndex: number; before: number };

export interface BlockLike {
  toJSON(): JSONContent;
}

/**
 * Block-wise comparison of two block lists. Equal leading and trailing blocks are matched
 * directly (cheap with ProseMirror's `eq`), only the differing middle goes through the
 * LCS of {@link diffBlocks}; that keeps a small change in a long document fast.
 */
export function blockRows<T extends BlockLike>(
  oldBlocks: readonly T[],
  newBlocks: readonly T[],
  equal: (a: T, b: T) => boolean,
  sameKind: (a: T, b: T) => boolean = (a, b) => a.toJSON().type === b.toJSON().type,
): BlockRow[] {
  const n = oldBlocks.length;
  const m = newBlocks.length;
  let prefix = 0;
  while (prefix < n && prefix < m && equal(oldBlocks[prefix], newBlocks[prefix])) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && equal(oldBlocks[n - 1 - suffix], newBlocks[m - 1 - suffix])) suffix++;

  const rows: BlockRow[] = [];
  for (let i = 0; i < prefix; i++) rows.push({ kind: 'same', oldIndex: i, newIndex: i });

  const oldMid = oldBlocks.slice(prefix, n - suffix);
  const newMid = newBlocks.slice(prefix, m - suffix);
  if (oldMid.length || newMid.length) {
    const diff = diffBlocks({ type: 'doc', content: oldMid.map((block) => block.toJSON()) }, { type: 'doc', content: newMid.map((block) => block.toJSON()) });
    rows.push(...splitUnlike(alignRows(diff, newMid.length).map((row) => offsetRow(row, prefix)), (row) => sameKind(oldBlocks[row.oldIndex], newBlocks[row.newIndex])));
  }

  for (let k = suffix; k > 0; k--) rows.push({ kind: 'same', oldIndex: n - k, newIndex: m - k });
  return rows;
}

/**
 * A paragraph that became a heading is not "the same block, edited": such pairs are shown as
 * removed + added. Within a gap, removals come before the additions of that gap.
 */
function splitUnlike(rows: BlockRow[], alike: (row: Extract<BlockRow, { kind: 'changed' }>) => boolean): BlockRow[] {
  const out: BlockRow[] = [];
  let pendingAdded: BlockRow[] = [];
  const flush = () => {
    out.push(...pendingAdded);
    pendingAdded = [];
  };
  for (const row of rows) {
    if (row.kind === 'changed' && !alike(row)) {
      out.push({ kind: 'removed', oldIndex: row.oldIndex, before: row.newIndex });
      pendingAdded.push({ kind: 'added', newIndex: row.newIndex });
      continue;
    }
    if (row.kind === 'removed') {
      out.push(row);
      continue;
    }
    if (row.kind === 'added') {
      pendingAdded.push(row);
      continue;
    }
    flush();
    out.push(row);
  }
  flush();
  return out;
}

function offsetRow(row: BlockRow, offset: number): BlockRow {
  switch (row.kind) {
    case 'same':
    case 'changed':
      return { ...row, oldIndex: row.oldIndex + offset, newIndex: row.newIndex + offset };
    case 'added':
      return { ...row, newIndex: row.newIndex + offset };
    case 'removed':
      return { ...row, oldIndex: row.oldIndex + offset, before: row.before + offset };
  }
}

/**
 * Rebuilds the full alignment from a {@link diffBlocks} result. Within each gap between
 * matched blocks, diffBlocks pairs the first changed new block with the first old block of
 * the gap, and reports surplus old blocks as removed at the index of the next match.
 */
export function alignRows(diff: { changed: number[]; added: number[]; removed: { index: number }[] }, newLength: number): BlockRow[] {
  const changed = new Set(diff.changed);
  const added = new Set(diff.added);
  const removedAt = new Map<number, number>();
  for (const item of diff.removed) removedAt.set(item.index, (removedAt.get(item.index) ?? 0) + 1);
  const rows: BlockRow[] = [];
  let oldPtr = 0;
  let gap: number[] = [];
  for (let j = 0; j <= newLength; j++) {
    if (j < newLength && (changed.has(j) || added.has(j))) {
      gap.push(j);
      continue;
    }
    for (const index of gap) {
      if (changed.has(index)) rows.push({ kind: 'changed', oldIndex: oldPtr++, newIndex: index });
      else rows.push({ kind: 'added', newIndex: index });
    }
    gap = [];
    const removed = removedAt.get(j) ?? 0;
    for (let r = 0; r < removed; r++) rows.push({ kind: 'removed', oldIndex: oldPtr++, before: j });
    if (j < newLength) rows.push({ kind: 'same', oldIndex: oldPtr++, newIndex: j });
  }
  return rows;
}

/** A display item: a row, or a run of unchanged rows folded away. */
export type DisplayItem = { type: 'row'; row: BlockRow } | { type: 'fold'; rows: BlockRow[] };

/** Folds runs of unchanged rows, keeping `context` rows next to every change. */
export function foldRows(rows: readonly BlockRow[], context = 1): DisplayItem[] {
  const items: DisplayItem[] = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].kind !== 'same') {
      items.push({ type: 'row', row: rows[i++] });
      continue;
    }
    let end = i;
    while (end < rows.length && rows[end].kind === 'same') end++;
    const keepBefore = i === 0 ? 0 : context;
    const keepAfter = end === rows.length ? 0 : context;
    if (end - i > keepBefore + keepAfter + 1) {
      for (let k = i; k < i + keepBefore; k++) items.push({ type: 'row', row: rows[k] });
      items.push({ type: 'fold', rows: rows.slice(i + keepBefore, end - keepAfter) });
      for (let k = end - keepAfter; k < end; k++) items.push({ type: 'row', row: rows[k] });
    } else {
      for (let k = i; k < end; k++) items.push({ type: 'row', row: rows[k] });
    }
    i = end;
  }
  return items;
}

/** Indices (into `rows`) of the first row of each run of consecutive non-`same` rows. */
export function hunkStarts(rows: readonly BlockRow[]): number[] {
  const starts: number[] = [];
  rows.forEach((row, index) => {
    if (row.kind !== 'same' && (index === 0 || rows[index - 1].kind === 'same')) starts.push(index);
  });
  return starts;
}
