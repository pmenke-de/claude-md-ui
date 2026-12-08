import { Node as PmNode } from '@tiptap/pm/model';
import type { ActivityItem, ActivityResponse, Anchor, Author, SearchHit, SearchResponse } from '../shared/api.ts';
import { headingPath } from '../shared/anchors.ts';
import { getEditorSchema } from '../shared/extensions.ts';
import { parseMarkdownWithLines } from '../shared/markdown.ts';
import { matchedTerms, plainLine, searchTerms, snippetAround, termMatches } from '../shared/plaintext.ts';
import { type Db, ftsQuery } from './db.ts';
import { type DocRow, type DocStore, REV_COLUMNS, type RevRow } from './store.ts';
import { type MessageRow, toMessage } from './threads.ts';
import { badRequest, readFileOrNull } from './util.ts';

const SNIPPET_MAX = 160;

interface PlainLines {
  /** Plain text per source line (index = line - 1). */
  plain: string[];
  /** Heading path per source line. */
  heading: (line: number) => string[];
}

/**
 * Plain text of every source line: Markdown stripped, except inside code blocks (kept as
 * written, fences dropped). Heading paths come from the parsed top-level blocks.
 */
function plainLines(source: string): PlainLines {
  const lines = source.split('\n');
  const { doc, blockLines } = parseMarkdownWithLines(source);
  let pm: PmNode | null = null;
  try {
    pm = PmNode.fromJSON(getEditorSchema(), doc);
  } catch {
    pm = null;
  }
  const blockPos: number[] = [];
  const codeBlocks: [number, number][] = [];
  pm?.forEach((node, offset, index) => {
    blockPos[index] = offset;
    if (node.type.name === 'codeBlock') codeBlocks.push([blockLines[index], blockLines[index + 1] ?? lines.length + 1]);
  });
  const inCode = (line: number) => codeBlocks.some(([from, to]) => line >= from && line < to);
  const plain = lines.map((line, index) => {
    if (!inCode(index + 1)) return plainLine(line);
    return /^\s*(```|~~~)/.test(line) ? '' : line.trim();
  });
  const heading = (line: number) => {
    if (!pm) return [];
    let block = -1;
    for (let i = 0; i < blockLines.length && blockLines[i] <= line; i++) block = i;
    return block === -1 ? [] : headingPath(pm, blockPos[block] + 1);
  };
  return { plain, heading };
}

function docHit(doc: DocRow, source: string, terms: string[]): SearchHit {
  const { plain, heading } = plainLines(source);
  const score = plain.map((line) => (line ? matchedTerms(line, terms) : 0));
  const best = Math.max(0, ...score);
  let index = best > 0 ? score.findIndex((value) => value === best) : -1;
  let text = index === -1 ? '' : plain[index];
  if (index === -1) {
    // Only in link targets or other syntax: show the line anyway.
    const raw = source.split('\n');
    index = raw.findIndex((line) => matchedTerms(line, terms) > 0);
    text = index === -1 ? (doc.title ?? '') : plain[index] || raw[index].trim();
  }
  const { snippet, matches } = snippetAround(text, termMatches(text, terms), SNIPPET_MAX);
  const line = index + 1 || 1;
  return { type: 'doc', docId: doc.id, path: doc.path!, title: doc.title, snippet, line, heading: index === -1 ? [] : heading(line), matches };
}

/** Plain text of a message body on one line. */
function plainBody(body: string): string {
  let fence = false;
  return body
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fence = !fence;
        return '';
      }
      return fence ? line.trim() : plainLine(line);
    })
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Full-text search over documents and messages (case-insensitive, accents ignored, last term
 * as prefix). Snippets are plain text with the matched ranges.
 */
export function search(db: Db, docs: DocStore, q: string): SearchResponse {
  const query = ftsQuery(q);
  if (!query) return { hits: [] };
  const terms = searchTerms(q);
  const hits: SearchHit[] = [];
  const docRows = db.all<{ id: number; path: string }>('SELECT rowid AS id, path FROM docs_fts WHERE docs_fts MATCH ? ORDER BY rank LIMIT 30', query);
  for (const row of docRows) {
    const doc = docs.getDoc(row.id);
    if (!doc || !doc.path) continue;
    hits.push(docHit(doc, readFileOrNull(docs.abs(doc.path)) ?? doc.content, terms));
  }
  const messageRows = db.all<{ id: number; thread_id: number; author: Author; created_at: string; doc_id: number | null; path: string | null; body: string }>(
    `SELECT m.id, m.thread_id, m.author, m.created_at, m.body, t.doc_id, coalesce(d.path, d.last_path) AS path
     FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid JOIN threads t ON t.id = m.thread_id LEFT JOIN docs d ON d.id = t.doc_id
     WHERE messages_fts MATCH ? ORDER BY rank LIMIT 50`,
    query,
  );
  for (const row of messageRows) {
    const text = plainBody(row.body);
    const { snippet, matches } = snippetAround(text, termMatches(text, terms), SNIPPET_MAX);
    hits.push({
      type: 'message',
      threadId: row.thread_id,
      messageId: row.id,
      docId: row.doc_id,
      path: row.path,
      author: row.author,
      snippet,
      createdAt: row.created_at,
      matches,
    });
  }
  return { hits };
}

interface ActivityCursor {
  at: string;
  type: string;
  id: number;
}

/**
 * Items are ordered by (at, type, id) descending; the cursor `<at>|<type>|<id>` is the last
 * item of a page. A plain timestamp means "strictly older than it" (type '' sorts below all).
 */
function parseCursor(before: string | null): ActivityCursor {
  if (!before) return { at: '9999-12-31T23:59:59.999Z', type: '', id: 0 };
  const [at, type = '', id = '0'] = before.split('|');
  const n = Number(id);
  if (Number.isNaN(Date.parse(at)) || !Number.isInteger(n) || (type !== '' && type !== 'revision' && type !== 'message')) {
    throw badRequest('before must be a cursor from nextBefore or an ISO timestamp');
  }
  return { at, type, id: n };
}

/** SQL condition (with params) for rows of `type` that come after the cursor. */
function afterCursor(cursor: ActivityCursor, type: 'revision' | 'message', atColumn: string, idColumn: string): [string, (string | number)[]] {
  if (cursor.type > type) return [`${atColumn} <= ?`, [cursor.at]];
  if (cursor.type === type) return [`(${atColumn} < ? OR (${atColumn} = ? AND ${idColumn} < ?))`, [cursor.at, cursor.at, cursor.id]];
  return [`${atColumn} < ?`, [cursor.at]];
}

const itemId = (item: ActivityItem) => (item.type === 'revision' ? item.revision.id : item.message.id);

function compareItems(a: ActivityItem, b: ActivityItem): number {
  if (a.at !== b.at) return a.at < b.at ? 1 : -1;
  if (a.type !== b.type) return a.type < b.type ? 1 : -1;
  return itemId(b) - itemId(a);
}

/** Revisions and messages interleaved, newest first. */
export function activity(db: Db, docs: DocStore, before: string | null, limitInput: number | null): ActivityResponse {
  const limit = Math.max(1, Math.min(200, limitInput ?? 50));
  const cursor = parseCursor(before);
  const [revWhere, revParams] = afterCursor(cursor, 'revision', 'r.updated_at', 'r.id');
  const [msgWhere, msgParams] = afterCursor(cursor, 'message', 'm.created_at', 'm.id');
  const revisions = db.all<RevRow & { path: string }>(
    `SELECT ${REV_COLUMNS}
     FROM revisions r JOIN docs d ON d.id = r.doc_id WHERE ${revWhere} ORDER BY r.updated_at DESC, r.id DESC LIMIT ?`,
    ...revParams,
    limit + 1,
  );
  const messages = db.all<MessageRow & { doc_id: number | null; path: string | null; anchor: string | null }>(
    `SELECT m.*, t.doc_id, coalesce(d.path, d.last_path) AS path, t.anchor FROM messages m JOIN threads t ON t.id = m.thread_id
     LEFT JOIN docs d ON d.id = t.doc_id WHERE ${msgWhere} ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
    ...msgParams,
    limit + 1,
  );
  const items: ActivityItem[] = [
    ...revisions.map((row): ActivityItem => ({ type: 'revision', at: row.updated_at, revision: docs.revisionInfo(row) })),
    ...messages.map(
      (row): ActivityItem => ({
        type: 'message',
        at: row.created_at,
        message: toMessage(row),
        threadId: row.thread_id,
        docId: row.doc_id,
        path: row.path,
        quote: row.anchor ? (JSON.parse(row.anchor) as Anchor).quote : null,
      }),
    ),
  ].sort(compareItems);
  const more = items.length > limit;
  const page = items.slice(0, limit);
  const last = page[page.length - 1];
  return { items: page, nextBefore: more ? `${last.at}|${last.type}|${itemId(last)}` : null };
}
