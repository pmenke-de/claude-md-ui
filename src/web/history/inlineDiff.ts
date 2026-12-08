import { diffArrays } from 'diff';

/** Edit operations on the new text, offsets in the new text. */
export type InlineOp = { type: 'insert'; at: number; text: string } | { type: 'mark'; from: number; to: number };

export interface InlineDiff {
  /** Operations to show old and new in one text: removed text inserted, added text marked. */
  merged: InlineOp[];
  /** Ranges of the old text that were removed. */
  removedRanges: [number, number][];
  /** Ranges of the new text that were added. */
  addedRanges: [number, number][];
  /** Share of changed characters, 0 (equal) … 1 (nothing in common). */
  ratio: number;
}

export function inlineDiff(oldText: string, newText: string): InlineDiff {
  const merged: InlineOp[] = [];
  const removedRanges: [number, number][] = [];
  const addedRanges: [number, number][] = [];
  let oldPos = 0;
  let newPos = 0;
  let changedChars = 0;
  for (const change of coalesce(tokenDiff(oldText, newText))) {
    const length = change.value.length;
    if (change.removed) {
      merged.push({ type: 'insert', at: newPos, text: change.value });
      removedRanges.push([oldPos, oldPos + length]);
      oldPos += length;
      if (change.value.trim()) changedChars += length;
    } else if (change.added) {
      merged.push({ type: 'mark', from: newPos, to: newPos + length });
      addedRanges.push([newPos, newPos + length]);
      newPos += length;
      if (change.value.trim()) changedChars += length;
    } else {
      oldPos += length;
      newPos += length;
    }
  }
  const total = oldText.length + newText.length;
  return { merged, removedRanges, addedRanges, ratio: total ? changedChars / total : 0 };
}

type Change = { value: string; added: boolean; removed: boolean };

/**
 * Atomic tokens: numbers with decimal/thousand separators, words and identifiers (letters,
 * digits, `_`, joined by `.` `-` `/` `'`), runs of white space, single other characters.
 */
const TOKEN = /\d+(?:[.,'’]\d+|[\u00a0\u202f]\d{3})*|[\p{L}\p{N}_]+(?:[.\-/'’][\p{L}\p{N}_]+)*|\s+|[^\s]/gu;

export function tokenize(text: string): string[] {
  return text.match(TOKEN) ?? [];
}

/** Diff at token granularity: a changed token is replaced as a whole, never character by character. */
export function tokenDiff(oldText: string, newText: string): Change[] {
  return diffArrays(tokenize(oldText), tokenize(newText)).map((part) => ({
    value: part.value.join(''),
    added: Boolean(part.added),
    removed: Boolean(part.removed),
  }));
}

/**
 * Joins changes separated only by a short non-space token (`a.b` → `c.d`, or a lone
 * punctuation mark), so a replaced phrase reads as one removal followed by one addition.
 */
export function coalesce(changes: Change[]): Change[] {
  const out: Change[] = [];
  let removed = '';
  let added = '';
  let open = false;
  const flush = () => {
    if (removed) out.push({ value: removed, added: false, removed: true });
    if (added) out.push({ value: added, added: true, removed: false });
    removed = '';
    added = '';
    open = false;
  };
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i];
    if (change.removed) {
      removed += change.value;
      open = true;
    } else if (change.added) {
      added += change.value;
      open = true;
    } else {
      const next = changes[i + 1];
      const glue = open && next && (next.added || next.removed) && change.value.length <= 3 && !/\s/.test(change.value);
      if (glue) {
        removed += change.value;
        added += change.value;
        continue;
      }
      flush();
      out.push(change);
    }
  }
  flush();
  return out;
}

// ---------------------------------------------------------------------------
// DOM application (read-only rendered blocks)
// ---------------------------------------------------------------------------

const BLOCK_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, td, th, pre, blockquote, figcaption';

interface Segment {
  node: Text;
  start: number;
  end: number;
}

export interface DomText {
  text: string;
  segments: Segment[];
}

/**
 * Plain text of rendered content with the text node behind every character. Text in a
 * different block than the previous text is separated by a newline that belongs to no node,
 * so words of neighbouring blocks never merge.
 */
export function domText(root: HTMLElement): DomText {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let text = '';
  const segments: Segment[] = [];
  let lastBlock: Element | null = null;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const value = node.data;
    if (!value) continue;
    const block = node.parentElement?.closest(BLOCK_SELECTOR) ?? null;
    if (segments.length && block !== lastBlock) text += '\n';
    lastBlock = block;
    segments.push({ node, start: text.length, end: text.length + value.length });
    text += value;
  }
  return { text, segments };
}

function makeSpan(doc: Document, className: string, text: string): HTMLElement {
  const span = doc.createElement(className === 'diff-del' ? 'del' : 'ins');
  span.className = className;
  span.textContent = text;
  return span;
}

/** Wraps `[from, to)` of the text in `<ins>`/`<del>` elements of the given class. */
function wrapRange(segments: Segment[], from: number, to: number, className: string) {
  for (let s = segments.length - 1; s >= 0; s--) {
    const segment = segments[s];
    const a = Math.max(from, segment.start);
    const b = Math.min(to, segment.end);
    if (a >= b) continue;
    const node = segment.node;
    const doc = node.ownerDocument;
    let middle = node;
    if (b - segment.start < node.data.length) middle.splitText(b - segment.start);
    if (a > segment.start) middle = middle.splitText(a - segment.start);
    const wrapper = doc.createElement(className === 'diff-del' ? 'del' : 'ins');
    wrapper.className = className;
    middle.replaceWith(wrapper);
    wrapper.append(middle);
  }
}

function insertAt(root: HTMLElement, segments: Segment[], at: number, text: string) {
  const doc = root.ownerDocument;
  const visible = text.replace(/\s*\n\s*/g, ' ');
  if (!visible.trim()) return;
  const span = makeSpan(doc, 'diff-del', visible);
  const before = segments.find((segment) => segment.start < at && at <= segment.end);
  if (before) {
    const local = at - before.start;
    if (local < before.node.data.length) before.node.splitText(local);
    before.node.after(span);
    return;
  }
  const next = segments.find((segment) => segment.start >= at);
  if (next) {
    const parent = next.node.parentElement;
    const wrapped = parent?.classList.contains('diff-ins') && parent.firstChild === next.node;
    (wrapped && parent ? parent : next.node).before(span);
  }
  else (root.querySelector(`${BLOCK_SELECTOR}:last-of-type`) ?? root).append(span);
}

/** Shows old and new in the rendered new block: removed words inserted as `<del>`, added ones as `<ins>`. */
export function applyMerged(root: HTMLElement, ops: InlineOp[]): void {
  const { segments } = domText(root);
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    if (op.type === 'mark') wrapRange(segments, op.from, op.to, 'diff-ins');
    else insertAt(root, segments, op.at, op.text);
  }
}

export function applyRanges(root: HTMLElement, ranges: [number, number][], className: 'diff-ins' | 'diff-del'): void {
  const { segments } = domText(root);
  for (let i = ranges.length - 1; i >= 0; i--) wrapRange(segments, ranges[i][0], ranges[i][1], className);
}
