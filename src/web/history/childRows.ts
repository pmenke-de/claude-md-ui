import type { Node as PmNode } from '@tiptap/pm/model';
import type { BlockRow } from './blockRows.ts';

/** What the children of a refinable container are called in the UI. */
export type ChildUnit = 'row' | 'item' | 'block';

export interface ChildAlignment {
  unit: ChildUnit;
  oldChildren: PmNode[];
  newChildren: PmNode[];
  rows: BlockRow[];
}

/** Above this many cells the child LCS is not computed; the container is marked as a whole. */
const MAX_LCS_CELLS = 4_000_000;

const LIST_TYPES = new Set(['bulletList', 'orderedList', 'taskList']);

export function isList(node: PmNode): boolean {
  return LIST_TYPES.has(node.type.name);
}

export function childrenOf(node: PmNode): PmNode[] {
  const children: PmNode[] = [];
  node.forEach((child) => children.push(child));
  return children;
}

function sameAttrs(a: PmNode, b: PmNode): boolean {
  const keys = new Set([...Object.keys(a.attrs), ...Object.keys(b.attrs)]);
  for (const key of keys) if (a.attrs[key] !== b.attrs[key]) return false;
  return true;
}

const firstChildText = (node: PmNode) => (node.firstChild?.textContent ?? '').trim();
export const blockText = (node: PmNode) => `${node.type.name}:${node.textContent.trim()}`;

/**
 * Child-wise comparison of two versions of a table (rows), list (items) or blockquote
 * (blocks), or null when the container has to be treated as one unit: other type or
 * attributes, a changed header row (also covers added/removed columns), or too large.
 */
export function alignChildren(oldNode: PmNode, newNode: PmNode): ChildAlignment | null {
  if (oldNode.type !== newNode.type || !sameAttrs(oldNode, newNode)) return null;
  const name = newNode.type.name;
  let unit: ChildUnit;
  let key: (node: PmNode) => string;
  if (name === 'table') {
    const oldHeader = oldNode.firstChild;
    const newHeader = newNode.firstChild;
    if (!oldHeader || !newHeader || !oldHeader.eq(newHeader)) return null;
    unit = 'row';
    key = firstChildText;
  } else if (isList(newNode)) {
    unit = 'item';
    key = firstChildText;
  } else if (name === 'blockquote') {
    unit = 'block';
    key = blockText;
  } else {
    return null;
  }
  const oldChildren = childrenOf(oldNode);
  const newChildren = childrenOf(newNode);
  const rows = alignNodes(oldChildren, newChildren, key);
  return rows ? { unit, oldChildren, newChildren, rows } : null;
}

/**
 * Aligns two child lists: an LCS over equal children, then within each gap unmatched
 * children are paired by `key` (first cell / first line, so an edited row stays "changed"),
 * the rest positionally. Children of different node types are never paired.
 */
export function alignNodes(oldNodes: readonly PmNode[], newNodes: readonly PmNode[], key: (node: PmNode) => string): BlockRow[] | null {
  const n = oldNodes.length;
  const m = newNodes.length;
  let prefix = 0;
  while (prefix < n && prefix < m && oldNodes[prefix].eq(newNodes[prefix])) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && oldNodes[n - 1 - suffix].eq(newNodes[m - 1 - suffix])) suffix++;
  const oldEnd = n - suffix;
  const newEnd = m - suffix;
  if ((oldEnd - prefix) * (newEnd - prefix) > MAX_LCS_CELLS) return null;

  const rows: BlockRow[] = [];
  for (let i = 0; i < prefix; i++) rows.push({ kind: 'same', oldIndex: i, newIndex: i });
  const exact = (node: PmNode) => JSON.stringify(node.toJSON());
  const oldKeys = oldNodes.slice(prefix, oldEnd).map(exact);
  const newKeys = newNodes.slice(prefix, newEnd).map(exact);
  let i = prefix;
  let j = prefix;
  for (const [a, b] of lcs(oldKeys, newKeys)) {
    pairGap(oldNodes, newNodes, i, prefix + a, j, prefix + b, key, rows);
    rows.push({ kind: 'same', oldIndex: prefix + a, newIndex: prefix + b });
    i = prefix + a + 1;
    j = prefix + b + 1;
  }
  pairGap(oldNodes, newNodes, i, oldEnd, j, newEnd, key, rows);
  for (let k = suffix; k > 0; k--) rows.push({ kind: 'same', oldIndex: n - k, newIndex: m - k });
  return rows;
}

function pairGap(
  oldNodes: readonly PmNode[],
  newNodes: readonly PmNode[],
  oldFrom: number,
  oldTo: number,
  newFrom: number,
  newTo: number,
  key: (node: PmNode) => string,
  rows: BlockRow[],
) {
  if (oldFrom === oldTo && newFrom === newTo) return;
  // Empty keys never pair: they carry no identity.
  const oldKeys = Array.from({ length: oldTo - oldFrom }, (_, k) => key(oldNodes[oldFrom + k]) || `\u0000o${k}`);
  const newKeys = Array.from({ length: newTo - newFrom }, (_, k) => key(newNodes[newFrom + k]) || `\u0000n${k}`);
  let i = oldFrom;
  let j = newFrom;
  for (const [a, b] of lcs(oldKeys, newKeys)) {
    pairPositionally(oldNodes, newNodes, i, oldFrom + a, j, newFrom + b, rows);
    pairPositionally(oldNodes, newNodes, oldFrom + a, oldFrom + a + 1, newFrom + b, newFrom + b + 1, rows);
    i = oldFrom + a + 1;
    j = newFrom + b + 1;
  }
  pairPositionally(oldNodes, newNodes, i, oldTo, j, newTo, rows);
}

/** Unpaired children further ahead than this are not searched for a partner. */
const PAIR_WINDOW = 20;

const wordCache = new WeakMap<PmNode, Set<string>>();

function words(node: PmNode): Set<string> {
  let set = wordCache.get(node);
  if (!set) {
    set = new Set(node.textBetween(0, node.content.size, ' ', ' ').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
    wordCache.set(node, set);
  }
  return set;
}

/**
 * Whether two children are versions of each other: rows share at least one cell, other
 * nodes are of the same type and share a good part of their words.
 */
function similar(a: PmNode, b: PmNode): boolean {
  if (a.type !== b.type) return false;
  if (a.type.name === 'tableRow' && a.childCount > 1) {
    for (let index = 0; index < Math.min(a.childCount, b.childCount); index++) if (a.child(index).eq(b.child(index))) return true;
    return false;
  }
  const wa = words(a);
  const wb = words(b);
  if (!wa.size && !wb.size) return a.sameMarkup(b) || a.content.size === 0 || b.content.size === 0;
  let common = 0;
  for (const word of wa) if (wb.has(word)) common++;
  return common / (wa.size + wb.size - common) >= 0.3;
}

/**
 * Pairs the rest of a gap in order: each old child with the next similar new child.
 * A single old and a single new child of the same type (not table rows, whose first cell
 * is their identity) are paired anyway: an in-place rewrite.
 */
function pairPositionally(oldNodes: readonly PmNode[], newNodes: readonly PmNode[], oldFrom: number, oldTo: number, newFrom: number, newTo: number, rows: BlockRow[]) {
  if (oldTo - oldFrom === 1 && newTo - newFrom === 1) {
    const a = oldNodes[oldFrom];
    const b = newNodes[newFrom];
    if (a.type === b.type && (a.type.name !== 'tableRow' || similar(a, b))) {
      rows.push({ kind: 'changed', oldIndex: oldFrom, newIndex: newFrom });
      return;
    }
  }
  let j = newFrom;
  for (let i = oldFrom; i < oldTo; i++) {
    let match = -1;
    for (let k = j; k < Math.min(newTo, j + PAIR_WINDOW); k++) {
      if (similar(oldNodes[i], newNodes[k])) {
        match = k;
        break;
      }
    }
    if (match === -1) {
      rows.push({ kind: 'removed', oldIndex: i, before: j });
      continue;
    }
    for (; j < match; j++) rows.push({ kind: 'added', newIndex: j });
    rows.push({ kind: 'changed', oldIndex: i, newIndex: match });
    j = match + 1;
  }
  for (; j < newTo; j++) rows.push({ kind: 'added', newIndex: j });
}

/** Index pairs of a longest common subsequence of two key lists, in order. */
function lcs(a: readonly string[], b: readonly string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return [];
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  }
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) i++;
    else j++;
  }
  return pairs;
}
