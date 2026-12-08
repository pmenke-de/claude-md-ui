import fs from 'node:fs';
import path from 'node:path';
import { type FSWatcher, watch } from 'chokidar';
import * as Y from 'yjs';
import type {
  Author,
  CapturedLink,
  DirResponse,
  DocInfo,
  RenameDirResponse,
  RenameDocResponse,
  RelinkSkipped,
  MarkdownResponse,
  RevisionDetail,
  RevisionInfo,
  RevisionKind,
  RevisionListResponse,
  TrashedDoc,
  TreeResponse,
} from '../shared/api.ts';
import { headings } from '../shared/anchors.ts';
import { lineStats } from '../shared/blockdiff.ts';
import { canonicalize, MarkdownLimitError, parseMarkdown, serializeMarkdown } from '../shared/markdown.ts';
import { mergeMarkdown } from '../shared/merge.ts';
import { decodeHrefPath, rewriteLinks, splitRelativeHref } from '../shared/relink.ts';
import { applyMarkdownToYDoc, markdownToPmNode, yDocToMarkdown } from '../shared/ydoc.ts';
import type { Db } from './db.ts';
import type { EventHub } from './events.ts';
import type { Timings } from './options.ts';
import {
  ApiFailure,
  conflict,
  invalidPath,
  isIgnoredSegment,
  KeyedLock,
  normalizeRelPath,
  notFound,
  nowIso,
  readFileOrNull,
  resolveInside,
  sha256,
  toPosix,
  writeFileAtomic,
} from './util.ts';

export interface DocRow {
  id: number;
  path: string | null;
  last_path: string;
  title: string | null;
  content: string;
  file_hash: string | null;
  ystate: Uint8Array | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  trash_path: string | null;
  user_seen_rev: number | null;
  claude_reported_rev: number | null;
  announced_from_rev: number | null;
  announced_to_rev: number | null;
  /**
   * Revision holding user edits that are not in the file yet (stored while the file could not be
   * read or parsed); `content` is then the base they were made on. Null when there are none.
   */
  pending_rev: number | null;
}

export interface RevRow {
  id: number;
  doc_id: number;
  author: Author;
  kind: RevisionKind;
  created_at: string;
  updated_at: string;
  content: string;
  added: number;
  removed: number;
  from_path: string | null;
  to_path: string | null;
  reverted_to: number | null;
  conflicts: number | null;
  open: number;
}

export const REV_COLUMNS =
  'r.id, r.doc_id, r.author, r.kind, r.created_at, r.updated_at, r.added, r.removed, r.from_path, r.to_path, r.reverted_to, r.conflicts, coalesce(d.path, d.last_path) AS path';

export interface RecordOptions {
  fromPath?: string;
  toPath?: string;
  revertedTo?: number;
  /** Number of merge conflicts resolved by keeping both versions (external change merged with unsaved edits). */
  conflicts?: number;
  /** Never coalesce into the open user revision, and do not leave this one open. */
  standalone?: boolean;
}

/** Transaction origin for server-side changes to a loaded document: no Hocuspocus store. */
const EXTERNAL_ORIGIN = { source: 'local', skipStoreHooks: true, context: { external: true } };

/** A completed rename/move, docs-relative: a single file, or a folder with everything below it. */
export interface Move {
  from: string;
  to: string;
  dir: boolean;
}

/**
 * Lower-cases a path for comparisons on a case-insensitive file system. Characters whose
 * lower case has a different length are kept, so offsets stay valid.
 */
export function foldCase(value: string): string {
  let out = '';
  for (const char of value) {
    const lower = char.toLowerCase();
    out += lower.length === char.length ? lower : char;
  }
  return out;
}

/** Path after the move of something that was at `rel` before it; `ci`: compare case-insensitively. */
function mapMoved(move: Move, rel: string, ci = false): string {
  const key = ci ? foldCase(rel) : rel;
  const from = ci ? foldCase(move.from) : move.from;
  if (key === from) return move.to;
  if (move.dir && key.startsWith(`${from}/`)) return move.to + rel.slice(move.from.length);
  return rel;
}

/** Path before the move of something that is at `rel` now. */
function unmapMoved(move: Move, rel: string, ci = false): string {
  return mapMoved({ from: move.to, to: move.from, dir: move.dir }, rel, ci);
}

/**
 * Whether file names in `dir` are case-insensitive: the same directory is reached with the
 * case of a path segment flipped (no files are written).
 */
export function detectCaseInsensitive(dir: string): boolean {
  let real: string;
  try {
    real = fs.realpathSync.native(dir);
  } catch {
    return false;
  }
  const swap = (text: string) => [...text].map((char) => (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase())).join('');
  for (let current = real; path.dirname(current) !== current; current = path.dirname(current)) {
    const name = path.basename(current);
    if (swap(name) === name) continue;
    const flipped = path.join(path.dirname(current), swap(name));
    try {
      const a = fs.statSync(current);
      const b = fs.statSync(flipped);
      return a.dev === b.dev && a.ino === b.ino;
    } catch {
      return false;
    }
  }
  return false;
}

/** Same file system object (a case-only rename on a case-insensitive file system names the source itself). */
function sameFile(a: string, b: string): boolean {
  try {
    const first = fs.statSync(a);
    const second = fs.statSync(b);
    return first.dev === second.dev && first.ino === second.ino;
  } catch {
    return false;
  }
}

/**
 * A delete + create is taken for a rename only if the content is at least this long (non-white
 * characters): short or empty files are too often unrelated files that happen to be equal.
 */
export const RENAME_MIN_CONTENT = 40;

/** `DocInfo.error` of a document whose file is gone while it holds edits not yet written to it. */
export const MISSING_WITH_EDITS = 'file missing; edits made while it could not be read are kept until the file is back';

/** The optional rename-response fields for a {@link RelinkResult}. */
function relinkFields(result: RelinkResult): Pick<RenameDocResponse, 'relinked' | 'relinkSkipped' | 'capturedLinks'> {
  return {
    relinked: result.relinked,
    ...(result.skipped.length ? { relinkSkipped: result.skipped } : {}),
    ...(result.captured.length ? { capturedLinks: result.captured } : {}),
  };
}

function substantial(content: string): boolean {
  return content.replace(/\s+/g, '').length >= RENAME_MIN_CONTENT;
}

/** Outcome of link rewriting after a move (see {@link DocStore.relink}). */
export interface RelinkResult {
  relinked: DocInfo[];
  skipped: RelinkSkipped[];
  captured: CapturedLink[];
}

interface RelinkOutcome {
  changed: boolean;
  skipped?: string;
  captured: CapturedLink[];
}

interface PendingDelete {
  id: number;
  hash: string | null;
  content: string;
  timer: NodeJS.Timeout;
}

export interface DocStoreOptions {
  db: Db;
  docsRoot: string;
  dataDir: string;
  events: EventHub;
  timings: Timings;
  log: (line: string) => void;
}

function extractTitle(content: string): string | null {
  try {
    return headings(markdownToPmNode(content)).find((heading) => heading.level === 1)?.text || null;
  } catch {
    return null;
  }
}

/**
 * Documents on disk and in the database: scanning, file watching, history, and the
 * persistence side of the collaboration (load/store of Y.Docs, external changes).
 */
export class DocStore {
  readonly db: Db;
  readonly docsRoot: string;
  readonly dataDir: string;
  readonly events: EventHub;
  readonly timings: Timings;
  readonly lock = new KeyedLock();
  /** Y.Docs currently loaded by Hocuspocus, by doc id. */
  readonly live = new Map<number, Y.Doc>();
  /** Closes all collaboration connections of a document (set by the server). */
  closeConnections: (docId: number) => void = () => {};
  private readonly log: (line: string) => void;
  private watcher: FSWatcher | null = null;
  private readonly watchTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingDeletes = new Map<number, PendingDelete>();
  private closed = false;
  /** Loaded Y.Docs that received an update from a client since their last store. */
  private readonly clientUpdated = new WeakSet<Y.Doc>();
  /** Files that cannot be read or parsed (path → reason), logged once per reason. */
  private readonly unavailable = new Map<string, string>();
  /** Documents whose file disappeared together with another one of the same content: never paired with a new file. */
  private readonly noRename = new Set<number>();
  /** Hash of the unparseable file of a document (by id), to follow it through a move on disk. */
  private readonly brokenHashes = new Map<number, string>();
  /** The docs root is on a case-insensitive file system (paths are compared with {@link foldCase}). */
  readonly caseInsensitive: boolean;

  constructor(options: DocStoreOptions) {
    this.db = options.db;
    this.docsRoot = options.docsRoot;
    this.dataDir = options.dataDir;
    this.events = options.events;
    this.timings = options.timings;
    this.log = options.log;
    this.caseInsensitive = detectCaseInsensitive(this.docsRoot);
  }

  // ---------------------------------------------------------------- queries

  getDoc(id: number): DocRow | undefined {
    return this.db.get<DocRow>('SELECT * FROM docs WHERE id = ?', id);
  }

  getDocByPath(rel: string): DocRow | undefined {
    return this.db.get<DocRow>('SELECT * FROM docs WHERE path = ?', rel);
  }

  requireDoc(id: number, allowDeleted = false): DocRow {
    const row = this.getDoc(id);
    if (!row || (!allowDeleted && row.deleted_at)) throw notFound(`document ${id}`);
    return row;
  }

  abs(rel: string): string {
    return resolveInside(this.docsRoot, rel);
  }

  /** Path equality as the file system sees it. */
  samePath(a: string, b: string): boolean {
    return this.caseInsensitive ? foldCase(a) === foldCase(b) : a === b;
  }

  /**
   * The file's content if it exists under exactly this name. On a case-insensitive file system
   * `bar.md` also opens `Bar.md`; rename and delete detection go by the exact name.
   */
  private readExact(rel: string): string | null {
    const raw = readFileOrNull(this.abs(rel));
    if (raw === null || !this.caseInsensitive) return raw;
    let dir = this.docsRoot;
    for (const segment of rel.split('/')) {
      let names: string[];
      try {
        names = fs.readdirSync(dir).map((name) => name.normalize('NFC'));
      } catch {
        return null;
      }
      if (!names.includes(segment.normalize('NFC'))) return null;
      dir = path.join(dir, segment);
    }
    return raw;
  }

  docInfos(where = 'd.deleted_at IS NULL', ...params: (string | number)[]): DocInfo[] {
    const rows = this.db.all<{
      id: number;
      path: string;
      title: string | null;
      updated_at: string;
      user_seen_rev: number | null;
      head_rev: number | null;
      unseen: number;
      open_threads: number;
      unread: number;
    }>(
      `SELECT d.id, coalesce(d.path, d.last_path) AS path, d.title, d.updated_at, d.user_seen_rev,
        (SELECT max(id) FROM revisions r WHERE r.doc_id = d.id) AS head_rev,
        EXISTS (SELECT 1 FROM revisions r WHERE r.doc_id = d.id AND r.author = 'claude' AND r.kind <> 'baseline' AND r.id > coalesce(d.user_seen_rev, 0)) AS unseen,
        (SELECT count(*) FROM threads t WHERE t.doc_id = d.id AND (t.status = 'open' OR EXISTS (
          SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.author = 'claude' AND m.read_at IS NULL))) AS open_threads,
        (SELECT count(*) FROM messages m JOIN threads t ON t.id = m.thread_id
          WHERE t.doc_id = d.id AND m.author = 'claude' AND m.read_at IS NULL) AS unread
       FROM docs d WHERE ${where} ORDER BY path`,
      ...params,
    );
    return rows.map((row) => ({
      id: row.id,
      path: row.path,
      title: row.title,
      updatedAt: row.updated_at,
      headRev: row.head_rev,
      userSeenRev: row.user_seen_rev,
      unseenClaudeChanges: Boolean(row.unseen),
      openThreads: Number(row.open_threads),
      unreadClaudeMessages: Number(row.unread),
      ...(this.unavailable.has(row.path) ? { error: this.unavailable.get(row.path) } : {}),
    }));
  }

  docInfo(id: number): DocInfo {
    const [info] = this.docInfos('d.id = ?', id);
    if (!info) throw notFound(`document ${id}`);
    return info;
  }

  tree(): TreeResponse {
    const trash = this.db
      .all<{ id: number; last_path: string; deleted_at: string }>(
        'SELECT id, last_path, deleted_at FROM docs WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC',
      )
      .map((row): TrashedDoc => ({ id: row.id, path: row.last_path, deletedAt: row.deleted_at }));
    return { docs: this.docInfos(), dirs: this.listDirs(), trash };
  }

  listDirs(): string[] {
    const dirs: string[] = [];
    const walk = (abs: string, rel: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || isIgnoredSegment(entry.name)) continue;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        dirs.push(childRel);
        walk(path.join(abs, entry.name), childRel);
      }
    };
    walk(this.docsRoot, '');
    return dirs.sort();
  }

  listMarkdownFiles(): string[] {
    const files: string[] = [];
    const walk = (abs: string, rel: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (isIgnoredSegment(entry.name)) continue;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(path.join(abs, entry.name), childRel);
        else if (entry.isFile() && entry.name.endsWith('.md')) files.push(childRel);
      }
    };
    walk(this.docsRoot, '');
    return files.sort();
  }

  revisionInfo(row: Omit<RevRow, 'content' | 'open'> & { path: string }): RevisionInfo {
    const info: RevisionInfo = {
      id: row.id,
      docId: row.doc_id,
      path: row.path,
      author: row.author,
      kind: row.kind,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      added: row.added,
      removed: row.removed,
    };
    if (row.kind === 'rename') {
      info.fromPath = row.from_path ?? undefined;
      info.toPath = row.to_path ?? undefined;
    }
    if (row.kind === 'revert' && row.reverted_to !== null) info.revertedTo = row.reverted_to;
    if (row.conflicts) info.conflicts = row.conflicts;
    return info;
  }

  getRevisionInfo(id: number): RevisionInfo | null {
    const row = this.db.get<RevRow & { path: string }>(`SELECT ${REV_COLUMNS} FROM revisions r JOIN docs d ON d.id = r.doc_id WHERE r.id = ?`, id);
    return row ? this.revisionInfo(row) : null;
  }

  listRevisions(options: { docId?: number; before?: number | null; limit?: number }): RevisionListResponse {
    const limit = Math.max(1, Math.min(500, options.limit ?? 50));
    const before = options.before ?? Number.MAX_SAFE_INTEGER;
    const rows =
      options.docId === undefined
        ? this.db.all<RevRow & { path: string }>(
            `SELECT ${REV_COLUMNS} FROM revisions r JOIN docs d ON d.id = r.doc_id WHERE r.id < ? ORDER BY r.id DESC LIMIT ?`,
            before,
            limit + 1,
          )
        : this.db.all<RevRow & { path: string }>(
            `SELECT ${REV_COLUMNS} FROM revisions r JOIN docs d ON d.id = r.doc_id WHERE r.doc_id = ? AND r.id < ? ORDER BY r.id DESC LIMIT ?`,
            options.docId,
            before,
            limit + 1,
          );
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    return { revisions: page.map((row) => this.revisionInfo(row)), nextBefore: more ? page[page.length - 1].id : null };
  }

  getRevision(id: number): (RevRow & { path: string }) | undefined {
    return this.db.get<RevRow & { path: string }>(
      `SELECT r.*, coalesce(d.path, d.last_path) AS path FROM revisions r JOIN docs d ON d.id = r.doc_id WHERE r.id = ?`,
      id,
    );
  }

  previousRevision(rev: { id: number; doc_id: number }): RevRow | undefined {
    return this.db.get<RevRow>('SELECT * FROM revisions WHERE doc_id = ? AND id < ? ORDER BY id DESC LIMIT 1', rev.doc_id, rev.id);
  }

  revisionDetail(id: number): RevisionDetail {
    const row = this.getRevision(id);
    if (!row) throw notFound(`revision ${id}`);
    const previous = this.previousRevision(row);
    return {
      ...this.revisionInfo(row),
      content: row.content,
      previousContent: previous?.content ?? '',
      previousRev: previous?.id ?? null,
    };
  }

  headRevision(docId: number): RevRow | undefined {
    return this.db.get<RevRow>('SELECT * FROM revisions WHERE doc_id = ? ORDER BY id DESC LIMIT 1', docId);
  }

  /** Content of a revision, '' for null. */
  revisionContent(revId: number | null): string {
    if (revId === null) return '';
    return this.db.get<{ content: string }>('SELECT content FROM revisions WHERE id = ?', revId)?.content ?? '';
  }

  markdown(id: number, rev?: number): MarkdownResponse {
    const row = this.requireDoc(id, true);
    if (rev !== undefined) {
      const revision = this.getRevision(rev);
      if (!revision || revision.doc_id !== id) throw notFound(`revision ${rev}`);
      return { docId: id, rev, markdown: revision.content };
    }
    const live = this.live.get(id);
    const markdown = live ? yDocToMarkdown(live) : this.docText(row);
    return { docId: id, rev: this.headRevision(id)?.id ?? null, markdown };
  }

  markSeen(id: number, revId: number): DocInfo {
    const row = this.requireDoc(id, true);
    const head = this.headRevision(id)?.id ?? 0;
    const target = Math.min(Math.max(row.user_seen_rev ?? 0, revId), head);
    this.db.run('UPDATE docs SET user_seen_rev = ? WHERE id = ?', target, id);
    this.events.tree();
    return this.docInfo(id);
  }

  /** Documents (also trashed ones) with user revisions Claude has not been told about. */
  unreportedDocs(): DocRow[] {
    return this.db.all<DocRow>(
      `SELECT d.* FROM docs d WHERE EXISTS (SELECT 1 FROM revisions r WHERE r.doc_id = d.id AND r.author = 'user' AND r.id > coalesce(d.claude_reported_rev, 0))
       ORDER BY coalesce(d.path, d.last_path)`,
    );
  }

  countUnreportedDocs(): number {
    return Number(
      this.db.get<{ n: number }>(
        `SELECT count(*) AS n FROM docs d WHERE EXISTS (SELECT 1 FROM revisions r WHERE r.doc_id = d.id AND r.author = 'user' AND r.id > coalesce(d.claude_reported_rev, 0))`,
      )?.n ?? 0,
    );
  }

  // ---------------------------------------------------------------- history

  /**
   * Records a revision. Consecutive user edits are coalesced into the open user revision
   * of the document; any other revision closes it. An edit that does not change the
   * content is not recorded. Returns the revision id, or null if nothing was recorded.
   */
  record(docId: number, author: Author, kind: RevisionKind, content: string, extra: RecordOptions = {}): number | null {
    const now = nowIso();
    const previous = this.headRevision(docId);
    if (kind === 'edit' && previous && previous.content === content) return null;
    let id: number;
    if (
      author === 'user' &&
      kind === 'edit' &&
      !extra.standalone &&
      previous &&
      previous.author === 'user' &&
      previous.kind === 'edit' &&
      previous.open &&
      Date.now() - Date.parse(previous.updated_at) < this.timings.userRevisionIdleMs
    ) {
      const before = this.previousRevision(previous)?.content ?? '';
      const stats = lineStats(before, content);
      this.db.run('UPDATE revisions SET content = ?, updated_at = ?, added = ?, removed = ? WHERE id = ?', content, now, stats.added, stats.removed, previous.id);
      id = previous.id;
    } else {
      const stats = lineStats(previous?.content ?? '', content);
      this.db.transaction(() => {
        this.db.run('UPDATE revisions SET open = 0 WHERE doc_id = ? AND open = 1', docId);
        id = this.db.run(
          `INSERT INTO revisions (doc_id, author, kind, created_at, updated_at, content, added, removed, from_path, to_path, reverted_to, conflicts, open)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          docId,
          author,
          kind,
          now,
          now,
          content,
          stats.added,
          stats.removed,
          extra.fromPath ?? null,
          extra.toPath ?? null,
          extra.revertedTo ?? null,
          extra.conflicts ?? null,
          author === 'user' && kind === 'edit' && !extra.standalone ? 1 : 0,
        ).lastInsertRowid;
        if (author === 'claude') {
          // Claude knows its own changes: move the marker along unless user changes are still unreported.
          this.db.run(
            `UPDATE docs SET claude_reported_rev = ? WHERE id = ? AND NOT EXISTS (
               SELECT 1 FROM revisions r WHERE r.doc_id = ? AND r.author = 'user' AND r.id > coalesce(docs.claude_reported_rev, 0))`,
            id,
            docId,
            docId,
          );
        }
      });
    }
    const info = this.getRevisionInfo(id!);
    if (info) this.events.revision(info);
    return id!;
  }

  /** Closes the open user revisions (all documents). */
  closeUserRevisions(): void {
    this.db.run('UPDATE revisions SET open = 0 WHERE open = 1');
  }

  // ---------------------------------------------------------------- content

  /** Sets the content in sync with the file; pending edits are part of it from now on. */
  private setContent(id: number, content: string, fileHash: string | null): void {
    const row = this.getDoc(id);
    const now = nowIso();
    this.db.run(
      'UPDATE docs SET content = ?, title = ?, file_hash = ?, updated_at = ?, pending_rev = NULL WHERE id = ?',
      content,
      extractTitle(content),
      fileHash,
      now,
      id,
    );
    if (row?.path) this.indexDoc(id, row.path, content);
    this.events.tree();
  }

  private indexDoc(id: number, rel: string | null, content: string): void {
    this.db.run('DELETE FROM docs_fts WHERE rowid = ?', id);
    if (rel !== null) this.db.run('INSERT INTO docs_fts (rowid, path, content) VALUES (?, ?, ?)', id, rel, content);
  }

  private saveYState(id: number, ydoc: Y.Doc): void {
    this.db.run('UPDATE docs SET ystate = ? WHERE id = ?', Y.encodeStateAsUpdate(ydoc), id);
  }

  /** Brings the stored Y state of an unloaded document to `content`, keeping anchors valid. */
  private patchStoredYState(row: DocRow, content: string): void {
    if (!row.ystate) return;
    const ydoc = new Y.Doc();
    try {
      Y.applyUpdate(ydoc, row.ystate);
      if (applyMarkdownToYDoc(ydoc, content)) this.saveYState(row.id, ydoc);
    } finally {
      ydoc.destroy();
    }
  }

  /** The document's Y.Doc for reading anchors: the loaded one, else one built from the stored state. */
  withYDoc<T>(id: number, fn: (ydoc: Y.Doc | null) => T): T {
    const live = this.live.get(id);
    if (live) return fn(live);
    const row = this.getDoc(id);
    if (!row?.ystate) return fn(null);
    const ydoc = new Y.Doc();
    try {
      Y.applyUpdate(ydoc, row.ystate);
      applyMarkdownToYDoc(ydoc, this.docText(row));
      return fn(ydoc);
    } finally {
      ydoc.destroy();
    }
  }

  /** User edits not written to the file yet (see {@link DocRow.pending_rev}), or null. */
  pendingEdits(row: DocRow): string | null {
    return row.pending_rev === null ? null : this.revisionContent(row.pending_rev);
  }

  /** The document as the user sees it: pending edits if there are any, else the synced content. */
  docText(row: DocRow): string {
    return this.pendingEdits(row) ?? row.content;
  }

  private setPending(id: number, revId: number | null): void {
    this.db.run('UPDATE docs SET pending_rev = ? WHERE id = ?', revId, id);
  }

  /**
   * Reconciles the database with the file on disk (call with the document's lock held).
   * A semantic change is applied to the loaded Y.Doc (merged with unsaved browser edits or
   * with pending edits) and recorded as a `claude` revision. Returns whether the content
   * changed. Throws if the file cannot be parsed, or if it is gone while edits are pending.
   */
  private syncFromDisk(row: DocRow, ydoc: Y.Doc | null): boolean {
    if (!row.path || row.deleted_at) return false;
    const pending = row.pending_rev !== null;
    const file = this.abs(row.path);
    const raw = readFileOrNull(file);
    if (raw === null) {
      if (pending) throw new Error(MISSING_WITH_EDITS);
      return false;
    }
    const hash = sha256(raw);
    if (hash === row.file_hash && !pending) return false;
    let theirs: string;
    try {
      theirs = canonicalize(raw);
    } catch (error) {
      this.brokenHashes.set(row.id, hash);
      throw error;
    }
    this.brokenHashes.delete(row.id);
    const base = row.content;
    // A loaded Y.Doc with pending edits is where they were typed: its content includes them.
    let ours: string | null;
    if (ydoc) ours = pending ? differing(yDocToMarkdown(ydoc), base) : this.unsavedEdits(ydoc, base);
    else ours = pending ? differing(this.pendingEdits(row)!, base) : null;
    if (theirs === base && (!pending || ours === null)) {
      this.db.run('UPDATE docs SET file_hash = ?, pending_rev = NULL WHERE id = ?', hash, row.id);
      return false;
    }
    if (theirs === base) {
      // Nothing changed on disk since the edits were made: they are the new content.
      if (ydoc) {
        this.clientUpdated.delete(ydoc);
        this.record(row.id, 'user', 'edit', ours!);
      }
      writeFileAtomic(file, ours!);
      this.setContent(row.id, ours!, sha256(ours!));
      if (ydoc) this.saveYState(row.id, ydoc);
      else this.patchStoredYState(row, ours!);
      this.log(`stored edits written: ${row.path}`);
      return true;
    }
    let merged = theirs;
    let conflicts = 0;
    if (ours !== null) {
      if (ydoc) {
        this.clientUpdated.delete(ydoc);
        this.record(row.id, 'user', 'edit', ours);
      }
      const result = mergeMarkdown(base, ours, theirs);
      merged = result.merged;
      conflicts = result.conflicts.length;
    }
    if (ydoc) applyMarkdownToYDoc(ydoc, merged, EXTERNAL_ORIGIN);
    let fileHash = hash;
    if (ours !== null && merged !== theirs) {
      writeFileAtomic(file, merged);
      fileHash = sha256(merged);
    }
    this.setContent(row.id, merged, fileHash);
    this.record(row.id, 'claude', 'edit', merged, conflicts ? { conflicts } : {});
    if (ydoc) this.saveYState(row.id, ydoc);
    else this.patchStoredYState(row, merged);
    this.log(`external change: ${row.path}${ours !== null ? ` (merged with ${pending ? 'pending' : 'unsaved'} edits)` : ''}`);
    if (conflicts) this.log(`merge with ${conflicts} conflict${conflicts === 1 ? '' : 's'}: ${row.path} (both versions kept)`);
    return true;
  }

  /** {@link syncFromDisk} for the document now; a failure marks it unavailable instead of throwing. */
  private trySync(id: number): void {
    const row = this.getDoc(id);
    if (!row?.path || row.deleted_at) return;
    try {
      this.syncFromDisk(row, this.live.get(id) ?? null);
      this.markAvailable(row.path);
    } catch (error) {
      this.markUnavailable(row.path, error);
    }
  }

  /**
   * Keeps the editor content of a document whose file cannot be synced (unparseable, or gone
   * with edits pending): recorded as a `user` revision that becomes the pending edits, and
   * saved in the Y state. The file is left alone; the next successful sync merges the edits.
   */
  private keepPendingEdits(row: DocRow, ydoc: Y.Doc): void {
    const markdown = yDocToMarkdown(ydoc);
    if (markdown === row.content) {
      if (row.pending_rev !== null) this.setPending(row.id, null);
    } else if (this.clientUpdated.has(ydoc) || row.pending_rev !== null) {
      this.record(row.id, 'user', 'edit', markdown);
      this.setPending(row.id, this.headRevision(row.id)!.id);
    }
    this.saveYState(row.id, ydoc);
  }

  // ---------------------------------------------------------------- collaboration

  /** Hocuspocus onLoadDocument: fills `ydoc` from the stored state and the file. */
  async loadDocument(id: number, ydoc: Y.Doc): Promise<void> {
    await this.lock.run(id, () => {
      const current = this.getDoc(id);
      if (!current || current.deleted_at) throw notFound(`document ${id}`);
      try {
        this.syncFromDisk(current, null);
        if (current.path) this.markAvailable(current.path);
      } catch (error) {
        if (current.path) this.markUnavailable(current.path, error);
        throw error;
      }
      const row = this.requireDoc(id);
      if (row.ystate) Y.applyUpdate(ydoc, row.ystate);
      const changed = applyMarkdownToYDoc(ydoc, row.content);
      if (changed || !row.ystate) this.saveYState(id, ydoc);
      this.live.set(id, ydoc);
      ydoc.on('update', (_update: Uint8Array, origin: unknown) => {
        if (origin !== EXTERNAL_ORIGIN) this.clientUpdated.add(ydoc);
      });
    });
  }

  /** Hocuspocus onStoreDocument. */
  storeDocument(id: number, ydoc: Y.Doc): Promise<void> {
    return this.lock.run(id, () => this.storeLocked(id, ydoc));
  }

  private storeLocked(id: number, ydoc: Y.Doc): void {
    const before = this.getDoc(id);
    if (!before || before.deleted_at || !before.path) return;
    try {
      if (before.pending_rev === null && readFileOrNull(this.abs(before.path)) === null) {
        // Removed, or the first half of a move on disk: edits typed in the editor become pending
        // edits, so they survive the document being unloaded before the watcher has decided.
        if (this.unsavedEdits(ydoc, before.content) !== null) {
          this.markUnavailable(before.path, new Error(MISSING_WITH_EDITS));
          this.keepPendingEdits(before, ydoc);
        }
        return;
      }
      this.syncFromDisk(before, ydoc);
      this.markAvailable(before.path);
    } catch (error) {
      // Claude may be in the middle of writing the file: it is left alone.
      this.markUnavailable(before.path, error);
      this.keepPendingEdits(before, ydoc);
      return;
    }
    const row = this.requireDoc(id);
    const updated = this.clientUpdated.has(ydoc);
    this.clientUpdated.delete(ydoc);
    const markdown = yDocToMarkdown(ydoc);
    if (markdown !== row.content) {
      // Only an edit from a client changes the file; loading a document never does.
      if (!updated) {
        this.log(`round-trip mismatch for ${row.path}`);
        return;
      }
      writeFileAtomic(this.abs(row.path!), markdown);
      this.setContent(id, markdown, sha256(markdown));
      this.record(id, 'user', 'edit', markdown);
    }
    this.saveYState(id, ydoc);
  }

  /** Records that the file at `rel` cannot be read or parsed; logged once per reason, shown in the tree. */
  private markUnavailable(rel: string, error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error);
    if (this.unavailable.get(rel) === reason) return;
    this.unavailable.set(rel, reason);
    this.log(`unavailable: ${rel}: ${reason}`);
    this.events.tree();
  }

  /** Whether the document's file is currently marked unavailable. */
  isUnavailable(id: number): boolean {
    const rel = this.getDoc(id)?.path;
    return rel !== null && rel !== undefined && this.unavailable.has(rel);
  }

  private markAvailable(rel: string): void {
    if (this.unavailable.delete(rel)) this.events.tree();
  }

  /** Markdown of a loaded document's edits not yet stored, or null if a client changed nothing. */
  private unsavedEdits(ydoc: Y.Doc, content: string): string | null {
    if (!this.clientUpdated.has(ydoc)) return null;
    const ours = yDocToMarkdown(ydoc);
    return ours === content ? null : ours;
  }

  documentUnloaded(id: number, ydoc?: Y.Doc): void {
    if (!ydoc || this.live.get(id) === ydoc) this.live.delete(id);
  }

  /** Stores all loaded documents now (before reading the inbox, on shutdown). */
  async flushAll(): Promise<void> {
    await Promise.all([...this.live].map(([id, ydoc]) => this.storeDocument(id, ydoc).catch((error) => this.log(`store ${id} failed: ${String(error)}`))));
  }

  // ---------------------------------------------------------------- document operations

  private checkDocPath(input: unknown): string {
    let rel = normalizeRelPath(input);
    if (!rel.endsWith('.md')) rel += '.md';
    if (rel.split('/').some(isIgnoredSegment)) throw invalidPath('path contains a hidden or ignored directory');
    this.abs(rel);
    return rel;
  }

  private insertDoc(rel: string, content: string, fileHash: string): number {
    const now = nowIso();
    const id = this.db.run(
      'INSERT INTO docs (path, last_path, title, content, file_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      rel,
      rel,
      extractTitle(content),
      content,
      fileHash,
      now,
      now,
    ).lastInsertRowid;
    this.indexDoc(id, rel, content);
    this.events.tree();
    return id;
  }

  /** Creates a document from the UI. */
  create(input: unknown, content: unknown): DocInfo {
    if (content !== undefined && typeof content !== 'string') throw new ApiFailure(400, 'bad-request', 'content must be a string');
    const rel = this.checkDocPath(input);
    const file = this.abs(rel);
    if (fs.existsSync(file) || this.getDocByPath(rel)) throw conflict(`${rel} already exists`);
    const markdown = canonicalizeInput(content ?? '');
    writeFileAtomic(file, markdown);
    const id = this.insertDoc(rel, markdown, sha256(markdown));
    const rev = this.record(id, 'user', 'create', markdown);
    this.db.run('UPDATE docs SET user_seen_rev = ? WHERE id = ?', rev, id);
    return this.docInfo(id);
  }

  private applyRename(row: DocRow, rel: string, author: Author): void {
    this.db.transaction(() => {
      this.db.run('UPDATE docs SET path = ?, last_path = ?, updated_at = ? WHERE id = ?', rel, rel, nowIso(), row.id);
      this.indexDoc(row.id, rel, row.content);
      this.record(row.id, author, 'rename', this.docText(row), { fromPath: row.path ?? row.last_path, toPath: rel });
    });
    const reason = row.path ? this.unavailable.get(row.path) : undefined;
    if (reason !== undefined) {
      this.unavailable.delete(row.path!);
      this.unavailable.set(rel, reason);
    }
  }

  async rename(id: number, input: unknown): Promise<RenameDocResponse> {
    const move = await this.lock.run(id, (): Move | null => {
      const row = this.requireDoc(id);
      const rel = this.checkDocPath(input);
      if (rel === row.path) return null;
      const target = this.abs(rel);
      const source = this.abs(row.path!);
      if ((fs.existsSync(target) && !sameFile(source, target)) || this.getDocByPath(rel)) throw conflict(`${rel} already exists`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const moveFile = fs.existsSync(source);
      if (moveFile) fs.renameSync(source, target);
      else writeFileAtomic(target, row.content);
      try {
        this.applyRename(row, rel, 'user');
      } catch (error) {
        if (moveFile) fs.renameSync(target, source);
        else fs.rmSync(target, { force: true });
        throw error;
      }
      // A file written from the synced content gets the pending edits (merged) right away.
      if (row.pending_rev !== null) this.trySync(id);
      return { from: row.path!, to: rel, dir: false };
    });
    const result = move ? await this.relink(move, 'user') : { relinked: [], skipped: [], captured: [] };
    return { ...this.docInfo(id), ...relinkFields(result) };
  }

  /**
   * Moves the document to the trash in the database. Pending edits stay pending (merged once
   * the document is restored and its file can be read); otherwise unsaved browser edits become
   * the content.
   */
  private markDeleted(row: DocRow, author: Author, trashPath: string | null): void {
    this.db.transaction(() => {
      const ydoc = this.live.get(row.id);
      let unsaved: string | null = null;
      if (ydoc) {
        const current = this.getDoc(row.id)!;
        if (current.pending_rev !== null) this.keepPendingEdits(current, ydoc);
        else {
          unsaved = this.unsavedEdits(ydoc, current.content);
          if (unsaved !== null) this.record(row.id, 'user', 'edit', unsaved);
        }
      }
      const current = this.getDoc(row.id)!;
      const pending = this.pendingEdits(current);
      const text = pending ?? unsaved ?? current.content;
      this.db.run(
        'UPDATE docs SET path = NULL, last_path = ?, deleted_at = ?, trash_path = ?, content = ? WHERE id = ?',
        row.path ?? row.last_path,
        nowIso(),
        trashPath,
        pending === null ? text : current.content,
        row.id,
      );
      this.indexDoc(row.id, null, '');
      this.record(row.id, author, 'delete', text);
    });
    if (row.path) this.markAvailable(row.path);
    this.closeConnections(row.id);
  }

  remove(id: number): Promise<DocInfo> {
    return this.lock.run(id, () => {
      this.requireDoc(id);
      const ydoc = this.live.get(id);
      if (ydoc) this.storeLocked(id, ydoc);
      else this.trySync(id);
      const current = this.requireDoc(id);
      const source = this.abs(current.path!);
      let trashPath: string | null = null;
      if (fs.existsSync(source)) {
        const trashDir = path.join(this.dataDir, 'trash');
        fs.mkdirSync(trashDir, { recursive: true });
        trashPath = path.join(trashDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${id}-${path.basename(source)}`);
        fs.renameSync(source, trashPath);
      }
      try {
        this.markDeleted(current, 'user', trashPath);
      } catch (error) {
        if (trashPath) fs.renameSync(trashPath, source);
        throw error;
      }
      return this.docInfos('d.id = ?', id)[0];
    });
  }

  /**
   * Brings a document back from the trash, all or nothing. A file that cannot be parsed is
   * restored as it is and the document is marked unavailable (id, threads, history and pending
   * edits kept); a readable one is merged with pending edits.
   */
  restore(id: number): Promise<DocInfo> {
    return this.lock.run(id, () => {
      const row = this.requireDoc(id, true);
      if (!row.deleted_at) throw conflict(`document ${id} is not in the trash`);
      const rel = row.last_path;
      const target = this.abs(rel);
      if (fs.existsSync(target) || this.getDocByPath(rel)) throw conflict(`${rel} already exists`);
      const trashFile = row.trash_path !== null && fs.existsSync(row.trash_path) ? row.trash_path : null;
      const raw = trashFile === null ? row.content : fs.readFileSync(trashFile, 'utf8');
      let parsed: string | null = null;
      let parseError: unknown = null;
      try {
        parsed = canonicalize(raw);
      } catch (error) {
        parseError = error;
      }
      const pending = row.pending_rev !== null;
      // With pending edits (or an unparseable file) the synced content stays the edits' base.
      const content = parsed !== null && !pending ? parsed : row.content;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (trashFile !== null) fs.renameSync(trashFile, target);
      else writeFileAtomic(target, raw);
      try {
        this.db.transaction(() => {
          this.db.run(
            'UPDATE docs SET path = ?, deleted_at = NULL, trash_path = NULL, content = ?, title = ?, file_hash = ?, updated_at = ? WHERE id = ?',
            rel,
            content,
            extractTitle(content),
            parsed !== null && !pending ? sha256(raw) : null,
            nowIso(),
            id,
          );
          this.indexDoc(id, rel, content);
          this.record(id, 'user', 'restore', this.pendingEdits(row) ?? content);
        });
      } catch (error) {
        if (trashFile !== null) fs.renameSync(target, trashFile);
        else fs.rmSync(target, { force: true });
        throw error;
      }
      if (parseError !== null) {
        this.brokenHashes.set(id, sha256(raw));
        this.markUnavailable(rel, parseError);
      } else if (pending) this.trySync(id);
      else this.patchStoredYState({ ...row, content }, content);
      return this.docInfo(id);
    });
  }

  /**
   * Sets the document to the content of one of its revisions, like a browser edit by the
   * user: unsaved browser edits are stored first, the loaded Y.Doc (or the stored state) is
   * patched with a minimal diff, the file is written and a `user` `revert` is recorded.
   */
  revert(id: number, revIdInput: unknown): Promise<RevisionInfo> {
    if (typeof revIdInput !== 'number' || !Number.isInteger(revIdInput)) throw new ApiFailure(400, 'bad-request', 'revId must be an integer');
    const revId = revIdInput;
    return this.lock.run(id, () => {
      this.requireDoc(id);
      const revision = this.getRevision(revId);
      if (!revision || revision.doc_id !== id) throw notFound(`revision ${revId}`);
      const content = canonicalizeInput(revision.content);
      const ydoc = this.live.get(id);
      const rel = this.requireDoc(id).path!;
      if (ydoc) this.storeLocked(id, ydoc);
      else {
        try {
          this.syncFromDisk(this.requireDoc(id), null);
        } catch (error) {
          this.markUnavailable(rel, error);
        }
      }
      const unavailable = this.unavailable.get(rel);
      if (unavailable !== undefined) throw conflict(`${rel} cannot be read (${unavailable}); fix the file first`);
      const row = this.requireDoc(id);
      if (row.content !== content) {
        const file = this.abs(row.path!);
        const previous = readFileOrNull(file);
        writeFileAtomic(file, content);
        try {
          this.db.transaction(() => {
            this.setContent(id, content, sha256(content));
            this.record(id, 'user', 'revert', content, { revertedTo: revId });
          });
        } catch (error) {
          if (previous === null) fs.rmSync(file, { force: true });
          else writeFileAtomic(file, previous);
          throw error;
        }
        if (ydoc) {
          applyMarkdownToYDoc(ydoc, content, EXTERNAL_ORIGIN);
          this.saveYState(id, ydoc);
        } else this.patchStoredYState(row, content);
      }
      const head = this.headRevision(id);
      if (!head) throw notFound(`revision of document ${id}`);
      return this.getRevisionInfo(head.id)!;
    });
  }

  // ---------------------------------------------------------------- folders

  private checkDirPath(input: unknown): string {
    const rel = normalizeRelPath(input);
    if (rel.split('/').some(isIgnoredSegment)) throw invalidPath('path contains a hidden or ignored directory');
    this.abs(rel);
    return rel;
  }

  private isDir(abs: string): boolean {
    try {
      return fs.statSync(abs).isDirectory();
    } catch {
      return false;
    }
  }

  createDir(input: unknown): DirResponse {
    const rel = this.checkDirPath(input);
    const abs = this.abs(rel);
    if (fs.existsSync(abs)) throw conflict(`${rel} already exists`);
    fs.mkdirSync(abs, { recursive: true });
    this.events.tree();
    return { path: rel };
  }

  /** Removes an empty folder (a lone `.DS_Store` does not count as content). */
  deleteDir(input: unknown): DirResponse {
    const rel = this.checkDirPath(input);
    const abs = this.abs(rel);
    if (!this.isDir(abs)) throw notFound(`folder ${rel}`);
    const entries = fs.readdirSync(abs).filter((name) => name !== '.DS_Store');
    if (entries.length) throw conflict(`folder ${rel} is not empty`);
    fs.rmSync(abs, { recursive: true });
    this.events.tree();
    return { path: rel };
  }

  /** Runs `fn` with the locks of all given documents held (acquired in id order). */
  private withLocks<T>(ids: number[], fn: () => T): Promise<T> {
    const sorted = [...new Set(ids)].sort((a, b) => a - b);
    const step = (index: number): Promise<T> =>
      index === sorted.length ? Promise.resolve().then(fn) : this.lock.run(sorted[index], () => step(index + 1));
    return step(0);
  }

  /** Renames/moves a folder; the documents below it keep id, history and threads. */
  renameDir(fromInput: unknown, toInput: unknown): Promise<RenameDirResponse> {
    const from = this.checkDirPath(fromInput);
    const to = this.checkDirPath(toInput);
    return this.lock.run('dirs', async () => {
      const fromAbs = this.abs(from);
      const toAbs = this.abs(to);
      if (!this.isDir(fromAbs)) throw notFound(`folder ${from}`);
      if (to === from) return { from, to, docs: [] };
      if ((this.caseInsensitive ? foldCase(to) : to).startsWith(`${this.caseInsensitive ? foldCase(from) : from}/`)) throw invalidPath('a folder cannot be moved into itself');
      if (fs.existsSync(toAbs) && !sameFile(fromAbs, toAbs)) throw conflict(`${to} already exists`);
      const below = (rows: DocRow[]) => rows.filter((row) => row.path !== null && row.path.startsWith(`${from}/`));
      const ids = below(this.db.all<DocRow>('SELECT * FROM docs WHERE deleted_at IS NULL')).map((row) => row.id);
      return this.withLocks(ids, () => {
        if (fs.existsSync(toAbs) && !sameFile(fromAbs, toAbs)) throw conflict(`${to} already exists`);
        fs.mkdirSync(path.dirname(toAbs), { recursive: true });
        fs.renameSync(fromAbs, toAbs);
        const moved: number[] = [];
        const unavailable = new Map(this.unavailable);
        try {
          this.db.transaction(() => {
            for (const id of ids) {
              const row = this.getDoc(id);
              if (!row?.path?.startsWith(`${from}/`) || row.deleted_at) continue;
              this.applyRename(row, `${to}${row.path.slice(from.length)}`, 'user');
              moved.push(id);
            }
          });
        } catch (error) {
          fs.renameSync(toAbs, fromAbs);
          this.unavailable.clear();
          for (const [rel, reason] of unavailable) this.unavailable.set(rel, reason);
          throw error;
        }
        // A file removed just before the folder moved: the watcher reports it under the old path,
        // which no longer names the document.
        for (const id of moved) {
          const rel = this.getDoc(id)?.path;
          if (rel && !fs.existsSync(this.abs(rel))) this.scheduleFileEvent(rel);
        }
        this.events.tree();
        return moved;
      }).then(async (moved): Promise<RenameDirResponse> => {
        const result = await this.relink({ from, to, dir: true }, 'user');
        return { from, to, docs: moved.map((id) => this.docInfo(id)), ...relinkFields(result) };
      });
    });
  }

  // ---------------------------------------------------------------- relative links after a move

  /**
   * Rewrites relative links and image sources after `move` so they keep pointing at the same
   * files: in documents linking into the moved path(s), and inside moved documents whose
   * directory changed. Only targets that exist (at their new place) are touched. Each changed
   * document gets one `edit` revision by `author`. A document that cannot be read or parsed is
   * skipped (and marked unavailable); the others are still processed. Also reports links that
   * did not resolve before the move and reach the moved path now.
   */
  async relink(move: Move, author: Author): Promise<RelinkResult> {
    const needles = new Set<string>();
    for (const name of [path.posix.basename(move.from), path.posix.basename(move.to)]) {
      const folded = this.caseInsensitive ? foldCase(name) : name;
      needles.add(folded);
      needles.add(encodeURI(folded));
    }
    const changed: number[] = [];
    const skipped: RelinkSkipped[] = [];
    const captured: CapturedLink[] = [];
    const rows = this.db.all<{ id: number }>('SELECT id FROM docs WHERE deleted_at IS NULL ORDER BY id');
    for (const { id } of rows) {
      if (this.closed) break;
      let outcome: RelinkOutcome;
      try {
        outcome = await this.lock.run(id, () => this.relinkLocked(id, move, author, needles));
      } catch (error) {
        const rel = this.getDoc(id)?.path;
        if (!rel) continue;
        this.markUnavailable(rel, error);
        outcome = { changed: false, skipped: this.unavailable.get(rel), captured: [] };
      }
      if (outcome.changed) changed.push(id);
      captured.push(...outcome.captured);
      const rel = this.getDoc(id)?.path;
      if (outcome.skipped !== undefined && rel) skipped.push({ path: rel, reason: outcome.skipped });
    }
    if (skipped.length) this.log(`links not checked after move ${move.from} → ${move.to}: ${skipped.map((doc) => doc.path).join(', ')}`);
    return { relinked: changed.map((id) => this.docInfo(id)), skipped, captured };
  }

  private relinkLocked(id: number, move: Move, author: Author, needles: Set<string>): RelinkOutcome {
    const none: RelinkOutcome = { changed: false, captured: [] };
    const row = this.getDoc(id);
    if (!row || row.deleted_at || !row.path) return none;
    const known = this.unavailable.get(row.path);
    if (known !== undefined) return { ...none, skipped: known };
    const ci = this.caseInsensitive;
    const oldPath = unmapMoved(move, row.path, ci);
    const ydoc = this.live.get(id);
    const text = ydoc ? yDocToMarkdown(ydoc) : row.content;
    const haystack = ci ? foldCase(text) : text;
    if (oldPath === row.path && ![...needles].some((needle) => haystack.includes(needle))) return none;
    if (ydoc) this.storeLocked(id, ydoc);
    else this.syncFromDisk(row, null);
    const failed = this.unavailable.get(row.path);
    if (failed !== undefined) return { ...none, skipped: failed };
    // Removed on disk (the watcher has not decided yet): a rewrite would bring the file back.
    if (readFileOrNull(this.abs(row.path)) === null) return none;
    const current = this.requireDoc(id);
    const docPath = current.path!;
    const captured: CapturedLink[] = [];
    const rewritten = rewriteLinks(parseMarkdown(current.content), (href) => {
      if (this.capturedBy(href, oldPath, move)) captured.push({ path: docPath, href });
      return this.movedHref(href, oldPath, docPath, move);
    });
    if (!rewritten.changed) return { ...none, captured };
    const content = canonicalize(serializeMarkdown(rewritten.doc));
    if (content === current.content) return { ...none, captured };
    if (ydoc) applyMarkdownToYDoc(ydoc, content, EXTERNAL_ORIGIN);
    writeFileAtomic(this.abs(docPath), content);
    this.setContent(id, content, sha256(content));
    this.record(id, author, 'edit', content, { standalone: true });
    if (ydoc) this.saveYState(id, ydoc);
    else this.patchStoredYState(current, content);
    this.log(`links updated after move ${move.from} → ${move.to}: ${docPath}`);
    return { changed: true, captured };
  }

  /**
   * Whether `href`, written in the document that was at `docOld`, pointed at nothing before
   * `move` and reaches the moved path now (a rename onto the target of a dangling link).
   */
  private capturedBy(href: string, docOld: string, move: Move): boolean {
    if (this.samePath(move.from, move.to)) return false;
    const parts = splitRelativeHref(href);
    if (!parts) return false;
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(docOld), decodeHrefPath(parts.path))).replace(/\/$/, '');
    const key = this.caseInsensitive ? foldCase(target) : target;
    const to = this.caseInsensitive ? foldCase(move.to) : move.to;
    if (key !== to && !(move.dir && key.startsWith(`${to}/`))) return false;
    return fs.existsSync(path.resolve(this.docsRoot, target));
  }

  /**
   * New href for a link written in the document that was at `docOld` and is at `docNew` now,
   * or null to keep it: the target is resolved against the old location, followed through
   * the move, and must exist; the path is made relative to the new location again.
   */
  private movedHref(href: string, docOld: string, docNew: string, move: Move): string | null {
    const parts = splitRelativeHref(href);
    if (!parts) return null;
    const decoded = decodeHrefPath(parts.path);
    const targetOld = path.posix.normalize(path.posix.join(path.posix.dirname(docOld), decoded));
    const targetNew = mapMoved(move, targetOld, this.caseInsensitive);
    if (targetNew === targetOld && path.posix.dirname(docOld) === path.posix.dirname(docNew)) return null;
    if (!fs.existsSync(path.resolve(this.docsRoot, targetNew))) return null;
    let rel = toPosix(path.relative(path.resolve(this.docsRoot, path.posix.dirname(docNew)), path.resolve(this.docsRoot, targetNew))) || '.';
    const before = path.posix.normalize(decoded).replace(/\/$/, '');
    if (rel === before) return null;
    if (/^\.\/./.test(decoded) && !rel.startsWith('.')) rel = `./${rel}`;
    if (decoded.endsWith('/') && !rel.endsWith('/')) rel += '/';
    const written = parts.path === decoded ? rel : encodeURI(rel);
    return written + parts.suffix;
  }

  // ---------------------------------------------------------------- scanning and watching

  /**
   * Start-up scan: differences to the last known state become `claude` revisions. On the very
   * first scan the files found are recorded as `baseline` (seen and reported). Returns the
   * renames it detected (for {@link relink}).
   */
  scan(): Move[] {
    const moves: Move[] = [];
    const firstScan = this.db.getMeta('scanned_at') === null;
    const files = this.listMarkdownFiles();
    const present = new Set(files);
    const missing = this.db.all<DocRow>('SELECT * FROM docs WHERE deleted_at IS NULL').filter((row) => !present.has(row.path!));
    // The files that are not documents yet: a rename needs exactly one of them to match.
    const fresh: { hash: string; content: string | null }[] = [];
    for (const rel of files) {
      if (this.getDocByPath(rel)) continue;
      try {
        const raw = readFileOrNull(this.abs(rel));
        if (raw === null) continue;
        let content: string | null = null;
        try {
          content = canonicalize(raw);
        } catch {
          // matched by hash only
        }
        fresh.push({ hash: sha256(raw), content });
      } catch {
        // reported by the loop below
      }
    }
    const sameText = (row: DocRow, file: { hash: string; content: string | null }) => row.file_hash === file.hash || row.content === file.content;
    for (const rel of files) try {
      const row = this.getDocByPath(rel);
      if (row) {
        this.syncFromDisk(row, null);
        this.markAvailable(rel);
        continue;
      }
      const raw = readFileOrNull(this.abs(rel));
      if (raw === null) continue;
      const hash = sha256(raw);
      let movedIndex = this.caseInsensitive ? missing.findIndex((candidate) => this.samePath(candidate.path!, rel)) : -1;
      if (movedIndex === -1) {
        let content: string | null = null;
        try {
          content = canonicalize(raw);
        } catch {
          // matched by hash only
        }
        const file = { hash, content };
        const matches = missing.filter((candidate) => sameText(candidate, file));
        if (matches.length === 1 && fresh.filter((other) => sameText(matches[0], other)).length === 1 && substantial(matches[0].content)) {
          movedIndex = missing.indexOf(matches[0]);
        }
      }
      if (movedIndex !== -1) {
        const [moved] = missing.splice(movedIndex, 1);
        moves.push({ from: moved.path!, to: rel, dir: false });
        this.applyRename(moved, rel, 'claude');
        // A case-only rename is matched by name; its content may have changed, too.
        this.syncFromDisk(this.requireDoc(moved.id), null);
        continue;
      }
      const content = canonicalize(raw);
      const id = this.insertDoc(rel, content, hash);
      const rev = this.record(id, 'claude', firstScan ? 'baseline' : 'create', content);
      if (firstScan) this.db.run('UPDATE docs SET user_seen_rev = ?, claude_reported_rev = ? WHERE id = ?', rev, rev, id);
    } catch (error) {
      this.markUnavailable(rel, error);
    }
    for (const row of missing) {
      if (row.pending_rev !== null) this.markUnavailable(row.path!, new Error(MISSING_WITH_EDITS));
      else this.markDeleted(row, 'claude', null);
    }
    this.db.setMeta('scanned_at', nowIso());
    return moves;
  }

  async startWatcher(): Promise<void> {
    const watcher = watch(this.docsRoot, {
      ignoreInitial: true,
      ignored: (file: string, stats?: fs.Stats) => {
        const rel = path.relative(this.docsRoot, file);
        if (stats?.isFile() && !file.endsWith('.md')) return true;
        return Boolean(rel) && rel.split(path.sep).some(isIgnoredSegment);
      },
    });
    this.watcher = watcher;
    watcher.on('all', (event, file) => {
      if (event === 'addDir' || event === 'unlinkDir') {
        this.events.tree();
        return;
      }
      const rel = toPosix(path.relative(this.docsRoot, file));
      if (rel.endsWith('.md')) this.scheduleFileEvent(rel);
    });
    // chokidar reports nothing for a file it never saw: one the server wrote and Claude removed or
    // moved before the file system event arrived. The raw event still names the path.
    watcher.on('raw', (_event, filename, details) => {
      const watchedPath = (details as { watchedPath?: unknown } | undefined)?.watchedPath;
      if (typeof filename !== 'string' || typeof watchedPath !== 'string') return;
      for (const abs of [path.join(watchedPath, filename), watchedPath]) {
        const rel = toPosix(path.relative(this.docsRoot, abs));
        if (!rel.endsWith('.md') || rel.startsWith('../') || path.isAbsolute(rel) || rel.split('/').some(isIgnoredSegment)) continue;
        if (this.getDocByPath(rel) && !fs.existsSync(abs)) this.scheduleFileEvent(rel);
      }
    });
    watcher.on('error', (error) => this.log(`watcher error: ${String(error)}`));
    await new Promise<void>((resolve) => watcher.once('ready', () => resolve()));
  }

  private scheduleFileEvent(rel: string): void {
    const pending = this.watchTimers.get(rel);
    if (pending) clearTimeout(pending);
    this.watchTimers.set(
      rel,
      setTimeout(() => {
        this.watchTimers.delete(rel);
        this.onFileEvent(rel).then(
          () => this.markAvailable(rel),
          (error: unknown) => this.markUnavailable(rel, error),
        );
      }, this.timings.watchDebounceMs),
    );
  }

  /**
   * Processes the file at `rel` now instead of waiting for the watcher (a fresh write by
   * Claude): a known document is reconciled with the disk, a new file becomes a document
   * (or completes a rename). Returns the document, or undefined if the file does not exist.
   */
  async syncFile(rel: string): Promise<DocRow | undefined> {
    if (this.readExact(rel) === null) return undefined;
    try {
      await this.onFileEvent(rel);
    } catch (error) {
      this.markUnavailable(rel, error);
      throw new ApiFailure(409, 'unavailable', `${rel} cannot be read (${this.unavailable.get(rel)}); fix the file first`);
    }
    this.markAvailable(rel);
    return this.getDocByPath(rel);
  }

  private async onFileEvent(rel: string): Promise<void> {
    if (this.closed) return;
    const raw = this.readExact(rel);
    const row = this.getDocByPath(rel);
    if (raw === null) {
      if (row && !this.pendingDeletes.has(row.id)) {
        const timer = setTimeout(() => void this.finishDelete(row.id), this.timings.renameWindowMs);
        this.pendingDeletes.set(row.id, { id: row.id, hash: row.file_hash, content: row.content, timer });
      }
      return;
    }
    if (row) {
      this.noRename.delete(row.id);
      await this.lock.run(row.id, () => {
        const current = this.getDoc(row.id);
        if (current) this.syncFromDisk(current, this.live.get(row.id) ?? null);
      });
      return;
    }
    const hash = sha256(raw);
    let content: string | null = null;
    let parseError: unknown = null;
    try {
      content = canonicalize(raw);
    } catch (error) {
      parseError = error;
    }
    const moved = content === null ? this.brokenRenameSource(rel, hash) : this.renameSource(rel, hash, content);
    if (moved) {
      const pending = this.pendingDeletes.get(moved.id);
      if (pending) clearTimeout(pending.timer);
      this.pendingDeletes.delete(moved.id);
      const move = await this.lock.run(moved.id, (): Move | null => {
        const current = this.getDoc(moved.id);
        if (!current || current.deleted_at || !current.path) return null;
        const from = current.path;
        this.applyRename(current, rel, 'claude');
        if (content === null) {
          this.brokenHashes.set(moved.id, hash);
          this.markUnavailable(rel, parseError);
          return { from, to: rel, dir: false };
        }
        this.syncFromDisk(this.requireDoc(moved.id), this.live.get(moved.id) ?? null);
        const ydoc = this.live.get(moved.id);
        if (ydoc) this.storeLocked(moved.id, ydoc);
        return { from, to: rel, dir: false };
      });
      if (move) await this.relink(move, 'claude');
      if (content === null) throw parseError;
      return;
    }
    if (content === null) throw parseError;
    if (this.getDocByPath(rel)) return;
    const id = this.insertDoc(rel, content, hash);
    this.record(id, 'claude', 'create', content);
    this.log(`new document: ${rel}`);
  }

  /**
   * The document a new file at `rel` was renamed from, if any. A rename shows up as unlink +
   * add in either order: a pending delete, or a document whose file is gone. On a
   * case-insensitive file system a document whose path differs only in case is always the
   * source. Otherwise the content must be {@link substantial} and the match unique on both
   * sides: one disappeared document with this content and one new file with it.
   */
  private renameSource(rel: string, hash: string, content: string): { id: number } | undefined {
    const gone = (candidate: DocRow) => candidate.path !== null && this.readExact(candidate.path) === null;
    if (this.caseInsensitive) {
      const sameName = this.db
        .all<DocRow>('SELECT * FROM docs WHERE deleted_at IS NULL AND path IS NOT NULL')
        .find((candidate) => candidate.path !== rel && this.samePath(candidate.path!, rel) && gone(candidate));
      if (sameName) return sameName;
    }
    if (!substantial(content)) return undefined;
    const ids = new Set<number>();
    for (const pending of this.pendingDeletes.values()) if (pending.hash === hash || pending.content === content) ids.add(pending.id);
    for (const candidate of this.db.all<DocRow>('SELECT * FROM docs WHERE deleted_at IS NULL AND (file_hash = ? OR content = ?)', hash, content)) {
      if (gone(candidate)) ids.add(candidate.id);
    }
    if (!ids.size) return undefined;
    const [only] = ids;
    if (ids.size === 1 && !this.noRename.has(only) && this.newFilesWith(rel, hash, content) === 1) return { id: only };
    for (const id of ids) this.noRename.add(id);
    this.log(`not taken for a rename (same content as ${ids.size} disappeared document${ids.size === 1 ? '' : 's'} and other new files): ${rel}`);
    return undefined;
  }

  /**
   * The document a new unparseable file at `rel` was moved from: one whose own file was
   * unparseable with exactly these bytes and is gone, matched uniquely on both sides.
   */
  private brokenRenameSource(rel: string, hash: string): { id: number } | undefined {
    const candidates = this.db
      .all<DocRow>('SELECT * FROM docs WHERE deleted_at IS NULL AND path IS NOT NULL')
      .filter((candidate) => this.brokenHashes.get(candidate.id) === hash && this.readExact(candidate.path!) === null);
    if (candidates.length !== 1 || this.noRename.has(candidates[0].id)) return undefined;
    if (this.newFilesWith(rel, hash, null) !== 1) return undefined;
    return { id: candidates[0].id };
  }

  /** Number of Markdown files that are no document yet (counting `rel`) with this hash or canonical content. */
  private newFilesWith(rel: string, hash: string, content: string | null): number {
    let count = 1;
    for (const other of this.listMarkdownFiles()) {
      if (other.normalize('NFC') === rel.normalize('NFC') || this.getDocByPath(other)) continue;
      try {
        const raw = this.readExact(other);
        if (raw !== null && (sha256(raw) === hash || (content !== null && canonicalize(raw) === content))) count++;
      } catch {
        // unreadable files match nothing
      }
    }
    return count;
  }

  private async finishDelete(id: number): Promise<void> {
    this.pendingDeletes.delete(id);
    this.noRename.delete(id);
    if (this.closed) return;
    let rel: string | null = null;
    try {
      await this.lock.run(id, () => {
        const row = this.getDoc(id);
        if (!row || row.deleted_at || !row.path) return;
        rel = row.path;
        if (this.readExact(row.path) !== null) {
          this.syncFromDisk(row, this.live.get(id) ?? null);
          return;
        }
        if (row.pending_rev !== null) {
          // Not trashed: the edits wait for the file to come back (or for the user to act).
          const ydoc = this.live.get(id);
          if (ydoc) this.keepPendingEdits(row, ydoc);
          this.markUnavailable(row.path, new Error(MISSING_WITH_EDITS));
          return;
        }
        this.markDeleted(row, 'claude', null);
        this.log(`document deleted: ${row.path}`);
      });
    } catch (error) {
      if (rel) this.markUnavailable(rel, error);
      else this.log(`delete of document ${id} failed: ${String(error)}`);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.watchTimers.values()) clearTimeout(timer);
    this.watchTimers.clear();
    for (const pending of this.pendingDeletes.values()) clearTimeout(pending.timer);
    this.pendingDeletes.clear();
    await this.watcher?.close();
    this.watcher = null;
  }
}

/** `text`, or null if it equals `base`. */
function differing(text: string, base: string): string | null {
  return text === base ? null : text;
}

/** {@link canonicalize} for content from a request or the history: beyond the input limits is a 400. */
function canonicalizeInput(markdown: string): string {
  try {
    return canonicalize(markdown);
  } catch (error) {
    if (error instanceof MarkdownLimitError) throw new ApiFailure(400, 'bad-request', error.message);
    throw error;
  }
}
