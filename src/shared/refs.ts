import { Node as PmNode } from '@tiptap/pm/model';
import { headings } from './anchors.ts';
import { getEditorSchema } from './extensions.ts';
import type { JSONContent } from './markdown.ts';

/**
 * Identifier references: short identifiers (`E5`, `A11`, `DEV-2222`, `P2a`, `F3.1`) that a
 * document defines once (heading, table row, bold lead of a list item or paragraph) and
 * other text mentions bare. Pure functions over ProseMirror documents; used by the web app
 * for decorations, previews and backlinks.
 */

/**
 * Identifier token: one to five uppercase ASCII letters, an optional `-`, digits, then
 * optionally one lowercase letter or a dotted sub-number.
 */
export const ID_PATTERN = String.raw`[A-Z]{1,5}-?\d+(?:\.\d+|[a-z])?`;

/**
 * A token must not be part of a longer word: no letter/digit/`_` (or letter + `-`) before
 * it, no letter/digit/`_` after it, and no `-` followed by a word (`A4-Format`). A `-`
 * between two tokens (`E1-E3`) is allowed.
 */
const ID_IN_TEXT = new RegExp(String.raw`(?<![\p{L}\p{N}_]|\p{L}-)${ID_PATTERN}(?![\p{L}\p{N}_]|-[\p{L}\p{N}]?\p{Ll})`, 'gu');
const ID_EXACT = new RegExp(`^${ID_PATTERN}$`, 'u');
const FILE_PATH = String.raw`(?:\.\.?\/)*(?:[\p{L}\p{N}_.-]+\/)*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.md`;
const FRAGMENT = String.raw`#[\p{L}\p{N}_-]+`;
const FILE_IN_TEXT = new RegExp(String.raw`(?<![\p{L}\p{N}_./-])(${FILE_PATH})(${FRAGMENT})?(?![\p{L}\p{N}_])`, 'giu');
const FILE_EXACT = new RegExp(String.raw`^(${FILE_PATH})(${FRAGMENT})?$`, 'iu');
const URL_IN_TEXT = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>"]+/gi;
/** Characters that may separate a defining identifier from its title. */
const SEPARATOR_CHARS = ':.)\\-–—';
const LEAD_SEPARATOR = new RegExp(`^\\s*[${SEPARATOR_CHARS}]`);
const STRIP_SEPARATOR = new RegExp(`^[\\s${SEPARATOR_CHARS}]+`);
const HEADING_LEAD = new RegExp(`^(${ID_PATTERN})(?=$|[\\s${SEPARATOR_CHARS}])`, 'u');
const BOLD_LEAD = new RegExp(`^\\s*(${ID_PATTERN})\\s*([${SEPARATOR_CHARS}])?\\s*$`, 'u');

export function isIdentifier(text: string): boolean {
  return ID_EXACT.test(text);
}

// ---------- inline scanning ----------

/**
 * One piece of a textblock's inline content. `text` segments are scanned for tokens and
 * file names; a `code` segment is a reference only as a whole (`` `E5` ``); `link` and
 * `opaque` segments (link text, raw inline, images, hard breaks) never contain references.
 */
export interface InlineSegment {
  kind: 'text' | 'code' | 'link' | 'opaque';
  text: string;
}

export interface InlineHit {
  /** Index of the segment the hit lies in (hits never cross segments). */
  segment: number;
  /** Offsets within the segment's text. */
  from: number;
  to: number;
  kind: 'id' | 'file';
  /** The identifier, or the file path as written (without fragment). */
  value: string;
  /** `#fragment` of a file mention without `#`, else null. */
  fragment: string | null;
}

const MASK = '\u0001';

/** Characters that put a directly following token into a path, URL or parameter (`src/E5`, `#E5`, `x=E5`). */
const PATH_BEFORE = /[/.\\~@#=&?%:]/;
/** Punctuation around a whitespace-delimited run that does not belong to it (brackets, quotes, sentence marks). */
const RUN_EDGES = /^[\s"'„“”‚‘’«»‹›()[\]{}<>*_,;:!?.…]+|[\s"'„“”‚‘’«»‹›()[\]{}<>*_,;:!?.…]+$/gu;
/** A run made of identifiers only (`E5/E6`, `E1–E3`): slashes and dashes there separate tokens. */
const ID_RUN = new RegExp(String.raw`^${ID_PATTERN}(?:[/\-–]${ID_PATTERN})*$`, 'u');
/** Something that looks like a file name (`E5.ts`, `notes.md`); the extension starts with a letter (so `F3.1` is none). */
const FILE_NAME_IN_RUN = /[\p{L}\p{N}_-]+\.\p{L}[\p{L}\p{N}]{0,4}(?![\p{L}\p{N}])/u;

/**
 * Whether the token at `from`–`to` of `text` sits in a path, URL, file name or parameter
 * (`example.com/E5`, `src/E5.ts`, `~/E5/x`, `#E5`) and is therefore no reference.
 */
function inPathContext(text: string, from: number, to: number): boolean {
  let start = from;
  while (start > 0 && !/\s/.test(text[start - 1])) start--;
  let end = to;
  while (end < text.length && !/\s/.test(text[end])) end++;
  const raw = text.slice(start, end);
  const lead = raw.length - raw.replace(/^[\s"'„“”‚‘’«»‹›()[\]{}<>*_,;:!?.…]+/u, '').length;
  const run = raw.replace(RUN_EDGES, '');
  if (ID_RUN.test(run)) {
    // Inside an identifier run only the start of the run can follow a path character.
    return from === start + lead && from > start && PATH_BEFORE.test(text[from - 1]);
  }
  if (from > 0 && PATH_BEFORE.test(text[from - 1])) return true;
  if (text[to] === '/' || /^\.[\p{L}\p{N}_]/u.test(text.slice(to, to + 2))) return true;
  return run.includes('/') || run.includes('\\') || FILE_NAME_IN_RUN.test(run);
}

/** Candidate references in a run of inline segments, in text order. Whether a candidate is a reference depends on the project (see {@link DefinitionIndex}). */
export function scanSegments(segments: InlineSegment[]): InlineHit[] {
  const starts: number[] = [];
  let text = '';
  for (const segment of segments) {
    starts.push(text.length);
    text += segment.kind === 'text' ? segment.text : MASK.repeat(segment.text.length);
  }
  const chars = text.split('');
  const mask = (from: number, to: number) => {
    for (let i = from; i < to; i++) chars[i] = MASK;
  };
  const locate = (from: number, to: number): { segment: number; from: number; to: number } | null => {
    let index = starts.length - 1;
    while (index > 0 && starts[index] > from) index--;
    const end = starts[index] + segments[index].text.length;
    return to <= end ? { segment: index, from: from - starts[index], to: to - starts[index] } : null;
  };
  for (const match of text.matchAll(URL_IN_TEXT)) mask(match.index, match.index + match[0].length);
  const hits: InlineHit[] = [];
  let masked = chars.join('');
  for (const match of masked.matchAll(FILE_IN_TEXT)) {
    const place = locate(match.index, match.index + match[0].length);
    if (place) hits.push({ ...place, kind: 'file', value: match[1], fragment: match[2] ? match[2].slice(1) : null });
    mask(match.index, match.index + match[0].length);
  }
  masked = chars.join('');
  for (const match of masked.matchAll(ID_IN_TEXT)) {
    if (inPathContext(text, match.index, match.index + match[0].length)) continue;
    const place = locate(match.index, match.index + match[0].length);
    if (place) hits.push({ ...place, kind: 'id', value: match[0], fragment: null });
  }
  segments.forEach((segment, index) => {
    if (segment.kind !== 'code') return;
    const value = segment.text.trim();
    const from = segment.text.indexOf(value);
    if (ID_EXACT.test(value)) {
      hits.push({ segment: index, from, to: from + value.length, kind: 'id', value, fragment: null });
      return;
    }
    const file = FILE_EXACT.exec(value);
    if (file) hits.push({ segment: index, from, to: from + value.length, kind: 'file', value: file[1], fragment: file[2] ? file[2].slice(1) : null });
  });
  return hits.sort((a, b) => a.segment - b.segment || a.from - b.from);
}

/** Candidate references in plain text (no Markdown interpretation). */
export function scanText(text: string): InlineHit[] {
  return scanSegments([{ kind: 'text', text }]);
}

const hasMark = (node: PmNode, name: string) => node.marks.some((mark) => mark.type.name === name);

interface PositionedSegment extends InlineSegment {
  /** Document position of the segment's first character. */
  pos: number;
}

/** Inline segments of a textblock at document position `pos` (the position before the textblock). */
export function textblockSegments(block: PmNode, pos: number): PositionedSegment[] {
  const segments: PositionedSegment[] = [];
  block.forEach((child, offset) => {
    const at = pos + 1 + offset;
    if (child.isText) {
      const kind = hasMark(child, 'link') ? 'link' : hasMark(child, 'code') ? 'code' : 'text';
      const last = segments[segments.length - 1];
      // Adjacent text with different non-link marks (bold next to plain) is one run.
      if (kind === 'text' && last?.kind === 'text' && last.pos + last.text.length === at) last.text += child.text ?? '';
      else segments.push({ kind, text: child.text ?? '', pos: at });
      return;
    }
    const source = child.type.name === 'rawInline' ? String(child.attrs.source ?? '') : child.type.name === 'image' ? String(child.attrs.alt ?? '') : ' ';
    segments.push({ kind: 'opaque', text: source || ' ', pos: at });
  });
  return segments;
}

/** Inline segments of a textblock in ProseMirror JSON (for renderers that work on JSON). */
export function jsonSegments(block: JSONContent): InlineSegment[] {
  return (block.content ?? []).map((child) => {
    if (child.type === 'text') {
      const marks = (child.marks ?? []).map((mark) => mark.type);
      return { kind: marks.includes('link') ? 'link' : marks.includes('code') ? 'code' : 'text', text: child.text ?? '' };
    }
    const source = child.type === 'rawInline' ? String(child.attrs?.source ?? '') : child.type === 'image' ? String(child.attrs?.alt ?? '') : ' ';
    return { kind: 'opaque', text: source || ' ' };
  });
}

// ---------- document scan ----------

export type DefinitionKind = 'heading' | 'row' | 'item' | 'paragraph';

export interface RefDefinition {
  id: string;
  kind: DefinitionKind;
  /** Rest of the heading, second table cell, or text after the bold lead; shortened. */
  title: string;
  /** Child indices from the document to the defining node (heading, table row, list item, paragraph). */
  path: number[];
  /** Document position of the defining node. */
  pos: number;
  /** Index of the top-level block containing the definition. */
  block: number;
  /** Heading definitions: slug, level and the end of the section (top-level block index, exclusive). */
  slug?: string;
  level?: number;
  sectionEnd?: number;
  /** Table rows: texts of the header cells (empty if the table has no header row) and the row index. */
  labels?: string[];
  row?: number;
}

export interface RefMention {
  /** `id`: identifier candidate; `file`: file name candidate; `link`/`wiki`: an actual link. */
  kind: 'id' | 'file' | 'link' | 'wiki';
  /** Identifier, file path as written, link href, or wiki link source. */
  value: string;
  fragment: string | null;
  /** Document positions of the mention. */
  from: number;
  to: number;
  /** Index of the top-level block containing the mention. */
  block: number;
  /** One line of text around the mention. */
  context: string;
}

export interface DocScan {
  definitions: RefDefinition[];
  /** Candidates and links in document order; identifiers at their defining position are left out. */
  mentions: RefMention[];
}

function shorten(text: string, max = 90): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut) + ' …';
}

function contextAround(text: string, from: number, to: number, before = 50, after = 80): string {
  let start = Math.max(0, from - before);
  let end = Math.min(text.length, to + after);
  if (start > 0) {
    const space = text.indexOf(' ', start);
    if (space !== -1 && space < from) start = space + 1;
  }
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end);
    if (space > to) end = space;
  }
  return (start > 0 ? '… ' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? ' …' : '');
}

function inlineText(block: PmNode): string {
  return textblockSegments(block, 0)
    .map((segment) => segment.text)
    .join('');
}

/** Identifier and title of a paragraph that starts with a bold identifier and a separator (`**A3:** …`, `**P2** – …`). */
function boldLead(paragraph: PmNode): { id: string; title: string } | null {
  let bold = '';
  let index = 0;
  for (; index < paragraph.childCount; index++) {
    const child = paragraph.child(index);
    if (!child.isText || !hasMark(child, 'bold') || hasMark(child, 'link')) break;
    bold += child.text ?? '';
  }
  if (!bold) return null;
  const match = BOLD_LEAD.exec(bold);
  if (!match) return null;
  let rest = '';
  for (; index < paragraph.childCount; index++) {
    const child = paragraph.child(index);
    rest += child.isText ? (child.text ?? '') : child.type.name === 'rawInline' ? String(child.attrs.source ?? '') : ' ';
  }
  if (!match[2] && !LEAD_SEPARATOR.test(rest)) return null;
  return { id: match[1], title: shorten(rest.replace(STRIP_SEPARATOR, '')) };
}

const isJson = (doc: PmNode | JSONContent): doc is JSONContent => typeof (doc as JSONContent).type === 'string';

export function toPmNode(doc: PmNode | JSONContent): PmNode {
  return isJson(doc) ? PmNode.fromJSON(getEditorSchema(), doc) : doc;
}

/** Definitions and reference candidates of one document (ProseMirror node or JSON from `parseMarkdown`). */
export function scanDocument(input: PmNode | JSONContent): DocScan {
  const doc = toPmNode(input);
  const definitions: RefDefinition[] = [];
  /** Textblock position → identifier defined at its start. */
  const sites = new Map<number, string>();
  const slugs = new Map(headings(doc).map((heading) => [heading.pos, heading.slug]));
  const topLevel: Array<{ node: PmNode; pos: number }> = [];
  doc.forEach((node, offset) => topLevel.push({ node, pos: offset }));

  topLevel.forEach(({ node, pos }, index) => {
    if (node.type.name !== 'heading') return;
    const text = inlineText(node).trim();
    const match = HEADING_LEAD.exec(text);
    if (!match) return;
    const level = Number(node.attrs.level);
    let end = index + 1;
    while (end < topLevel.length && !(topLevel[end].node.type.name === 'heading' && Number(topLevel[end].node.attrs.level) <= level)) end++;
    definitions.push({
      id: match[1],
      kind: 'heading',
      title: shorten(text.slice(match[1].length).replace(STRIP_SEPARATOR, ''), 120),
      path: [index],
      pos,
      block: index,
      slug: slugs.get(pos),
      level,
      sectionEnd: end,
    });
    sites.set(pos, match[1]);
  });

  const visit = (node: PmNode, pos: number, path: number[], parent: PmNode | null) => {
    const name = node.type.name;
    if (name === 'table') {
      const rows: PmNode[] = [];
      node.forEach((row) => rows.push(row));
      const hasHeader = rows.length > 0 && rows[0].childCount > 0 && Array.from({ length: rows[0].childCount }, (_, i) => rows[0].child(i)).every((cell) => cell.type.name === 'tableHeader');
      const labels = hasHeader ? Array.from({ length: rows[0].childCount }, (_, i) => rows[0].child(i).textContent.trim()) : [];
      node.forEach((row, rowOffset, rowIndex) => {
        if (hasHeader && rowIndex === 0) return;
        if (row.childCount < 1) return;
        const first = row.child(0);
        const text = first.textContent.trim();
        let linked = false;
        first.descendants((child) => {
          if (child.isText && hasMark(child, 'link')) linked = true;
          return !linked;
        });
        if (linked || !ID_EXACT.test(text)) return;
        const rowPos = pos + 1 + rowOffset;
        definitions.push({
          id: text,
          kind: 'row',
          title: row.childCount > 1 ? shorten(row.child(1).textContent) : '',
          path: [...path, rowIndex],
          pos: rowPos,
          block: path[0],
          labels,
          row: rowIndex,
        });
        // The cell's first paragraph: row → cell (+1) → paragraph (+1).
        if (first.firstChild?.isTextblock) sites.set(rowPos + 2, text);
      });
      return;
    }
    if (name === 'listItem' || name === 'taskItem') {
      const first = node.firstChild;
      if (first?.type.name === 'paragraph') {
        const lead = boldLead(first);
        if (lead) {
          definitions.push({ id: lead.id, kind: 'item', title: lead.title, path, pos, block: path[0] });
          sites.set(pos + 1, lead.id);
        }
      }
    } else if (name === 'paragraph' && !(parent && (parent.type.name === 'listItem' || parent.type.name === 'taskItem') && parent.firstChild === node)) {
      if (parent?.type.name !== 'tableCell' && parent?.type.name !== 'tableHeader') {
        const lead = boldLead(node);
        if (lead) {
          definitions.push({ id: lead.id, kind: 'paragraph', title: lead.title, path, pos, block: path[0] });
          sites.set(pos, lead.id);
        }
      }
    }
    if (node.isTextblock) return;
    node.forEach((child, offset, index) => visit(child, pos + 1 + offset, [...path, index], node));
  };
  topLevel.forEach(({ node, pos }, index) => visit(node, pos, [index], null));
  definitions.sort((a, b) => a.pos - b.pos);

  const mentions: RefMention[] = [];
  const scanBlock = (block: PmNode, pos: number, top: number) => {
    const segments = textblockSegments(block, pos);
    const text = segments.map((segment) => segment.text).join('');
    const offsets: number[] = [];
    let offset = 0;
    for (const segment of segments) {
      offsets.push(offset);
      offset += segment.text.length;
    }
    const site = sites.get(pos);
    let siteSkipped = false;
    for (const hit of scanSegments(segments)) {
      if (hit.kind === 'id' && site === hit.value && !siteSkipped) {
        siteSkipped = true;
        continue;
      }
      const segment = segments[hit.segment];
      const at = offsets[hit.segment];
      mentions.push({
        kind: hit.kind,
        value: hit.value,
        fragment: hit.fragment,
        from: segment.pos + hit.from,
        to: segment.pos + hit.to,
        block: top,
        context: contextAround(text, at + hit.from, at + hit.to),
      });
    }
    let link: RefMention | null = null;
    let linkStart = 0;
    let textAt = 0;
    block.forEach((child, childOffset) => {
      const at = pos + 1 + childOffset;
      const length = child.isText ? (child.text ?? '').length : (child.type.name === 'rawInline' ? String(child.attrs.source ?? '') : child.type.name === 'image' ? String(child.attrs.alt ?? '') : ' ').length || 1;
      const mark = child.isText ? child.marks.find((item) => item.type.name === 'link') : undefined;
      const atomHref = (child.type.name === 'image' || child.type.name === 'rawInline') && typeof child.attrs.linkHref === 'string' ? child.attrs.linkHref : undefined;
      if (mark || atomHref !== undefined) {
        const href = mark ? String(mark.attrs.href ?? '') : String(atomHref);
        if (link && link.value === href && link.to === at) {
          link.to = at + child.nodeSize;
          link.context = contextAround(text, linkStart, textAt + length);
        } else {
          linkStart = textAt;
          link = { kind: 'link', value: href, fragment: null, from: at, to: at + child.nodeSize, block: top, context: contextAround(text, textAt, textAt + length) };
          mentions.push(link);
        }
      } else {
        link = null;
        if (child.type.name === 'rawInline' && child.attrs.kind === 'wikilink') {
          mentions.push({ kind: 'wiki', value: String(child.attrs.source ?? ''), fragment: null, from: at, to: at + child.nodeSize, block: top, context: contextAround(text, textAt, textAt + length) });
        }
      }
      textAt += length;
    });
  };
  topLevel.forEach(({ node, pos }, index) => {
    if (node.type.name === 'codeBlock' || node.type.name === 'rawBlock') return;
    if (node.isTextblock) {
      scanBlock(node, pos, index);
      return;
    }
    node.descendants((child, childPos) => {
      if (child.type.name === 'codeBlock' || child.type.name === 'rawBlock') return false;
      if (child.isTextblock) {
        scanBlock(child, pos + 1 + childPos, index);
        return false;
      }
      return true;
    });
  });
  mentions.sort((a, b) => a.from - b.from);
  return { definitions, mentions };
}

/** Child node at a path of child indices, with its document position. */
export function nodeAtPath(doc: PmNode, path: number[]): { node: PmNode; pos: number } | null {
  let node = doc;
  let start = 0;
  let pos = 0;
  for (const index of path) {
    if (index >= node.childCount) return null;
    pos = start;
    for (let i = 0; i < index; i++) pos += node.child(i).nodeSize;
    node = node.child(index);
    start = pos + 1;
  }
  return path.length ? { node, pos } : null;
}

// ---------- project index ----------

export interface IndexedDoc {
  path: string;
  scan: DocScan;
}

export interface DefinitionRef {
  path: string;
  definition: RefDefinition;
}

/** All definitions of a project by identifier. */
export class DefinitionIndex {
  readonly byId = new Map<string, DefinitionRef[]>();

  constructor(docs: Iterable<IndexedDoc>) {
    for (const doc of docs) {
      for (const definition of doc.scan.definitions) {
        const list = this.byId.get(definition.id);
        const ref = { path: doc.path, definition };
        if (list) list.push(ref);
        else this.byId.set(definition.id, [ref]);
      }
    }
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  /**
   * Definitions of `id`, preferred first: one in the current document, then heading
   * definitions, then by path and position.
   */
  lookup(id: string, currentPath: string | null): DefinitionRef[] {
    const list = this.byId.get(id);
    if (!list) return [];
    const rank = (ref: DefinitionRef) => (ref.path === currentPath ? 0 : 2) + (ref.definition.kind === 'heading' ? 0 : 1);
    return [...list].sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.definition.pos - b.definition.pos);
  }
}

function dirOf(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? '' : path.slice(0, index);
}

function normalize(path: string): string | null {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join('/');
}

/**
 * Document a file-name mention refers to: the path relative to the mentioning document,
 * the path from the docs root, or a document whose path ends with the mention (or the
 * mention with the path, e.g. `docs/05-technik.md` for `05-technik.md`); among several, the
 * one in the mentioning document's folder, then the shortest path. `caseInsensitive` (the
 * docs root is on a case-insensitive file system, see `ProjectInfo.caseInsensitive`): names
 * match regardless of case, as the file system resolves them.
 */
export function resolveFileMention(mention: string, fromPath: string, paths: ReadonlySet<string>, options: { caseInsensitive?: boolean } = {}): string | null {
  const fold = options.caseInsensitive ? (value: string) => value.toLowerCase() : (value: string) => value;
  let byKey: Map<string, string> | null = null;
  const lookup = (value: string): string | null => {
    if (!options.caseInsensitive) return paths.has(value) ? value : null;
    if (!byKey) {
      byKey = new Map();
      for (const path of paths) if (!byKey.has(fold(path))) byKey.set(fold(path), path);
    }
    return byKey.get(fold(value)) ?? null;
  };
  const dir = dirOf(fromPath);
  const relative = normalize(dir ? `${dir}/${mention}` : mention);
  const exact = relative !== null ? lookup(relative) : null;
  if (exact !== null) return exact;
  const plain = mention.replace(/^(?:\.\.?\/)+/, '');
  const fromRoot = lookup(plain);
  if (fromRoot !== null) return fromRoot;
  const key = fold(plain);
  let best: string | null = null;
  const score = (path: string) => (fold(dirOf(path)) === fold(dir) ? 0 : 1000) + path.length;
  for (const path of paths) {
    const folded = fold(path);
    if (!(key.endsWith('/' + folded) || folded.endsWith('/' + key))) continue;
    if (best === null || score(path) < score(best)) best = path;
  }
  return best;
}
