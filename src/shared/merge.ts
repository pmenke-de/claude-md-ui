import { diff3Merge } from 'node-diff3';
import { canonicalize } from './markdown.ts';

export interface MergeConflict {
  /** Lines of the common ancestor in the conflicting region. */
  base: string;
  ours: string;
  theirs: string;
}

export interface MergeResult {
  /** Canonical Markdown; on conflict both sides are kept, `theirs` after `ours`. */
  merged: string;
  conflicts: MergeConflict[];
}

function lines(md: string): string[] {
  const text = canonicalize(md);
  return text ? text.replace(/\n$/, '').split('\n') : [];
}

/**
 * Three-way merge of Markdown documents on their canonical form (line-based diff3).
 * `ours` is the browser state, `theirs` the external writer. Conflicts never produce
 * markers: both versions are kept, `theirs` after `ours`, joined so that the surrounding
 * structure stays intact (see {@link conflictSeparator}).
 */
export function mergeMarkdown(base: string, ours: string, theirs: string): MergeResult {
  const regions = diff3Merge(lines(ours), lines(base), lines(theirs), { excludeFalseConflicts: true });
  const out: string[] = [];
  const conflicts: MergeConflict[] = [];
  regions.forEach((region, index) => {
    if (region.ok) {
      out.push(...region.ok);
      return;
    }
    const { a, o, b } = region.conflict;
    const words = a.length === 1 && o.length === 1 && b.length === 1 ? mergeLineWords(o[0], a[0], b[0]) : null;
    if (words !== null) {
      out.push(words);
      return;
    }
    conflicts.push({ base: o.join('\n'), ours: a.join('\n'), theirs: b.join('\n') });
    out.push(...a);
    if (a.length > 0 && b.length > 0 && a[a.length - 1] !== '' && b[0] !== '') {
      const next = regions[index + 1];
      const after = next ? (next.ok ? next.ok[0] : (next.conflict.a[0] ?? next.conflict.b[0])) : undefined;
      const separator = conflictSeparator(out[out.length - a.length - 1], a[a.length - 1], b[0], after);
      if (separator !== null) out.push(separator);
    }
    out.push(...b);
  });
  return { merged: canonicalize(out.join('\n')), conflicts };
}

const QUOTE_PREFIX = /^(?:[ \t]*>)*/;
const TABLE_ROW = /^(?:[ \t]*>)*[ \t]*\|/;
const LIST_ITEM = /^(?:[ \t]*>)*[ \t]*(?:[-*+]|[0-9]{1,9}[.)])(?:[ \t]|$)/;

/**
 * Line to put between the two versions of a conflict (`last` line of ours, `first` line of
 * theirs; `before`/`after` are the merged lines around the conflict), or null for none:
 * adjacent table rows stay rows of the same table, list items keep the list's spacing
 * (tight: no blank line), other blocks are separated by a blank line that keeps the block
 * quote they are in.
 */
function conflictSeparator(before: string | undefined, last: string, first: string, after: string | undefined): string | null {
  if (TABLE_ROW.test(last) && TABLE_ROW.test(first)) return null;
  const quote = (QUOTE_PREFIX.exec(first)?.[0] ?? '').trim().replace(/[ \t]+/g, ' ');
  if (LIST_ITEM.test(first)) {
    const blank = (line: string | undefined) => line === undefined || line.replace(QUOTE_PREFIX, '').trim() === '';
    const tight = !blank(before) || !blank(after);
    if (tight) return null;
  }
  return quote;
}

/** Words, whitespace runs and single punctuation characters. */
function tokens(line: string): string[] {
  return line.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
}

/**
 * Word-level three-way merge of one line edited on both sides (typically one paragraph).
 * Returns null if the edits overlap. Lines that are not prose (blank, table rows, fences)
 * are not merged word by word.
 */
function mergeLineWords(base: string, ours: string, theirs: string): string | null {
  if (![base, ours, theirs].every((line) => line.trim() && !/^\s*(\||```)/.test(line))) return null;
  const regions = diff3Merge(tokens(ours), tokens(base), tokens(theirs), { excludeFalseConflicts: true });
  let merged = '';
  for (const region of regions) {
    if (!region.ok) return null;
    merged += region.ok.join('');
  }
  return merged;
}
