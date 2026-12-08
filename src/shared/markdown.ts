import type { JSONContent } from '@tiptap/core';
import type {
  Blockquote,
  Code,
  Delete,
  Emphasis,
  Heading,
  Html,
  Image,
  InlineCode,
  Link,
  List,
  ListItem,
  Nodes,
  Paragraph,
  Parents,
  PhrasingContent,
  Root,
  RootContent,
  Strong,
  Table,
  TableCell,
  TableRow,
  Text,
} from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { frontmatterFromMarkdown } from 'mdast-util-frontmatter';
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm';
import { gfmTableToMarkdown } from 'mdast-util-gfm-table';
import {
  defaultHandlers,
  type Handle,
  type Info,
  type Options as ToMarkdownOptions,
  type State,
  toMarkdown,
} from 'mdast-util-to-markdown';
import { frontmatter } from 'micromark-extension-frontmatter';
import { gfm } from 'micromark-extension-gfm';
import { ATOM_FORMATTING, type RawBlockKind, type RawInlineKind } from './extensions.ts';

export type { JSONContent };

type MarkJSON = { type: string; attrs?: Record<string, unknown> };

// ---------------------------------------------------------------------------
// Markdown → ProseMirror JSON
// ---------------------------------------------------------------------------

const micromarkExtensions = [gfm(), frontmatter(['yaml', 'toml'])];
const mdastExtensions = [gfmFromMarkdown(), frontmatterFromMarkdown(['yaml', 'toml'])];

/** Inline constructs kept as raw inline nodes when found in plain text. */
const WIKI_LINK = /!?\[\[[^[\]\n]+?\]\]/g;
const CALLOUT_MARKER = /^\[![A-Za-z0-9_-]+\][+-]?/;

function normalizeNewlines(md: string): string {
  return md.replace(/\r\n?/g, '\n');
}

/**
 * Obsidian lets `[[target|alias]]` contain an unescaped pipe inside table rows; GFM would
 * split the cell there. The pipe is swapped for a same-length placeholder before parsing
 * (so source offsets stay valid) and restored in the resulting tree.
 */
const PIPE_PLACEHOLDER = '\uE000';

function protectWikiPipes(md: string): string {
  if (md.includes(PIPE_PLACEHOLDER)) return md;
  return md.replace(WIKI_LINK, (link) => link.replace(/(?<!\\)\|/g, PIPE_PLACEHOLDER));
}

function restoreWikiPipes(node: Nodes): void {
  const record = node as unknown as Record<string, unknown>;
  for (const key of ['value', 'url', 'alt', 'title', 'lang', 'meta']) {
    const value = record[key];
    if (typeof value === 'string' && value.includes(PIPE_PLACEHOLDER)) {
      record[key] = value.replaceAll(PIPE_PLACEHOLDER, '|');
    }
  }
  if ('children' in node) for (const child of node.children) restoreWikiPipes(child);
}

function parseMdast(md: string): Root {
  const protectedMd = protectWikiPipes(md);
  const tree = fromMarkdown(protectedMd, { extensions: micromarkExtensions, mdastExtensions });
  if (protectedMd !== md) restoreWikiPipes(tree);
  return tree;
}

export interface ParsedMarkdown {
  doc: JSONContent;
  /** 1-based source line of every top-level block of `doc`. */
  blockLines: number[];
}

class MdastToPm {
  private readonly source: string;

  constructor(source: string) {
    this.source = source;
  }

  root(root: Root): ParsedMarkdown {
    const content: JSONContent[] = [];
    const blockLines: number[] = [];
    for (const child of root.children) {
      const converted = this.block(child, false);
      for (const block of converted) {
        content.push(block);
        blockLines.push(child.position?.start.line ?? 1);
      }
    }
    return { doc: { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] }, blockLines };
  }

  private slice(node: Nodes): string {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return '';
    return this.source.slice(start, end);
  }

  /** Source of a block node with the container prefixes of continuation lines removed. */
  private sliceBlock(node: Nodes): string {
    const raw = this.slice(node);
    const width = (node.position?.start.column ?? 1) - 1;
    if (width === 0) return raw;
    return raw
      .split('\n')
      .map((line, index) => {
        if (index === 0) return line;
        let cut = 0;
        while (cut < width && cut < line.length && /[ \t>]/.test(line[cut])) cut++;
        return line.slice(cut);
      })
      .join('\n');
  }

  private rawBlock(kind: RawBlockKind, text: string): JSONContent {
    return { type: 'rawBlock', attrs: { kind }, content: text ? [{ type: 'text', text }] : undefined };
  }

  private blocks(nodes: RootContent[], inQuote: boolean): JSONContent[] {
    return nodes.flatMap((node) => this.block(node, inQuote));
  }

  private block(node: RootContent, inQuote: boolean): JSONContent[] {
    switch (node.type) {
      case 'paragraph':
        return [{ type: 'paragraph', content: joinSoftBreaks(this.inlines(node.children, [], inQuote)) }];
      case 'heading':
        return [{ type: 'heading', attrs: { level: node.depth }, content: joinSoftBreaks(this.inlines(node.children, [], false)) }];
      case 'thematicBreak':
        return [{ type: 'horizontalRule' }];
      case 'blockquote': {
        const content = node.children.map((child, index) => this.block(child, index === 0)).flat();
        return [{ type: 'blockquote', content: content.length ? content : [{ type: 'paragraph' }] }];
      }
      case 'code':
        return [
          {
            type: 'codeBlock',
            attrs: { language: node.lang ?? null, meta: node.meta ?? null },
            content: node.value ? [{ type: 'text', text: node.value }] : undefined,
          },
        ];
      case 'list':
        return this.list(node);
      case 'table':
        return [this.table(node)];
      case 'html':
        return node.value ? [this.rawBlock('html', node.value)] : [];
      case 'yaml':
        return [this.rawBlock('frontmatter', this.slice(node))];
      case 'footnoteDefinition':
        return [this.rawBlock('footnote', this.sliceBlock(node))];
      case 'definition':
        return [this.rawBlock('definition', this.sliceBlock(node))];
      default: {
        if ((node.type as string) === 'toml') return [this.rawBlock('frontmatter', this.slice(node))];
        const text = this.sliceBlock(node);
        return text ? [this.rawBlock('other', text)] : [];
      }
    }
  }

  private list(node: List): JSONContent[] {
    const spread = Boolean(node.spread) || node.children.some((item) => item.spread);
    const items = node.children.map((item) => this.listItem(item));
    const allTasks = items.every((item) => item.type === 'taskItem');
    const type = node.ordered ? 'orderedList' : allTasks ? 'taskList' : 'bulletList';
    const attrs = node.ordered ? { start: node.start ?? 1, spread } : { spread };
    return [{ type, attrs, content: items }];
  }

  private listItem(item: ListItem): JSONContent {
    const content = this.blocks(item.children, false);
    if (content[0]?.type !== 'paragraph') content.unshift({ type: 'paragraph' });
    return typeof item.checked === 'boolean'
      ? { type: 'taskItem', attrs: { checked: item.checked }, content }
      : { type: 'listItem', content };
  }

  private table(node: Table): JSONContent {
    const columns = Math.max(...node.children.map((row) => row.children.length));
    const align = node.align ?? [];
    const rows = node.children.map((row, rowIndex) => {
      const cells: JSONContent[] = [];
      for (let column = 0; column < columns; column++) {
        const cell = row.children[column];
        const inline = cell ? this.inlines(cell.children, [], false) : [];
        cells.push({
          type: rowIndex === 0 ? 'tableHeader' : 'tableCell',
          attrs: { align: align[column] ?? null },
          content: [{ type: 'paragraph', content: inline.length ? inline : undefined }],
        });
      }
      return { type: 'tableRow', content: cells };
    });
    return { type: 'table', content: rows };
  }

  private inlines(nodes: PhrasingContent[], marks: MarkJSON[], calloutCandidate: boolean): JSONContent[] {
    const out: JSONContent[] = [];
    nodes.forEach((node, index) => {
      out.push(...this.inline(node, marks, calloutCandidate && index === 0));
    });
    const merged: JSONContent[] = [];
    for (const node of out) {
      if (node.type === 'text' && !node.text) continue;
      const previous = merged[merged.length - 1];
      if (node.type === 'text' && previous?.type === 'text' && sameMarks(previous.marks, node.marks)) {
        merged[merged.length - 1] = { ...previous, text: (previous.text ?? '') + (node.text ?? '') };
      } else {
        merged.push(node);
      }
    }
    return merged;
  }

  private withMarks(node: JSONContent, marks: MarkJSON[]): JSONContent {
    return marks.length ? { ...node, marks: marks.map((mark) => ({ ...mark })) } : node;
  }

  private rawInline(kind: RawInlineKind, source: string, marks: MarkJSON[]): JSONContent {
    return atomWithMarks({ type: 'rawInline', attrs: { kind, source } }, marks);
  }

  private inline(node: PhrasingContent, marks: MarkJSON[], calloutCandidate: boolean): JSONContent[] {
    switch (node.type) {
      case 'text':
        return this.text(node, marks, calloutCandidate);
      case 'emphasis':
        return this.inlines(node.children, withMark(marks, 'italic'), calloutCandidate);
      case 'strong':
        return this.inlines(node.children, withMark(marks, 'bold'), calloutCandidate);
      case 'delete':
        return this.inlines(node.children, withMark(marks, 'strike'), calloutCandidate);
      case 'inlineCode':
        return node.value
          ? [this.withMarks({ type: 'text', text: node.value.replace(/\n/g, ' ') }, [...marks, { type: 'code' }])]
          : [];
      case 'break':
        return [{ type: 'hardBreak' }];
      case 'link': {
        const linkMark = { type: 'link', attrs: { href: node.url, title: node.title ?? null } };
        const content = this.inlines(node.children, [...marks, linkMark], false);
        return content.length ? content : [this.rawInline('other', this.slice(node), marks)];
      }
      case 'image':
        return [atomWithMarks({ type: 'image', attrs: { src: node.url, alt: node.alt ?? null, title: node.title ?? null } }, marks)];
      case 'html':
        return [this.rawInline('html', node.value, marks)];
      case 'footnoteReference':
        return [this.rawInline('footnote', this.slice(node), marks)];
      case 'linkReference':
      case 'imageReference':
        return [this.rawInline('reference', this.slice(node), marks)];
      default: {
        const source = this.slice(node);
        return source ? [this.rawInline('other', source, marks)] : [];
      }
    }
  }

  private text(node: Text, marks: MarkJSON[], calloutCandidate: boolean): JSONContent[] {
    const value = node.value;
    const source = this.slice(node);
    const out: JSONContent[] = [];
    let rest = value;
    if (calloutCandidate) {
      const match = CALLOUT_MARKER.exec(rest);
      if (match && source.startsWith(match[0])) {
        out.push(this.rawInline('callout', match[0], marks));
        rest = rest.slice(match[0].length);
      }
    }
    let last = 0;
    for (const match of rest.matchAll(WIKI_LINK)) {
      if (!source.includes(match[0])) continue;
      if (match.index > last) out.push(this.withMarks({ type: 'text', text: rest.slice(last, match.index) }, marks));
      out.push(this.rawInline('wikilink', match[0], marks));
      last = match.index + match[0].length;
    }
    if (last < rest.length) out.push(this.withMarks({ type: 'text', text: rest.slice(last) }, marks));
    return out;
  }
}

function sameMarks(a: JSONContent['marks'], b: JSONContent['marks']): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((mark, index) => marksEqual(mark as MarkJSON, right[index] as MarkJSON));
}

/** `marks` plus a mark of type `type`; emphasis nested in the same emphasis adds nothing. */
function withMark(marks: MarkJSON[], type: string): MarkJSON[] {
  return marks.some((mark) => mark.type === type) ? marks : [...marks, { type }];
}

/**
 * Marks around an inline atom (image, raw inline) become attributes of the node: Yjs
 * (y-prosemirror) keeps marks only on text, so a mark on an atom would be lost on the
 * first round trip through the collaborative document.
 */
function atomWithMarks(node: JSONContent, marks: MarkJSON[]): JSONContent {
  if (!marks.length) return node;
  const attrs: Record<string, unknown> = { ...node.attrs };
  const formatting = new Set<string>();
  for (const mark of marks) {
    if (mark.type === 'link') {
      attrs.linkHref = mark.attrs?.href ?? '';
      attrs.linkTitle = mark.attrs?.title ?? null;
    } else {
      formatting.add(mark.type);
    }
  }
  const names = ATOM_FORMATTING.filter((name) => formatting.has(name));
  if (names.length) attrs.formatting = names.join(' ');
  return { ...node, attrs };
}

/** The marks an inline atom stands in: its own (none in documents from the parser) plus those kept as attributes. */
function atomMarks(node: JSONContent): MarkJSON[] {
  const marks = [...((node.marks ?? []) as MarkJSON[])];
  const attrs = node.attrs;
  if (!attrs || (node.type !== 'image' && node.type !== 'rawInline')) return marks;
  if (typeof attrs.formatting === 'string') {
    for (const name of attrs.formatting.split(' ')) {
      if ((ATOM_FORMATTING as readonly string[]).includes(name) && !marks.some((mark) => mark.type === name)) marks.push({ type: name });
    }
  }
  if (typeof attrs.linkHref === 'string' && !marks.some((mark) => mark.type === 'link')) {
    marks.push({ type: 'link', attrs: { href: attrs.linkHref, title: attrs.linkTitle ?? null } });
  }
  return marks;
}

const SOFT_BREAK = /[ \t]*\n[ \t]*/g;

/**
 * Soft line breaks render as a space in Markdown, so wrapped source lines become one line of
 * text. In a callout paragraph the first line break ends the callout title and is kept.
 */
function joinSoftBreaks(nodes: JSONContent[]): JSONContent[] {
  let keepFirst = nodes[0]?.type === 'rawInline' && nodes[0].attrs?.kind === 'callout';
  for (const node of nodes) {
    const text = node.text;
    if (node.type !== 'text' || !text?.includes('\n')) continue;
    if (keepFirst) {
      keepFirst = false;
      const cut = text.indexOf('\n') + 1;
      node.text = text.slice(0, cut) + text.slice(cut).replace(SOFT_BREAK, ' ');
    } else {
      node.text = text.replace(SOFT_BREAK, ' ');
    }
  }
  return nodes;
}

/** Input limits of the parser: larger or deeper documents are refused instead of stalling the process. */
export const MARKDOWN_LIMITS = {
  /** Maximum length in UTF-16 code units (≈ bytes for mostly-ASCII text). */
  maxLength: 2 * 1024 * 1024,
  /** Maximum nesting of block quotes and lists. */
  maxDepth: 50,
  /**
   * Maximum of (markup characters × tokens) per run of non-blank lines. The inline parser
   * (micromark) needs time quadratic in that product for one paragraph; prose, long URLs and
   * data URLs stay far below it, a paragraph of hundreds of KB dense with markup does not.
   */
  maxInlineComplexity: 1e9,
};

/** A document the parser refuses because it exceeds {@link MARKDOWN_LIMITS}. */
export class MarkdownLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarkdownLimitError';
  }
}

const FENCE = /^(`{3,}|~{3,})/;

/**
 * Upper estimate of the container nesting of one line: block quote and list markers at the
 * start of the line plus half of the indentation among them (nested list items are indented
 * by at least two columns per level).
 */
function lineDepth(line: string): number {
  let markers = 0;
  let columns = 0;
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (char === ' ') columns++;
    else if (char === '\t') columns += 4;
    else if (char === '>') markers++;
    else {
      const marker = /^(?:[-*+]|[0-9]{1,9}[.)])(?=[ \t]|$)/.exec(line.slice(index, index + 11));
      if (!marker) break;
      markers++;
      index += marker[0].length;
      continue;
    }
    index++;
  }
  return markers + Math.floor(columns / 2);
}

/** Throws a {@link MarkdownLimitError} for input beyond {@link MARKDOWN_LIMITS}; linear in the input. */
export function checkMarkdownLimits(md: string): void {
  if (md.length > MARKDOWN_LIMITS.maxLength) {
    const mb = (value: number) => (value / 1024 / 1024).toFixed(1);
    throw new MarkdownLimitError(`document too large (${mb(md.length)} MB, limit ${mb(MARKDOWN_LIMITS.maxLength)} MB)`);
  }
  let fence: string | null = null;
  let markup = 0;
  let tokens = 0;
  for (const line of md.split('\n')) {
    const open = FENCE.exec(line.replace(/^[ \t>]*(?:[-*+][ \t]+)?/, ''));
    if (fence) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length) fence = null;
      continue;
    }
    if (open) {
      fence = open[1];
      continue;
    }
    if (lineDepth(line) > MARKDOWN_LIMITS.maxDepth) {
      throw new MarkdownLimitError(`nesting too deep (more than ${MARKDOWN_LIMITS.maxDepth} levels of block quotes or lists)`);
    }
    if (!/[^\s>]/.test(line)) {
      markup = tokens = 0;
      continue;
    }
    const lineMarkup = countMatches(line, INLINE_MARKUP);
    markup += lineMarkup;
    tokens += lineMarkup + countMatches(line, WORD_START);
    if (markup * tokens > MARKDOWN_LIMITS.maxInlineComplexity) {
      throw new MarkdownLimitError('paragraph too long and too dense with markup to parse in reasonable time');
    }
  }
}

const INLINE_MARKUP = /[*_`[\]!&<>~\\]/g;
const WORD_START = /(?<![\p{L}\p{N}])[\p{L}\p{N}]/gu;

function countMatches(text: string, pattern: RegExp): number {
  let count = 0;
  pattern.lastIndex = 0;
  while (pattern.exec(text)) count++;
  return count;
}

/** Parses Markdown into ProseMirror JSON and reports the source line of each top-level block. */
export function parseMarkdownWithLines(md: string): ParsedMarkdown {
  checkMarkdownLimits(md);
  const source = normalizeNewlines(md);
  return new MdastToPm(source).root(parseMdast(source));
}

/** Parses Markdown into ProseMirror JSON for the schema of {@link createExtensions}. */
export function parseMarkdown(md: string): JSONContent {
  return parseMarkdownWithLines(md).doc;
}

// ---------------------------------------------------------------------------
// ProseMirror JSON → Markdown
// ---------------------------------------------------------------------------

const MARK_RANK: Record<string, number> = { bold: 0, italic: 1, strike: 2, link: 3, code: 4 };

function marksEqual(a: MarkJSON, b: MarkJSON): boolean {
  if (a.type !== b.type) return false;
  if (a.type !== 'link') return true;
  return a.attrs?.href === b.attrs?.href && (a.attrs?.title ?? null) === (b.attrs?.title ?? null);
}

function textContent(node: JSONContent): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'rawInline') return String(node.attrs?.source ?? '');
  if (node.type === 'hardBreak') return '\n';
  return (node.content ?? []).map(textContent).join('');
}

function isBlankText(node: JSONContent): boolean {
  return node.type === 'text' && !node.text?.trim() && !node.marks?.some((mark) => mark.type === 'code');
}

/**
 * Inline content without whitespace at its edges: the serialiser would write it as `&#x20;`,
 * and Markdown ignores it there anyway. Only plain (non-code) text at the very start/end is
 * trimmed; a text node that becomes empty is dropped and the next one is trimmed in turn.
 */
function trimInlineEdges(nodes: JSONContent[]): JSONContent[] {
  const trimmable = (node: JSONContent) => node.type === 'text' && !node.marks?.some((mark) => mark.type === 'code');
  const out = [...nodes];
  while (out.length && trimmable(out[0])) {
    const text = (out[0].text ?? '').trimStart();
    if (text) {
      out[0] = { ...out[0], text };
      break;
    }
    out.shift();
  }
  while (out.length && trimmable(out[out.length - 1])) {
    const last = out.length - 1;
    const text = (out[last].text ?? '').trimEnd();
    if (text) {
      out[last] = { ...out[last], text };
      break;
    }
    out.pop();
  }
  return out;
}

function isBlankParagraph(node: JSONContent): boolean {
  return node.type === 'paragraph' && !(node.content ?? []).some((child) => child.type !== 'text' || child.text?.trim());
}

type MarkNode = Strong | Emphasis | Delete | Link;
type MarkParent = { mark: MarkJSON; node: MarkNode };

/** Inline Markdown written verbatim by the serialiser. */
interface RawInlineMdast {
  type: 'rawInline';
  value: string;
}


class PmToMdast {
  /** Top-level blocks as mdast, each with a key that is equal exactly for equal source blocks. */
  topLevel(doc: JSONContent): Array<{ key: string; node: RootContent }> {
    return (doc.content ?? [])
      .filter((node) => !isBlankParagraph(node))
      .flatMap((node) => {
        const converted = this.block(node);
        const key = converted.length ? JSON.stringify(node) : '';
        return converted.map((child, index) => ({ key: index ? `${key}#${index}` : key, node: child }));
      });
  }

  private blocks(nodes: JSONContent[]): RootContent[] {
    return nodes.filter((node) => !isBlankParagraph(node)).flatMap((node) => this.block(node));
  }

  private block(node: JSONContent): RootContent[] {
    const content = node.content ?? [];
    switch (node.type) {
      case 'paragraph':
        return [{ type: 'paragraph', children: this.phrasing(trimInlineEdges(content)) } satisfies Paragraph];
      case 'heading':
        return [
          { type: 'heading', depth: clampDepth(node.attrs?.level), children: this.phrasing(trimInlineEdges(content)) } satisfies Heading,
        ];
      case 'blockquote':
        return [{ type: 'blockquote', children: this.blocks(content) as Blockquote['children'] }];
      case 'horizontalRule':
        return [{ type: 'thematicBreak' }];
      case 'codeBlock':
        return [
          {
            type: 'code',
            lang: (node.attrs?.language as string | null) || null,
            meta: (node.attrs?.meta as string | null) || null,
            value: textContent(node),
          } satisfies Code,
        ];
      case 'bulletList':
      case 'orderedList':
      case 'taskList':
        return [this.list(node)];
      case 'table':
        return [this.table(node)];
      case 'rawBlock': {
        const value = textContent(node);
        return value.trim() ? [{ type: 'html', value } satisfies Html] : [];
      }
      default: {
        const text = textContent(node);
        return text.trim() ? [{ type: 'paragraph', children: [{ type: 'text', value: text }] }] : [];
      }
    }
  }

  private list(node: JSONContent): List {
    const spread = Boolean(node.attrs?.spread);
    const ordered = node.type === 'orderedList';
    return {
      type: 'list',
      ordered,
      start: ordered ? Number(node.attrs?.start ?? 1) : null,
      spread,
      children: (node.content ?? []).map((item) => this.listItem(item, spread)),
    };
  }

  private listItem(item: JSONContent, spread: boolean): ListItem {
    let content = item.content ?? [];
    if (content.length > 1 && isBlankParagraph(content[0])) content = content.slice(1);
    return {
      type: 'listItem',
      spread,
      checked: item.type === 'taskItem' ? Boolean(item.attrs?.checked) : null,
      children: this.blocks(content) as ListItem['children'],
    };
  }

  private table(node: JSONContent): Table {
    const rows = node.content ?? [];
    const align = (rows[0]?.content ?? []).map((cell) => {
      const value = cell.attrs?.align;
      return value === 'left' || value === 'right' || value === 'center' ? value : null;
    });
    return {
      type: 'table',
      align,
      children: rows.map(
        (row): TableRow => ({
          type: 'tableRow',
          children: (row.content ?? []).map((cell): TableCell => ({ type: 'tableCell', children: this.cell(cell) })),
        }),
      ),
    };
  }

  private cell(cell: JSONContent): PhrasingContent[] {
    const out: PhrasingContent[] = [];
    for (const block of cell.content ?? []) {
      if (isBlankParagraph(block)) continue;
      if (out.length) out.push({ type: 'html', value: '<br>' });
      if (block.type === 'paragraph' || block.type === 'heading') {
        out.push(...this.phrasing(trimInlineEdges(block.content ?? []), true));
      } else {
        out.push({ type: 'text', value: textContent(block).replace(/\s*\n\s*/g, ' ') });
      }
    }
    return out;
  }

  private phrasing(nodes: JSONContent[], inTableCell = false): PhrasingContent[] {
    const root = { type: 'paragraph', children: [] as PhrasingContent[] } satisfies Paragraph;
    const stack: MarkParent[] = [];
    const current = () => (stack.length ? stack[stack.length - 1].node : root);
    let openCode: InlineCode | null = null;

    const marksOf = (node: JSONContent | undefined) => (node ? atomMarks(node) : []);
    const runLength = (from: number, mark: MarkJSON) => {
      let end = from;
      while (end < nodes.length && marksOf(nodes[end]).some((other) => marksEqual(other, mark))) end++;
      // Whitespace at the end of a run is moved out of the delimiters (expelWhitespace).
      while (end > from + 1 && isBlankText(nodes[end - 1])) end--;
      return end - from;
    };

    nodes.forEach((node, position) => {
      const marks = marksOf(node);
      const nonCode = marks.filter((mark) => mark.type !== 'code');
      // Keep marks that are already open (in their current order) to avoid reopening them.
      let keep = 0;
      while (keep < stack.length && nonCode.some((mark) => marksEqual(mark, stack[keep].mark))) keep++;
      stack.length = keep;
      // A mark opened inside open marks closes with them at the latest.
      const limit = Math.min(Infinity, ...stack.map((open) => runLength(position, open.mark)));
      // Whitespace opens no emphasis: it would be moved out of the delimiters anyway.
      const toOpen = (isBlankText(node) ? nonCode.filter((mark) => mark.type === 'link') : nonCode)
        .filter((mark) => !stack.some((open) => marksEqual(open.mark, mark)))
        .map((mark) => ({ mark, run: Math.min(limit, runLength(position, mark)) }))
        .sort((a, b) => b.run - a.run || (MARK_RANK[a.mark.type] ?? 9) - (MARK_RANK[b.mark.type] ?? 9))
        .map(({ mark }) => mark);
      for (const mark of toOpen) {
        const parent = current();
        const created = this.markNode(mark);
        parent.children.push(created);
        stack.push({ mark, node: created });
      }
      const parent = current();
      const isCode = marks.some((mark) => mark.type === 'code');
      const previous = parent.children[parent.children.length - 1];
      switch (node.type) {
        case 'text': {
          const value = node.text ?? '';
          if (isCode) {
            if (openCode && previous === openCode) {
              openCode.value += value;
            } else {
              openCode = { type: 'inlineCode', value };
              parent.children.push(openCode);
            }
          } else if (previous?.type === 'text') {
            previous.value += value;
          } else {
            parent.children.push({ type: 'text', value });
          }
          break;
        }
        case 'hardBreak':
          parent.children.push(inTableCell ? { type: 'html', value: '<br>' } : { type: 'break' });
          break;
        case 'image':
          parent.children.push({
            type: 'image',
            url: String(node.attrs?.src ?? ''),
            alt: (node.attrs?.alt as string | null) ?? null,
            title: (node.attrs?.title as string | null) ?? null,
          } satisfies Image);
          break;
        case 'rawInline': {
          const value = String(node.attrs?.source ?? '');
          // Inline HTML stays `html` so the serialiser keeps it from starting an HTML block;
          // everything else is written verbatim, line breaks before it included.
          if (node.attrs?.kind === 'html') parent.children.push({ type: 'html', value });
          else parent.children.push({ type: 'rawInline', value } satisfies RawInlineMdast as unknown as PhrasingContent);
          break;
        }
        default: {
          const text = textContent(node);
          if (text) parent.children.push({ type: 'text', value: text });
        }
      }
      if (!isCode) openCode = null;
    });
    return expelWhitespace(root.children);
  }

  private markNode(mark: MarkJSON): MarkNode {
    switch (mark.type) {
      case 'bold':
        return { type: 'strong', children: [] };
      case 'italic':
        return { type: 'emphasis', children: [] };
      case 'strike':
        return { type: 'delete', children: [] };
      case 'link':
        return {
          type: 'link',
          url: String(mark.attrs?.href ?? ''),
          title: (mark.attrs?.title as string | null) || null,
          children: [],
        } satisfies Link;
      default:
        return { type: 'emphasis', children: [] };
    }
  }
}

function clampDepth(level: unknown): Heading['depth'] {
  const value = Math.min(6, Math.max(1, Number(level) || 1));
  return value as Heading['depth'];
}

/** Moves whitespace at the edges of emphasis/strong/delete outside of the delimiters. */
function expelWhitespace(nodes: PhrasingContent[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  for (const node of nodes) {
    if (node.type !== 'emphasis' && node.type !== 'strong' && node.type !== 'delete' && node.type !== 'link') {
      out.push(node);
      continue;
    }
    node.children = expelWhitespace(node.children);
    if (node.type === 'link') {
      out.push(node);
      continue;
    }
    let leading = '';
    let trailing = '';
    const first = node.children[0];
    if (first?.type === 'text') {
      const match = /^\s+/.exec(first.value);
      if (match) {
        leading = match[0];
        first.value = first.value.slice(leading.length);
        if (!first.value) node.children.shift();
      }
    }
    const last = node.children[node.children.length - 1];
    if (last?.type === 'text') {
      const match = /\s+$/.exec(last.value);
      if (match) {
        trailing = match[0];
        last.value = last.value.slice(0, -trailing.length);
        if (!last.value) node.children.pop();
      }
    }
    if (leading) pushText(out, leading);
    if (node.children.length) out.push(node);
    if (trailing) pushText(out, trailing);
  }
  return out;
}

function pushText(out: PhrasingContent[], value: string): void {
  const previous = out[out.length - 1];
  if (previous?.type === 'text') previous.value += value;
  else out.push({ type: 'text', value });
}

// --- to-markdown configuration ----------------------------------------------

type Mode = 'aggressive' | 'heuristic' | 'conservative';

const LITERAL_AUTOLINK = /^(?:https?:\/\/|mailto:)[^\s<>]+$/i;
const ENTITY_AFTER_AMP = /^(?:#[0-9]+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);/;

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

function isSpace(char: string | undefined): boolean {
  return char === undefined || /\s/.test(char);
}

const ASCII_PUNCTUATION = /[!-/:-@[\]^-`{-~]/;

/**
 * Removes backslash escapes from conservatively escaped text. `aggressive` drops every
 * backslash escape except `\\`; `heuristic` only those that typical prose does not need
 * (`snake_case`, `a * b`, `[x]`, `R&D`). Callers verify the result by re-parsing.
 */
function relaxEscapes(escaped: string, state: State, info: Info, aggressive: boolean): string {
  const inLabel = state.stack.includes('label') || state.stack.includes('reference');
  let out = '';
  for (let index = 0; index < escaped.length; index++) {
    const char = escaped[index];
    if (char !== '\\' || index + 1 >= escaped.length) {
      out += char;
      continue;
    }
    const next = escaped[index + 1];
    const before = out.length ? out[out.length - 1] : info.before.slice(-1);
    const after = index + 2 < escaped.length ? escaped[index + 2] : info.after.charAt(0);
    const atLineStart = before === '\n' || before === '';
    let drop = aggressive && next !== '\\' && ASCII_PUNCTUATION.test(next);
    if (!aggressive) switch (next) {
      case '_':
        drop = isWordChar(before) && isWordChar(after);
        break;
      case '*':
        drop = isSpace(before) && isSpace(after) && !atLineStart;
        break;
      case '[':
      case ']':
        drop = !inLabel && !atLineStart;
        break;
      case '&':
        drop = !ENTITY_AFTER_AMP.test(escaped.slice(index + 2));
        break;
      case '~':
        drop = !atLineStart;
        break;
    }
    out += drop ? next : char + next;
    index++;
  }
  return out;
}

function createOptions(mode: Mode, collector: { pieces: string[]; joins: string[] }): ToMarkdownOptions {
  const text: Handle = (node: Text, parent: Parents | undefined, state: State, info: Info) => {
    const escaped = defaultHandlers.text(node, parent, state, info);
    return mode === 'conservative' ? escaped : relaxEscapes(escaped, state, info, mode === 'aggressive');
  };

  const link: Handle = (node: Link, parent: Parents | undefined, state: State, info: Info) => {
    if (mode !== 'conservative' && !node.title && node.children.length === 1 && node.children[0].type === 'text') {
      const label = node.children[0].value;
      const literal =
        label === node.url || `http://${label}` === node.url || `mailto:${label}` === node.url;
      if (literal && LITERAL_AUTOLINK.test(node.url)) return label;
    }
    return defaultHandlers.link(node, parent, state, info);
  };

  const rawInline: Handle = (node: RawInlineMdast) => node.value;

  const table: Handle = (node: Table, parent: Parents | undefined, state: State, info: Info) => {
    const lines = gfmTableHandler(node, parent, state, info).split('\n');
    if (lines.length > 1) {
      const columns = Math.max(...node.children.map((row) => row.children.length));
      const cells = Array.from({ length: columns }, (_, index) => {
        const align = node.align?.[index];
        if (align === 'center') return ':---:';
        if (align === 'left') return ':---';
        if (align === 'right') return '---:';
        return '---';
      });
      lines[1] = `|${cells.join('|')}|`;
    }
    return lines.join('\n');
  };

  const root: Handle = (node: Root, _parent: Parents | undefined, state: State) => {
    const children = node.children;
    state.indexStack.push(-1);
    const results: string[] = [];
    children.forEach((child, index) => {
      state.indexStack[state.indexStack.length - 1] = index;
      const piece = state.handle(child, node, state, {
        before: '\n',
        after: '\n',
        now: { line: 1, column: 1 },
        lineShift: 0,
      });
      collector.pieces.push(piece);
      results.push(piece);
      if (child.type !== 'list') state.bulletLastUsed = undefined;
      if (index < children.length - 1) {
        const join = between(child, children[index + 1], node, state);
        collector.joins.push(join);
        results.push(join);
      }
    });
    state.indexStack.pop();
    return results.join('');
  };

  return {
    bullet: '-',
    bulletOther: '*',
    bulletOrdered: '.',
    emphasis: '*',
    strong: '*',
    fence: '`',
    fences: true,
    listItemIndent: 'one',
    rule: '-',
    ruleRepetition: 3,
    resourceLink: false,
    incrementListMarker: true,
    extensions: [gfmToMarkdown({ tablePipeAlign: false })],
    // `rawInline` is not an mdast node type; the spread avoids the excess-property check.
    handlers: { text, link, root, table, ...{ rawInline } },
  };
}

const gfmTableHandler = gfmTableToMarkdown({ tablePipeAlign: false }).handlers!.table as Handle;

function between(left: RootContent, right: RootContent, parent: Root, state: State): string {
  let index = state.join.length;
  while (index--) {
    const result = state.join[index](left, right, parent, state);
    if (result === true || result === 1) break;
    if (typeof result === 'number') return '\n'.repeat(1 + result);
    if (result === false) return '\n\n<!---->\n\n';
  }
  return '\n\n';
}

function render(tree: Root, mode: Mode): { pieces: string[]; joins: string[] } {
  const collector = { pieces: [] as string[], joins: [] as string[] };
  toMarkdown(tree, createOptions(mode, collector));
  return collector;
}

function collectDefinitions(node: JSONContent, out: string[]): string[] {
  if (node.type === 'rawBlock' && node.attrs?.kind === 'definition') out.push(textContent(node));
  for (const child of node.content ?? []) collectDefinitions(child, out);
  return out;
}

interface CachedBlock {
  /** Separator written before the block ('' for the first block). */
  join: string;
  piece: string;
}

/**
 * Serialised top-level blocks, keyed by the definitions context, the preceding blocks the
 * output can depend on and the block itself. Bounded by total key and value size; the
 * least recently used entries are dropped first.
 */
const blockCache = new Map<string, CachedBlock>();
const BLOCK_CACHE_LIMIT = 32 * 1024 * 1024;
let blockCacheSize = 0;

function cacheGet(key: string): CachedBlock | undefined {
  const hit = blockCache.get(key);
  if (hit) {
    blockCache.delete(key);
    blockCache.set(key, hit);
  }
  return hit;
}

function cacheSet(key: string, value: CachedBlock): void {
  const previous = blockCache.get(key);
  if (previous) blockCacheSize -= key.length + previous.piece.length + previous.join.length;
  blockCache.delete(key);
  blockCache.set(key, value);
  blockCacheSize += key.length + value.piece.length + value.join.length;
  for (const [oldest, entry] of blockCache) {
    if (blockCacheSize <= BLOCK_CACHE_LIMIT) break;
    blockCache.delete(oldest);
    blockCacheSize -= oldest.length + entry.piece.length + entry.join.length;
  }
}

/**
 * The relaxed renderings differ from the conservative one only in backslash escapes and in
 * links written as literals (`<https://…>`, `[www.x](http://www.x)` → bare text).
 */
const MAY_RELAX = /[\\<]|\]\((?:https?:|mailto:)/i;

/**
 * Serialises ProseMirror JSON to Markdown. Per top-level block, text is escaped as little
 * as a re-parse proves equivalent to conservative escaping. Blocks are rendered only if
 * they (or the blocks their output depends on) changed since an earlier call.
 */
export function serializeMarkdown(doc: JSONContent): string {
  const blocks = new PmToMdast().topLevel(doc);
  const definitions = collectDefinitions(doc, []);
  const context = definitions.length ? `\n\n${definitions.join('\n\n')}\n` : '';
  // A block's output depends on its predecessor (separator) and, after lists, on the lists
  // before it (alternating bullets).
  const chainStart = (index: number) => {
    let start = Math.max(0, index - 1);
    while (start > 0 && blocks[start].node.type === 'list') start--;
    return start;
  };
  const keys = blocks.map((block, index) => {
    const chain = blocks.slice(chainStart(index), index).map((item) => item.key);
    return `${context}\u0000${chain.join('\u0001')}\u0000${block.key}`;
  });
  const results: Array<CachedBlock | undefined> = keys.map(cacheGet);
  let index = 0;
  while (index < blocks.length) {
    if (results[index]) {
      index++;
      continue;
    }
    let end = index;
    while (end < blocks.length && !results[end]) end++;
    renderRun(blocks.map((block) => block.node), chainStart(index), index, end, context).forEach((result, offset) => {
      results[index + offset] = result;
      cacheSet(keys[index + offset], result);
    });
    index = end;
  }
  let out = '';
  for (const result of results) out += result!.join + result!.piece;
  out = out.replace(/\n+$/, '');
  return out ? `${out}\n` : '';
}

/** Renders blocks `from`..`to` (exclusive), with the blocks from `contextStart` as preceding context. */
function renderRun(nodes: RootContent[], contextStart: number, from: number, to: number, context: string): CachedBlock[] {
  const tree: Root = { type: 'root', children: nodes.slice(contextStart, to) };
  const skip = from - contextStart;
  const conservative = render(tree, 'conservative');
  const joinBefore = (rendered: { joins: string[] }, offset: number) => (offset > 0 ? rendered.joins[offset - 1] : '');
  const fallback = () =>
    nodes.slice(from, to).map((_, offset) => ({ join: joinBefore(conservative, skip + offset), piece: conservative.pieces[skip + offset] }));
  if (conservative.pieces.length !== tree.children.length) return fallback();
  const relaxable = conservative.pieces.some((piece, position) => position >= skip && MAY_RELAX.test(piece));
  if (!relaxable) return fallback();
  const aggressive = render(tree, 'aggressive');
  const heuristic = render(tree, 'heuristic');
  if (aggressive.pieces.length !== tree.children.length || heuristic.pieces.length !== tree.children.length) return fallback();
  // Content beyond the parser's limits (possible from the editor) keeps conservative escaping.
  const meaning = (md: string) => {
    try {
      return JSON.stringify(parseMarkdown(md + context));
    } catch (error) {
      if (error instanceof MarkdownLimitError) return null;
      throw error;
    }
  };
  return nodes.slice(from, to).map((_, offset) => {
    const position = skip + offset;
    const reference = conservative.pieces[position];
    const join = joinBefore(conservative, position);
    let referenceMeaning: string | null | undefined;
    for (const candidate of [aggressive.pieces[position], heuristic.pieces[position]]) {
      if (candidate === reference) return { join, piece: candidate };
      if (referenceMeaning === undefined) referenceMeaning = meaning(reference);
      if (referenceMeaning !== null && meaning(candidate) === referenceMeaning) return { join, piece: candidate };
    }
    return { join, piece: reference };
  });
}

/** `serializeMarkdown(parseMarkdown(md))`: the normal form the app writes to disk. */
export function canonicalize(md: string): string {
  return serializeMarkdown(parseMarkdown(md));
}
