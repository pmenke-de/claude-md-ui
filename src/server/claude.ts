import type * as Y from 'yjs';
import type {
  ClaudeStatus,
  InboxChangedDoc,
  InboxMessage,
  InboxResponse,
  Thread,
  TriggerResponse,
  WatchEvent,
  ClaudeDiffResponse,
  ClaudeOverviewResponse,
  ProjectInfo,
} from '../shared/api.ts';
import { headingPath, quoteAt } from '../shared/anchors.ts';
import { compactDiff, lineStats } from '../shared/blockdiff.ts';
import type { Db } from './db.ts';
import type { EventHub } from './events.ts';
import { anchorContext, contextLine, lineOf, locate, lookupQuote, relPosJson, viewFromMarkdown, viewFromYDoc } from './locate.ts';
import type { Timings } from './options.ts';
import type { DocRow, DocStore } from './store.ts';
import { checkBody, type MessageRow, type ThreadStore } from './threads.ts';
import { ApiFailure, badRequest, normalizeRelPath, notFound, nowIso, readFileOrNull } from './util.ts';

interface TriggerRow {
  id: number;
  created_at: string;
  delivered_at: string | null;
  handled_at: string | null;
}

type WatchListener = (event: WatchEvent) => void;

/** Opens a document through the collaboration server (loads it if needed). */
export type OpenDocument = (docId: number) => Promise<{ ydoc: Y.Doc; release: () => Promise<void> }>;

export interface ClaudeServiceOptions {
  db: Db;
  docs: DocStore;
  threads: ThreadStore;
  events: EventHub;
  timings: Timings;
  openDocument: OpenDocument;
  log?: (line: string) => void;
}

/** Everything about waking Claude: triggers, presence, inbox and Claude's own actions. */
export class ClaudeService {
  private readonly db: Db;
  private readonly docs: DocStore;
  private readonly threads: ThreadStore;
  private readonly events: EventHub;
  private readonly timings: Timings;
  private readonly openDocument: OpenDocument;
  private readonly log: (line: string) => void;
  private readonly watchers = new Set<WatchListener>();
  private graceUntil = 0;
  private graceTimer: NodeJS.Timeout | null = null;

  constructor(options: ClaudeServiceOptions) {
    this.db = options.db;
    this.docs = options.docs;
    this.threads = options.threads;
    this.events = options.events;
    this.timings = options.timings;
    this.openDocument = options.openDocument;
    this.log = options.log ?? (() => {});
  }

  // ---------------------------------------------------------------- presence and state

  status(): ClaudeStatus {
    const pending = Number(this.db.get<{ n: number }>('SELECT count(*) AS n FROM triggers WHERE delivered_at IS NULL')?.n ?? 0);
    const working = Boolean(this.db.get('SELECT 1 AS x FROM triggers WHERE delivered_at IS NOT NULL AND handled_at IS NULL LIMIT 1'));
    const listening = this.watchers.size > 0 || Date.now() < this.graceUntil;
    return {
      state: working ? 'working' : listening ? 'listening' : 'offline',
      statusLine: this.db.getMeta('status_line') || null,
      pendingTriggers: pending,
    };
  }

  /** Registers a `cmu watch`/`wait` stream; pending triggers are announced at once. */
  addWatcher(listener: WatchListener): () => void {
    this.watchers.add(listener);
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this.events.project();
    const pending = this.db.all<{ id: number }>('SELECT id FROM triggers WHERE delivered_at IS NULL ORDER BY id').map((row) => row.id);
    if (pending.length) listener(this.watchEvent(pending));
    return () => {
      if (!this.watchers.delete(listener)) return;
      if (this.watchers.size === 0) {
        this.graceUntil = Date.now() + this.timings.listeningGraceMs;
        this.graceTimer = setTimeout(() => {
          this.graceTimer = null;
          this.events.project();
        }, this.timings.listeningGraceMs + 5);
      }
      this.events.project();
    };
  }

  private watchEvent(triggerIds: number[]): WatchEvent {
    const placeholders = triggerIds.map(() => '?').join(',');
    const messages = Number(
      this.db.get<{ n: number }>(`SELECT count(*) AS n FROM messages WHERE author = 'user' AND trigger_id IN (${placeholders})`, ...triggerIds)?.n ?? 0,
    );
    return { type: 'trigger', triggerIds, messages, changedDocs: this.docs.countUnreportedDocs() };
  }

  // ---------------------------------------------------------------- triggers

  /**
   * Creates a trigger that delivers all collected messages and the unreported document
   * changes. Without `force`, nothing is created when there is nothing to report.
   */
  async trigger(force = false): Promise<TriggerResponse> {
    await this.docs.flushAll();
    const collected = this.threads.collectedCount();
    const changedDocs = this.docs.countUnreportedDocs();
    if (!force && collected === 0 && changedDocs === 0) {
      return { triggerId: null, messages: 0, changedDocs: 0, claude: this.status() };
    }
    const threadIds = this.db
      .all<{ thread_id: number }>("SELECT DISTINCT thread_id FROM messages WHERE author = 'user' AND trigger_id IS NULL")
      .map((row) => row.thread_id);
    const triggerId = this.db.transaction(() => {
      const id = this.db.run('INSERT INTO triggers (created_at) VALUES (?)', nowIso()).lastInsertRowid;
      this.db.run("UPDATE messages SET trigger_id = ? WHERE author = 'user' AND trigger_id IS NULL", id);
      return id;
    });
    for (const threadId of threadIds) this.threads.changed(threadId);
    const event = this.watchEvent([triggerId]);
    for (const watcher of this.watchers) watcher(event);
    this.log(`trigger #${triggerId} created (${event.messages} message(s), ${event.changedDocs} changed document(s))`);
    this.events.project();
    return { triggerId, messages: event.messages, changedDocs: event.changedDocs, claude: this.status() };
  }

  /** New thread with its first message (browser). */
  async createThread(docId: number | null, anchor: Thread['anchor'], body: string, send: boolean): Promise<Thread> {
    const threadId = this.threads.create(docId, anchor, 'user');
    this.threads.addMessage(threadId, 'user', checkBody(body));
    if (send) await this.trigger(true);
    else this.events.project();
    return this.threads.changed(threadId);
  }

  async addUserMessage(threadId: number, body: string, send: boolean): Promise<Thread> {
    this.threads.addMessage(threadId, 'user', checkBody(body));
    if (this.threads.get(threadId).status === 'resolved') this.threads.setStatus(threadId, 'open');
    if (send) await this.trigger(true);
    else this.events.project();
    return this.threads.changed(threadId);
  }

  // ---------------------------------------------------------------- inbox

  /**
   * The most recently delivered inbox, exactly as it was delivered (messages, diffs, conflict
   * notes); changes nothing. For re-reading after an interrupted `cmu inbox`.
   */
  lastInbox(): InboxResponse {
    const stored = this.db.getMeta('last_inbox');
    if (!stored) return { triggerIds: [], messages: [], changedDocs: [] };
    return JSON.parse(stored) as InboxResponse;
  }

  /** `peek`: show what is pending without marking anything delivered. */
  async inbox(peek = false): Promise<InboxResponse> {
    await this.docs.flushAll();
    const triggerIds = this.db.all<{ id: number }>('SELECT id FROM triggers WHERE delivered_at IS NULL ORDER BY id').map((row) => row.id);
    if (!triggerIds.length) {
      const last = this.db.get<{ at: string | null }>('SELECT max(delivered_at) AS at FROM triggers')?.at;
      return { triggerIds: [], messages: [], changedDocs: [], ...(last ? { lastDeliveredAt: last } : {}) };
    }
    const placeholders = triggerIds.map(() => '?').join(',');
    const rows = this.db.all<MessageRow>(`SELECT * FROM messages WHERE author = 'user' AND trigger_id IN (${placeholders}) ORDER BY thread_id, id`, ...triggerIds);
    const messages = rows.map((row) => this.inboxMessage(row));
    const changed = this.docs.unreportedDocs();
    const changedDocs = changed.map((row) => this.changedDoc(row));
    const told = Number(this.db.getMeta('conflicts_told_rev') ?? 0);
    const mergeConflicts = this.db
      .all<{ id: number; path: string; conflicts: number }>(
        `SELECT r.id, coalesce(d.path, d.last_path) AS path, r.conflicts FROM revisions r JOIN docs d ON d.id = r.doc_id
         WHERE r.id > ? AND r.conflicts > 0 ORDER BY r.id`,
        told,
      )
      .map((row) => ({ revId: row.id, path: row.path, conflicts: row.conflicts }));
    const result: InboxResponse = { triggerIds, messages, changedDocs };
    if (mergeConflicts.length) result.mergeConflicts = mergeConflicts;
    if (peek) return result;
    const now = nowIso();
    this.db.transaction(() => {
      this.db.run(`UPDATE triggers SET delivered_at = ? WHERE id IN (${placeholders})`, now, ...triggerIds);
      this.db.run('UPDATE docs SET announced_from_rev = NULL, announced_to_rev = NULL');
      for (const row of changed) {
        const head = this.docs.headRevision(row.id)?.id ?? null;
        this.db.run(
          'UPDATE docs SET announced_from_rev = ?, announced_to_rev = ?, claude_reported_rev = ? WHERE id = ?',
          row.claude_reported_rev,
          head,
          head,
          row.id,
        );
      }
      this.docs.closeUserRevisions();
      if (mergeConflicts.length) this.db.setMeta('conflicts_told_rev', String(mergeConflicts[mergeConflicts.length - 1].revId));
      this.db.setMeta('last_inbox', JSON.stringify({ ...result, deliveredAt: now }));
    });
    this.log(`trigger ${triggerIds.map((id) => `#${id}`).join(', ')} delivered`);
    this.events.project();
    return result;
  }

  private inboxMessage(row: MessageRow): InboxMessage {
    const thread = this.threads.get(row.thread_id);
    const first = thread.messages[0];
    const position = thread.messages.findIndex((other) => other.id === row.id);
    const previous = position > 0 ? thread.messages[position - 1] : null;
    const message: InboxMessage = {
      threadId: thread.id,
      messageId: row.id,
      path: thread.path,
      headingPath: thread.anchor?.headingPath ?? [],
      quote: thread.anchor?.quote ?? null,
      context: thread.anchor ? contextLine(thread.anchor.prefix, thread.anchor.quote, thread.anchor.suffix) : null,
      line: null,
      newThread: thread.createdBy === 'user' && first?.id === row.id,
      body: row.body,
      createdAt: row.created_at,
      earlierMessages: Math.max(0, position),
      previous: previous ? { author: previous.author, body: previous.body, createdAt: previous.createdAt } : null,
    };
    if (thread.docId === null || !thread.anchor) return message;
    const doc = this.docs.getDoc(thread.docId);
    if (!doc || doc.deleted_at || !doc.path) {
      message.orphaned = true;
      return message;
    }
    const anchor = thread.anchor;
    this.docs.withYDoc(doc.id, (ydoc) => {
      const view = ydoc ? viewFromYDoc(ydoc) : viewFromMarkdown(doc.content);
      const located = locate(view, anchor);
      if (!located) {
        message.orphaned = true;
        return;
      }
      message.quote = located.quote;
      message.context = contextLine(located.prefix, located.quote, located.suffix, located);
      message.headingPath = located.headingPath;
      const source = readFileOrNull(this.docs.abs(doc.path!)) ?? doc.content;
      try {
        message.line = lineOf(source, view.pm, located.from, located.quote);
      } catch {
        message.line = null;
      }
    });
    return message;
  }

  private changedDoc(row: DocRow): InboxChangedDoc {
    const from = this.docs.revisionContent(row.claude_reported_rev);
    const to = row.deleted_at ? '' : (this.docs.headRevision(row.id)?.content ?? row.content);
    const path = row.path ?? row.last_path;
    const diff = from === to ? '' : compactDiff(from, to, { oldName: path, newName: path });
    const stats = lineStats(from, to);
    const result: InboxChangedDoc = { docId: row.id, path, added: stats.added, removed: stats.removed, diff };
    if (row.claude_reported_rev === null) result.created = true;
    if (row.deleted_at) result.deleted = true;
    const rename = this.db.get<{ from_path: string }>(
      "SELECT from_path FROM revisions WHERE doc_id = ? AND kind = 'rename' AND id > coalesce(?, 0) ORDER BY id LIMIT 1",
      row.id,
      row.claude_reported_rev,
    );
    if (rename && rename.from_path !== path && !result.created) result.fromPath = rename.from_path;
    return result;
  }

  // ---------------------------------------------------------------- Claude's actions

  reply(threadId: unknown, body: unknown, resolve: boolean): Thread {
    const id = checkId(threadId, 'threadId');
    this.threads.addMessage(id, 'claude', checkBody(body));
    if (resolve) this.threads.setStatus(id, 'resolved');
    else if (this.threads.get(id).status === 'resolved') this.threads.setStatus(id, 'open');
    this.handleAnswered();
    return this.threads.changed(id);
  }

  resolve(threadId: unknown): Thread {
    const thread = this.threads.setStatus(checkId(threadId, 'threadId'), 'resolved');
    this.events.project();
    return thread;
  }

  /** Marks triggers whose threads all got a Claude reply as handled. */
  private handleAnswered(): void {
    const open = this.db.all<TriggerRow>('SELECT * FROM triggers WHERE delivered_at IS NOT NULL AND handled_at IS NULL');
    const now = nowIso();
    for (const trigger of open) {
      const threads = this.db.all<{ thread_id: number; last: number }>(
        "SELECT thread_id, max(id) AS last FROM messages WHERE trigger_id = ? AND author = 'user' GROUP BY thread_id",
        trigger.id,
      );
      if (!threads.length) continue;
      const answered = threads.every((thread) =>
        this.db.get("SELECT 1 AS x FROM messages WHERE thread_id = ? AND author = 'claude' AND id > ? LIMIT 1", thread.thread_id, thread.last),
      );
      if (answered) {
        this.db.run('UPDATE triggers SET handled_at = ? WHERE id = ?', now, trigger.id);
        this.log(`trigger #${trigger.id} handled`);
      }
    }
    // Triggers without messages (only changed documents) count as handled once every trigger
    // with messages that Claude received together with or after them is answered.
    const lastAnswered = this.db.get<{ at: string | null }>(
      `SELECT max(delivered_at) AS at FROM triggers t WHERE handled_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM messages m WHERE m.trigger_id = t.id)`,
    )?.at;
    const unansweredWithMessages = this.db.get(
      `SELECT 1 AS x FROM triggers t WHERE delivered_at IS NOT NULL AND handled_at IS NULL
         AND EXISTS (SELECT 1 FROM messages m WHERE m.trigger_id = t.id) LIMIT 1`,
    );
    if (lastAnswered && !unansweredWithMessages) {
      this.db.run(
        `UPDATE triggers SET handled_at = ? WHERE delivered_at IS NOT NULL AND handled_at IS NULL AND delivered_at <= ?
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.trigger_id = triggers.id)`,
        now,
        lastAnswered,
      );
    }
    this.afterHandled();
  }

  done(triggerId?: unknown): { handled: number[] } {
    const now = nowIso();
    let handled: number[];
    if (triggerId === undefined || triggerId === null) {
      handled = this.db.all<{ id: number }>('SELECT id FROM triggers WHERE delivered_at IS NOT NULL AND handled_at IS NULL').map((row) => row.id);
      this.db.run('UPDATE triggers SET handled_at = ? WHERE delivered_at IS NOT NULL AND handled_at IS NULL', now);
    } else {
      const id = checkId(triggerId, 'triggerId');
      if (!this.db.get('SELECT 1 AS x FROM triggers WHERE id = ?', id)) throw notFound(`trigger ${id}`);
      this.db.run('UPDATE triggers SET delivered_at = coalesce(delivered_at, ?), handled_at = coalesce(handled_at, ?) WHERE id = ?', now, now, id);
      handled = [id];
    }
    for (const id of handled) this.log(`trigger #${id} handled`);
    this.afterHandled();
    return { handled };
  }

  private afterHandled(): void {
    if (this.status().state !== 'working') this.db.setMeta('status_line', '');
    this.events.project();
  }

  setStatus(statusLine: unknown): ClaudeStatus {
    if (statusLine !== null && statusLine !== undefined && typeof statusLine !== 'string') throw badRequest('statusLine must be a string or null');
    this.db.setMeta('status_line', typeof statusLine === 'string' ? statusLine.replace(/\s+/g, ' ').trim().slice(0, 300) : '');
    this.events.project();
    return this.status();
  }

  /** Claude opens a thread; an anchored one requires the quote to occur exactly once. */
  async ask(pathInput: unknown, quote: unknown, body: unknown): Promise<Thread> {
    const text = checkBody(body);
    if (pathInput === null || pathInput === undefined) {
      if (quote) throw badRequest('a project-level thread cannot have a quote');
      const threadId = this.threads.create(null, null, 'claude');
      this.threads.addMessage(threadId, 'claude', text);
      this.events.project();
      return this.threads.changed(threadId);
    }
    const rel = normalizeRelPath(pathInput);
    if (!rel.endsWith('.md')) throw badRequest(`${rel} is not a Markdown document`);
    const doc = await this.docs.syncFile(rel);
    if (!doc) throw new ApiFailure(404, 'not-found', `${rel} does not exist`);
    let anchor: Thread['anchor'] = null;
    if (typeof quote === 'string' && quote.trim()) {
      const { ydoc, release } = await this.openDocument(doc.id);
      try {
        const view = viewFromYDoc(ydoc);
        const found = lookupQuote(view.pm, quote);
        if (found.status !== 'found') {
          throw new ApiFailure(409, found.status === 'ambiguous' ? 'quote-ambiguous' : 'quote-not-found', `quote ${found.status === 'ambiguous' ? 'is ambiguous' : 'not found'} in ${rel}`, {
            candidates: found.candidates,
          });
        }
        const context = quoteAt(view.pm, found.from!, found.to!);
        anchor = {
          relStart: relPosJson(view, found.from!),
          relEnd: relPosJson(view, found.to!),
          ...context,
          headingPath: headingPath(view.pm, found.from!),
        };
      } finally {
        await release();
      }
    } else if (quote !== undefined && quote !== null && typeof quote !== 'string') {
      throw badRequest('quote must be a string');
    }
    const threadId = this.threads.create(doc.id, anchor, 'claude');
    this.threads.addMessage(threadId, 'claude', text);
    this.events.project();
    return this.threads.changed(threadId);
  }

  diff(query: { rev?: string; path?: string }): ClaudeDiffResponse {
    if (query.rev) {
      const detail = this.docs.revisionDetail(checkId(query.rev, 'rev'));
      const diff = compactDiff(detail.previousContent, detail.content, { oldName: detail.path, newName: detail.path });
      return { path: detail.path, fromRev: detail.previousRev, toRev: detail.id, ...lineStats(detail.previousContent, detail.content), diff };
    }
    if (!query.path) throw badRequest('rev or path is required');
    const rel = normalizeRelPath(query.path);
    const doc = this.docs.getDocByPath(rel) ?? this.db.get<DocRow>('SELECT * FROM docs WHERE path IS NULL AND last_path = ? ORDER BY deleted_at DESC LIMIT 1', rel);
    if (!doc) throw notFound(`document ${rel}`);
    let fromRev = doc.claude_reported_rev;
    let toRev = this.docs.headRevision(doc.id)?.id ?? null;
    if (doc.announced_to_rev !== null) {
      fromRev = doc.announced_from_rev;
      toRev = doc.announced_to_rev;
    }
    const from = this.docs.revisionContent(fromRev);
    const to = toRev === null ? '' : this.docs.revisionContent(toRev);
    const diff = from === to ? '' : compactDiff(from, to, { oldName: rel, newName: rel });
    return { path: rel, fromRev, toRev, ...lineStats(from, to), diff };
  }

  /**
   * Open threads with a user message after Claude's last message that was delivered to Claude
   * (later collected messages do not hide it): answers Claude still owes.
   */
  unanswered(threads: Thread[]): Thread[] {
    return threads.filter((thread) => {
      if (thread.status !== 'open') return false;
      const lastClaude = thread.messages.reduce((last, message) => (message.author === 'claude' ? message.id : last), 0);
      return Boolean(
        this.db.get(
          `SELECT 1 AS x FROM messages m JOIN triggers t ON t.id = m.trigger_id
           WHERE m.thread_id = ? AND m.author = 'user' AND m.id > ? AND t.delivered_at IS NOT NULL LIMIT 1`,
          thread.id,
          lastClaude,
        ),
      );
    });
  }

  /** A thread with its anchor located in the current document (`context`), for the CLI. */
  withContext(thread: Thread): Thread {
    if (!thread.anchor) return { ...thread, context: null };
    const anchor = thread.anchor;
    const doc = thread.docId === null ? undefined : this.docs.getDoc(thread.docId);
    if (!doc || doc.deleted_at) return { ...thread, context: anchorContext(null, anchor), orphaned: true };
    return this.docs.withYDoc(doc.id, (ydoc) => {
      const located = locate(ydoc ? viewFromYDoc(ydoc) : viewFromMarkdown(doc.content), anchor);
      if (!located) return { ...thread, context: anchorContext(null, anchor), orphaned: true };
      return { ...thread, context: contextLine(located.prefix, located.quote, located.suffix, located), orphaned: false };
    });
  }

  overview(url: string, project: ProjectInfo): ClaudeOverviewResponse {
    const openThreads = Number(this.db.get<{ n: number }>("SELECT count(*) AS n FROM threads WHERE status = 'open'")?.n ?? 0);
    const unreportedPaths = this.docs.unreportedDocs().map((row) => row.path ?? row.last_path);
    return { url, project, openThreads, unreportedPaths };
  }

  close(): void {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this.watchers.clear();
  }
}

function checkId(value: unknown, name: string): number {
  const id = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isInteger(id) || id <= 0) throw badRequest(`${name} must be a positive integer`);
  return id;
}
