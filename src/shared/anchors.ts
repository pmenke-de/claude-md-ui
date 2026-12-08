import type { Node as PmNode } from '@tiptap/pm/model';
import GithubSlugger, { slug } from 'github-slugger';

/**
 * Whitespace-normalised plain text of a document with a ProseMirror position per character.
 * Block boundaries and hard breaks become a single space; raw inline nodes contribute their
 * source text.
 */
export interface TextIndex {
  text: string;
  /** Document position where character `i` starts. */
  starts: number[];
  /** Document position where character `i` ends. */
  ends: number[];
  /** Index in `text` where each textblock starts, ascending. */
  blockStarts: number[];
}

const isWhitespace = (char: string) => /\s/.test(char);

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function buildTextIndex(doc: PmNode): TextIndex {
  let text = '';
  const starts: number[] = [];
  const ends: number[] = [];
  const blockStarts: number[] = [];
  const push = (char: string, start: number, end: number) => {
    if (isWhitespace(char)) {
      if (!text || text.endsWith(' ')) return;
      char = ' ';
    }
    text += char;
    starts.push(start);
    ends.push(end);
  };
  let lastBlockEnd = 0;
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      if (text) push(' ', lastBlockEnd, pos);
      blockStarts.push(text.length);
      lastBlockEnd = pos + node.nodeSize;
      return true;
    }
    if (node.isText) {
      const value = node.text ?? '';
      for (let i = 0; i < value.length; i++) push(value[i], pos + i, pos + i + 1);
      return false;
    }
    if (node.isInline) {
      const leaf = node.type.name === 'rawInline' ? String(node.attrs.source ?? '') : node.type.name === 'hardBreak' ? ' ' : '';
      for (const char of leaf) push(char, pos, pos + node.nodeSize);
      return false;
    }
    return true;
  });
  if (text.endsWith(' ')) {
    text = text.slice(0, -1);
    starts.pop();
    ends.pop();
  }
  return { text, starts, ends, blockStarts };
}

export interface QuoteSelector {
  quote: string;
  prefix?: string;
  suffix?: string;
}

export interface QuoteMatch {
  from: number;
  to: number;
  /** Number of prefix/suffix characters that agree with the document around the match. */
  score: number;
}

function commonSuffixLength(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

function commonPrefixLength(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

/** All exact (whitespace-normalised) occurrences of the quote, best context match first. */
export function findQuoteCandidates(doc: PmNode, selector: QuoteSelector, index = buildTextIndex(doc)): QuoteMatch[] {
  const quote = normalizeWhitespace(selector.quote);
  if (!quote) return [];
  const prefix = selector.prefix ? selector.prefix.replace(/\s+/g, ' ') : '';
  const suffix = selector.suffix ? selector.suffix.replace(/\s+/g, ' ') : '';
  const matches: QuoteMatch[] = [];
  for (let at = index.text.indexOf(quote); at !== -1; at = index.text.indexOf(quote, at + 1)) {
    const before = index.text.slice(Math.max(0, at - prefix.length - 1), at);
    const after = index.text.slice(at + quote.length, at + quote.length + suffix.length + 1);
    const score =
      commonSuffixLength(before.trimEnd(), prefix.trimEnd()) + commonPrefixLength(after.trimStart(), suffix.trimStart());
    matches.push({ from: index.starts[at], to: index.ends[at + quote.length - 1], score });
  }
  return matches.sort((a, b) => b.score - a.score || a.from - b.from);
}

/**
 * Locates a text-quote anchor. Returns the best match, or null if the quote does not occur.
 * `ambiguous` is set when another occurrence matches the context equally well.
 */
export function findQuote(doc: PmNode, selector: QuoteSelector): (QuoteMatch & { ambiguous: boolean }) | null {
  const [best, second] = findQuoteCandidates(doc, selector);
  if (!best) return null;
  return { ...best, ambiguous: second !== undefined && second.score === best.score };
}

export interface QuoteContext {
  quote: string;
  prefix: string;
  suffix: string;
}

export interface QuoteSpan extends QuoteContext {
  /** The prefix / suffix was cut short (more text of the block precedes / follows it). */
  cutBefore: boolean;
  cutAfter: boolean;
}

/**
 * Quote with surrounding context for the range `from`–`to`, for creating an anchor. The
 * context stays within the textblock(s) the quote lies in.
 */
export function quoteAt(doc: PmNode, from: number, to: number, context = 40, maxQuote = 500): QuoteContext {
  const { quote, prefix, suffix } = quoteSpan(doc, from, to, context, maxQuote);
  return { quote, prefix, suffix };
}

/** {@link quoteAt} plus whether the context was cut short. */
export function quoteSpan(doc: PmNode, from: number, to: number, context = 40, maxQuote = 500): QuoteSpan {
  const index = buildTextIndex(doc);
  let start = index.starts.findIndex((pos, i) => pos >= from || index.ends[i] > from);
  if (start === -1) start = index.text.length;
  let end = start;
  while (end < index.text.length && index.starts[end] < to) end++;
  let quote = index.text.slice(start, end).trim();
  if (quote.length > maxQuote) quote = quote.slice(0, maxQuote);
  const quoteStart = index.text.indexOf(quote, start);
  const quoteEnd = quoteStart + quote.length;
  let blockFrom = 0;
  let blockTo = index.text.length;
  for (const blockStart of index.blockStarts) {
    if (blockStart <= quoteStart) blockFrom = blockStart;
    else if (blockStart >= quoteEnd) {
      blockTo = blockStart;
      break;
    }
  }
  const prefixFrom = Math.max(blockFrom, quoteStart - context);
  const blockEnd = index.text.slice(0, blockTo).trimEnd().length;
  const suffixTo = Math.min(blockEnd, quoteEnd + context);
  return {
    quote,
    prefix: index.text.slice(prefixFrom, quoteStart),
    suffix: index.text.slice(quoteEnd, suffixTo),
    cutBefore: prefixFrom > blockFrom,
    cutAfter: suffixTo < blockEnd,
  };
}

export interface HeadingInfo {
  level: number;
  text: string;
  /** GitHub-compatible slug, unique within the document. */
  slug: string;
  /** Position of the heading node. */
  pos: number;
}

function headingText(node: PmNode): string {
  let text = '';
  node.descendants((child) => {
    if (child.isText) text += child.text;
    else if (child.type.name === 'rawInline') text += String(child.attrs.source ?? '');
    else if (child.type.name === 'hardBreak') text += ' ';
    return true;
  });
  return normalizeWhitespace(text);
}

/** All headings in document order with GitHub-compatible slugs (`-1`, `-2` for duplicates). */
export function headings(doc: PmNode): HeadingInfo[] {
  const slugger = new GithubSlugger();
  const out: HeadingInfo[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return true;
    const text = headingText(node);
    out.push({ level: Number(node.attrs.level), text, slug: slugger.slug(text), pos });
    return false;
  });
  return out;
}

/** Slug GitHub generates for a heading text (without duplicate suffix). */
export function headingSlug(text: string): string {
  return slug(text);
}

/** Texts of the headings that enclose `pos`, outermost first. */
export function headingPath(doc: PmNode, pos: number): string[] {
  const path: HeadingInfo[] = [];
  for (const heading of headings(doc)) {
    if (heading.pos > pos) break;
    while (path.length && path[path.length - 1].level >= heading.level) path.pop();
    path.push(heading);
  }
  return path.map((heading) => heading.text);
}
