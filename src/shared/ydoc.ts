import { Node as PmNode } from '@tiptap/pm/model';
import { prosemirrorToYXmlFragment, updateYFragment, yXmlFragmentToProseMirrorRootNode } from 'y-prosemirror';
import * as Y from 'yjs';
import { getEditorSchema, Y_FRAGMENT_NAME } from './extensions.ts';
import { type JSONContent, parseMarkdown, serializeMarkdown } from './markdown.ts';

/** The Y.XmlFragment the editor binds to (Tiptap Collaboration `field`). */
export function getDocumentFragment(ydoc: Y.Doc): Y.XmlFragment {
  return ydoc.getXmlFragment(Y_FRAGMENT_NAME);
}

/** ProseMirror document for Markdown, validated against the shared schema. */
export function markdownToPmNode(md: string): PmNode {
  return PmNode.fromJSON(getEditorSchema(), parseMarkdown(md));
}

/** ProseMirror document held by a Y.Doc. */
export function yDocToPmNode(ydoc: Y.Doc): PmNode {
  return yXmlFragmentToProseMirrorRootNode(getDocumentFragment(ydoc), getEditorSchema());
}

export function yDocToJSON(ydoc: Y.Doc): JSONContent {
  return yDocToPmNode(ydoc).toJSON() as JSONContent;
}

/** Canonical Markdown of a Y.Doc. */
export function yDocToMarkdown(ydoc: Y.Doc): string {
  return serializeMarkdown(yDocToJSON(ydoc));
}

/** New Y.Doc (or the given empty one) filled with the document for `md`. */
export function markdownToYDoc(md: string, ydoc: Y.Doc = new Y.Doc()): Y.Doc {
  applyMarkdownToYDoc(ydoc, md);
  return ydoc;
}

/** Structural key of a top-level Y element; equal keys mean equal content. */
function elementKey(element: Y.XmlElement | Y.XmlText): string {
  return element.toString();
}

/** Index pairs of the longest common subsequence of two key lists. */
function lcsPairs(a: string[], b: string[]): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

/** Words of a block's structural key (tags removed), for pairing changed blocks. */
function keyWords(key: string): Set<string> {
  return new Set(key.replace(/<[^>]*>/g, ' ').match(/[\p{L}\p{N}_]+/gu) ?? []);
}

/** Above this many candidate pairs a gap is paired by position. */
const ALIGN_LIMIT = 40_000;

/**
 * Pairs changed blocks between two LCS matches (old index, new index; increasing): only blocks
 * of the same type, chosen to maximise the shared words, so a block that moved within the gap
 * is patched in place instead of being replaced (edits made concurrently inside it survive).
 */
function alignGap(oldKeys: string[], oldNames: string[], newKeys: string[], newNames: string[]): Array<[number, number]> {
  const n = oldKeys.length;
  const m = newKeys.length;
  if (!n || !m) return [];
  if (n * m > ALIGN_LIMIT) {
    const pairs: Array<[number, number]> = [];
    for (let k = 0; k < Math.min(n, m); k++) if (oldNames[k] === newNames[k]) pairs.push([k, k]);
    return pairs;
  }
  const oldWords = oldKeys.map(keyWords);
  const newWords = newKeys.map(keyWords);
  const score = (i: number, j: number): number => {
    if (oldNames[i] !== newNames[j]) return 0;
    let shared = 0;
    for (const word of newWords[j]) if (oldWords[i].has(word)) shared++;
    // Any pair of the same type beats none; similarity decides between candidates.
    return 1 + shared / Math.max(1, oldWords[i].size, newWords[j].size);
  };
  const table = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const here = score(i, j);
      table[i][j] = Math.max(table[i + 1][j], table[i][j + 1], here > 0 ? here + table[i + 1][j + 1] : 0);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const here = score(i, j);
    if (here > 0 && table[i][j] === here + table[i + 1][j + 1]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) i++;
    else j++;
  }
  return pairs;
}

/**
 * Updates `ydoc` to the document for `md` with a minimal change: top-level blocks are
 * aligned by content (LCS), unchanged blocks are left alone, changed blocks are paired with
 * the most similar block of the same type and patched in place (character-level), the rest
 * is inserted or deleted. Relative
 * positions inside untouched blocks stay valid. Returns whether anything changed.
 */
export function applyMarkdownToYDoc(ydoc: Y.Doc, md: string, origin?: unknown): boolean {
  return applyPmNodeToYDoc(ydoc, markdownToPmNode(md), origin);
}

/** Same as {@link applyMarkdownToYDoc} for a ProseMirror document. */
export function applyPmNodeToYDoc(ydoc: Y.Doc, doc: PmNode, origin?: unknown): boolean {
  const fragment = getDocumentFragment(ydoc);
  const target = new Y.Doc();
  const targetFragment = prosemirrorToYXmlFragment(doc, target.getXmlFragment('target'));
  const oldKeys = fragment.toArray().map((child) => elementKey(child as Y.XmlElement));
  const newKeys = targetFragment.toArray().map((child) => elementKey(child as Y.XmlElement));
  target.destroy();
  if (oldKeys.length === newKeys.length && oldKeys.every((key, index) => key === newKeys[index])) return false;

  const newChildren: PmNode[] = [];
  doc.forEach((child) => newChildren.push(child));
  const oldNames = fragment.toArray().map((child) => (child instanceof Y.XmlElement ? child.nodeName : ''));
  const pairs = lcsPairs(oldKeys, newKeys);
  pairs.push([oldKeys.length, newKeys.length]);

  ydoc.transact(() => {
    const meta = { mapping: new Map(), isOMark: new Map() };
    const fill = (element: Y.XmlElement, node: PmNode) => updateYFragment(ydoc, element as unknown as Y.XmlFragment, node, meta);
    // Walk gaps from the end so indices before the current gap stay valid.
    for (let p = pairs.length - 1; p >= 0; p--) {
      const [oldEnd, newEnd] = pairs[p];
      const [oldStart, newStart] = p > 0 ? [pairs[p - 1][0] + 1, pairs[p - 1][1] + 1] : [0, 0];
      const matched = alignGap(
        oldKeys.slice(oldStart, oldEnd),
        oldNames.slice(oldStart, oldEnd),
        newKeys.slice(newStart, newEnd),
        newChildren.slice(newStart, newEnd).map((node) => node.type.name),
      );
      matched.push([oldEnd - oldStart, newEnd - newStart]);
      let cursor = oldStart;
      let nextOld = 0;
      let nextNew = 0;
      for (const [o, n] of matched) {
        if (o > nextOld) fragment.delete(cursor, o - nextOld);
        for (let k = nextNew; k < n; k++) {
          const node = newChildren[newStart + k];
          const element = new Y.XmlElement(node.type.name);
          fragment.insert(cursor++, [element]);
          fill(element, node);
        }
        if (o < oldEnd - oldStart) fill(fragment.get(cursor++) as Y.XmlElement, newChildren[newStart + n]);
        nextOld = o + 1;
        nextNew = n + 1;
      }
    }
  }, origin);
  return true;
}
