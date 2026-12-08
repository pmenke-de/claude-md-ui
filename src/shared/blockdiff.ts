import { createTwoFilesPatch, diffLines, diffWordsWithSpace, structuredPatch } from 'diff';
import type { JSONContent } from './markdown.ts';

export interface RemovedBlock {
  /** Index in the new document before which the block stood (equal to length: at the end). */
  index: number;
  block: JSONContent;
}

export interface BlockDiff {
  /** Indices of top-level blocks in the new document that replace an old block. */
  changed: number[];
  /** Indices of top-level blocks in the new document without an old counterpart. */
  added: number[];
  removed: RemovedBlock[];
}

/** Compares two documents at top-level-block granularity (LCS over block equality). */
export function diffBlocks(oldDoc: JSONContent, newDoc: JSONContent): BlockDiff {
  const oldBlocks = oldDoc.content ?? [];
  const newBlocks = newDoc.content ?? [];
  const oldKeys = oldBlocks.map((block) => JSON.stringify(block));
  const newKeys = newBlocks.map((block) => JSON.stringify(block));
  const n = oldKeys.length;
  const m = newKeys.length;
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i][j] =
        oldKeys[i] === newKeys[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const result: BlockDiff = { changed: [], added: [], removed: [] };
  let i = 0;
  let j = 0;
  const flush = (oldFrom: number, oldTo: number, newFrom: number, newTo: number) => {
    const common = Math.min(oldTo - oldFrom, newTo - newFrom);
    for (let k = 0; k < newTo - newFrom; k++) (k < common ? result.changed : result.added).push(newFrom + k);
    for (let k = oldFrom + common; k < oldTo; k++) result.removed.push({ index: newTo, block: oldBlocks[k] });
  };
  let oldGap = 0;
  let newGap = 0;
  while (i < n || j < m) {
    if (i < n && j < m && oldKeys[i] === newKeys[j]) {
      flush(oldGap, i, newGap, j);
      i++;
      j++;
      oldGap = i;
      newGap = j;
    } else if (j >= m || (i < n && table[i + 1][j] >= table[i][j + 1])) {
      i++;
    } else {
      j++;
    }
  }
  flush(oldGap, n, newGap, m);
  return result;
}

export interface UnifiedDiffOptions {
  oldName?: string;
  newName?: string;
  /** Context lines around changes (default 3). */
  context?: number;
}

/** Unified diff of two texts (canonical Markdown), without the `===` header line. */
export function unifiedDiff(oldText: string, newText: string, options: UnifiedDiffOptions = {}): string {
  const patch = createTwoFilesPatch(
    options.oldName ?? 'a',
    options.newName ?? 'b',
    oldText,
    newText,
    undefined,
    undefined,
    { context: options.context ?? 3 },
  );
  return patch.replace(/^=+\n/, '');
}

export interface WordChange {
  value: string;
  added: boolean;
  removed: boolean;
}

/** Word-level diff (whitespace kept) for highlighting changes inside a line or block. */
export function wordDiff(oldText: string, newText: string): WordChange[] {
  return diffWordsWithSpace(oldText, newText).map((change) => ({
    value: change.value,
    added: Boolean(change.added),
    removed: Boolean(change.removed),
  }));
}

/** Number of added and removed lines between two texts. */
export function lineStats(oldText: string, newText: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const change of diffLines(oldText, newText)) {
    if (change.added) added += change.count ?? 0;
    if (change.removed) removed += change.count ?? 0;
  }
  return { added, removed };
}

export interface CompactDiffOptions extends UnifiedDiffOptions {
  /** Changed lines longer than this are shown word by word (default 200). */
  longLine?: number;
  /** Characters of unchanged text around each word-level change (default 40). */
  wordContext?: number;
}

/**
 * Unified diff for reading as plain text (Claude): like {@link unifiedDiff}, but a long line
 * replaced by another line is not printed twice. Instead one `~ ` line per changed region
 * shows the change with some context: `~ …the port is [-520-]{+521+} per manual…`.
 */
export function compactDiff(oldText: string, newText: string, options: CompactDiffOptions = {}): string {
  const longLine = options.longLine ?? 200;
  const context = options.wordContext ?? 40;
  const patch = structuredPatch(options.oldName ?? 'a', options.newName ?? 'b', oldText, newText, undefined, undefined, {
    context: options.context ?? 3,
  });
  if (!patch.hunks.length) return '';
  const out = [`--- ${patch.oldFileName}`, `+++ ${patch.newFileName}`];
  for (const hunk of patch.hunks) {
    out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    const lines = hunk.lines.filter((line) => !line.startsWith('\\'));
    for (let i = 0; i < lines.length; ) {
      if (lines[i][0] !== '-' && lines[i][0] !== '+') {
        out.push(lines[i++]);
        continue;
      }
      const removed: string[] = [];
      const added: string[] = [];
      while (i < lines.length && lines[i][0] === '-') removed.push(lines[i++].slice(1));
      while (i < lines.length && lines[i][0] === '+') added.push(lines[i++].slice(1));
      const pairs = Math.min(removed.length, added.length);
      const plainRemoved: string[] = [];
      const plainAdded: string[] = [];
      const compact: string[] = [];
      for (let k = 0; k < Math.max(removed.length, added.length); k++) {
        const before = removed[k];
        const after = added[k];
        if (k < pairs && Math.max(before.length, after.length) > longLine) {
          compact.push(...wordChangeLines(before, after, context));
        } else {
          if (before !== undefined) plainRemoved.push(`-${before}`);
          if (after !== undefined) plainAdded.push(`+${after}`);
        }
      }
      out.push(...plainRemoved, ...plainAdded, ...compact);
    }
  }
  return `${out.join('\n')}\n`;
}

/** One `~ ` line per changed region of a word diff between two versions of a line. */
function wordChangeLines(before: string, after: string, context: number): string[] {
  const parts = wordDiff(before, after);
  const lines: string[] = [];
  let index = 0;
  while (index < parts.length) {
    if (!parts[index].added && !parts[index].removed) {
      index++;
      continue;
    }
    // A region runs until an unchanged stretch long enough to separate two contexts.
    let end = index;
    let last = index;
    while (end < parts.length) {
      const part = parts[end];
      if (part.added || part.removed) last = end;
      else if (part.value.length > 2 * context) break;
      end++;
    }
    const lead = index > 0 ? parts[index - 1].value : '';
    const tail = last + 1 < parts.length ? parts[last + 1].value : '';
    const isFirstPart = index <= 1;
    const isLastPart = last + 2 >= parts.length;
    let line = '~ ';
    line += lead.length > context || !isFirstPart ? `…${clipStart(lead, context)}` : lead;
    for (let k = index; k <= last; k++) {
      const part = parts[k];
      line += part.removed ? `[-${part.value}-]` : part.added ? `{+${part.value}+}` : part.value;
    }
    line += tail.length > context || !isLastPart ? `${clipEnd(tail, context)}…` : tail;
    lines.push(line);
    index = last + 1;
  }
  return lines;
}

/** The last `n` characters of `text`, starting at a word boundary when one is near. */
function clipStart(text: string, n: number): string {
  const cut = text.slice(-n);
  const space = cut.indexOf(' ');
  return space > 0 && space < n / 2 ? cut.slice(space + 1) : cut;
}

/** The first `n` characters of `text`, ending at a word boundary when one is near. */
function clipEnd(text: string, n: number): string {
  const cut = text.slice(0, n);
  const space = cut.lastIndexOf(' ');
  return space > n / 2 ? cut.slice(0, space) : cut;
}
