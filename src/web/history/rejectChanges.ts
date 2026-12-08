import { Fragment, type Node as PmNode } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { ChangeMarks, MarkedBlock, RemovedMarker } from './changeMarks.ts';

/**
 * One way of undoing a mark: back to the seen version, drop an added unit, re-insert removed
 * ones. Each carries what it expects to find (`node`, or the siblings around an insertion),
 * so it can be checked against the live document right before it is applied.
 */
export type Rejection =
  | { kind: 'restore'; pos: number; node: PmNode; block: PmNode }
  | { kind: 'remove'; pos: number; node: PmNode }
  | { kind: 'insert'; pos: number; blocks: PmNode[]; before: PmNode | null; after: PmNode | null };

export function rejectionFor(mark: MarkedBlock | RemovedMarker): Rejection {
  if ('blocks' in mark) return { kind: 'insert', pos: mark.pos, blocks: mark.blocks, before: mark.before, after: mark.after };
  if (mark.kind === 'changed' && mark.oldBlock) return { kind: 'restore', pos: mark.pos, node: mark.node, block: mark.oldBlock };
  return { kind: 'remove', pos: mark.pos, node: mark.node };
}

/** Button text for a mark's popover. */
export function rejectionLabel(mark: MarkedBlock | RemovedMarker): string {
  if ('blocks' in mark) return 'Wieder einfügen';
  if (mark.kind === 'added') return mark.unit === 'row' ? 'Zeile entfernen' : mark.unit === 'item' ? 'Punkt entfernen' : 'Block entfernen';
  // The unit also differs from Claude's version: resetting drops the user's own edits too.
  return mark.by === 'user' ? 'Auf gesehenen Stand zurücksetzen' : 'Änderung zurücknehmen';
}

const same = (a: PmNode | null, b: PmNode | null) => (a === null || b === null ? a === b : a.eq(b));

/** True when the rejection's target is still where and what it was when the marks were computed. */
export function isCurrent(doc: PmNode, rejection: Rejection): boolean {
  const { pos } = rejection;
  if (pos < 0 || pos > doc.content.size) return false;
  if (rejection.kind === 'insert') {
    const $pos = doc.resolve(pos);
    if (!same($pos.nodeBefore, rejection.before) || !same($pos.nodeAfter, rejection.after)) return false;
    const index = $pos.index();
    return $pos.parent.canReplace(index, index, Fragment.fromArray(rejection.blocks));
  }
  const node = doc.nodeAt(pos);
  return !!node && node.eq(rejection.node);
}

function sameTarget(a: Rejection, b: Rejection): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'insert' && b.kind === 'insert') return a.blocks.length === b.blocks.length && a.blocks.every((block, index) => block.eq(b.blocks[index]));
  if (a.kind === 'restore' && b.kind === 'restore') return a.node.eq(b.node) && a.block.eq(b.block);
  return a.kind === 'remove' && b.kind === 'remove' && a.node.eq(b.node);
}

/**
 * Makes rejections safe to apply to `doc`: when one no longer matches (marks are recomputed
 * with a delay, a remote edit may have moved things), the marks are recomputed now and the
 * target is looked up again by content. Null when a target cannot be found unambiguously.
 */
export function resolveRejections(doc: PmNode, rejections: Rejection[], recompute: () => ChangeMarks): Rejection[] | null {
  if (rejections.every((rejection) => isCurrent(doc, rejection))) return rejections;
  const fresh = recompute();
  const candidates = [...fresh.blocks, ...fresh.removed].map(rejectionFor);
  const resolved: Rejection[] = [];
  for (const rejection of rejections) {
    if (isCurrent(doc, rejection)) {
      resolved.push(rejection);
      continue;
    }
    const matches = candidates.filter((candidate) => sameTarget(candidate, rejection));
    if (matches.length !== 1 || !isCurrent(doc, matches[0])) return null;
    resolved.push(matches[0]);
  }
  return resolved;
}

/**
 * Applies rejections to `tr` (positions refer to `state.doc`), from the end of the document
 * backwards so earlier positions stay valid; at equal positions a unit is replaced before
 * removed units are re-inserted in front of it. Each is verified first (see
 * {@link isCurrent}); stale ones are skipped. Returns the number applied.
 */
export function applyRejections(state: EditorState, tr: Transaction, rejections: Rejection[]): number {
  const doc = state.doc;
  const order = [...rejections].sort((a, b) => b.pos - a.pos || (a.kind === 'insert' ? 1 : 0) - (b.kind === 'insert' ? 1 : 0));
  let applied = 0;
  for (const rejection of order) {
    if (!isCurrent(doc, rejection)) continue;
    if (rejection.kind === 'insert') {
      tr.insert(rejection.pos, Fragment.fromArray(rejection.blocks));
    } else {
      const end = rejection.pos + rejection.node.nodeSize;
      if (rejection.kind === 'restore') {
        tr.replaceWith(rejection.pos, end, rejection.block);
      } else {
        const parent = doc.resolve(rejection.pos).parent;
        if (parent.childCount > 1) tr.delete(rejection.pos, end);
        else if (parent === doc) tr.replaceWith(rejection.pos, end, state.schema.nodes.paragraph.create());
        else continue;
      }
    }
    applied++;
  }
  return applied;
}

/** Rejections for every mark attributed to Claude; marks with the user's own edits are left alone. */
export function claudeRejections(marks: ChangeMarks): { rejections: Rejection[]; skipped: number } {
  const rejections: Rejection[] = [];
  let skipped = 0;
  for (const mark of [...marks.blocks, ...marks.removed]) {
    if (mark.by === 'claude') rejections.push(rejectionFor(mark));
    else skipped++;
  }
  return { rejections, skipped };
}
