import type { Anchor, Author, Message, RelPosJson, Thread, ThreadStatus } from '../shared/api.ts';
import type { Db } from './db.ts';
import type { EventHub } from './events.ts';
import type { DocStore } from './store.ts';
import { badRequest, notFound, nowIso } from './util.ts';

interface ThreadRow {
  id: number;
  doc_id: number | null;
  status: ThreadStatus;
  anchor: string | null;
  created_by: Author;
  created_at: string;
  resolved_at: string | null;
  path: string | null;
}

export interface MessageRow {
  id: number;
  thread_id: number;
  author: Author;
  body: string;
  created_at: string;
  trigger_id: number | null;
  read_at: string | null;
}

const MAX_BODY = 100_000;
const THREAD_SELECT = 'SELECT t.*, coalesce(d.path, d.last_path) AS path FROM threads t LEFT JOIN docs d ON d.id = t.doc_id';

export function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    threadId: row.thread_id,
    author: row.author,
    body: row.body,
    createdAt: row.created_at,
    collected: row.author === 'user' && row.trigger_id === null,
    unread: row.author === 'claude' && row.read_at === null,
  };
}

export function checkBody(body: unknown): string {
  if (typeof body !== 'string' || !body.trim()) throw badRequest('message body is empty');
  if (body.length > MAX_BODY) throw badRequest('message body is too long');
  return body;
}

function relPos(value: unknown): RelPosJson | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RelPosJson) : null;
}

const str = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : '');

/** Validates an anchor sent by a client. */
export function checkAnchor(value: unknown): Anchor | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw badRequest('anchor must be an object or null');
  const input = value as Record<string, unknown>;
  const quote = str(input.quote, 500);
  if (!quote.trim()) throw badRequest('anchor.quote is empty');
  return {
    relStart: relPos(input.relStart),
    relEnd: relPos(input.relEnd),
    quote,
    prefix: str(input.prefix, 200),
    suffix: str(input.suffix, 200),
    headingPath: Array.isArray(input.headingPath) ? input.headingPath.filter((item): item is string => typeof item === 'string').slice(0, 20) : [],
  };
}

/** Threads and messages. Triggers live in ClaudeService. */
export class ThreadStore {
  private readonly db: Db;
  private readonly docs: DocStore;
  private readonly events: EventHub;

  constructor(db: Db, docs: DocStore, events: EventHub) {
    this.db = db;
    this.docs = docs;
    this.events = events;
  }

  private toThread(row: ThreadRow): Thread {
    const messages = this.db.all<MessageRow>('SELECT * FROM messages WHERE thread_id = ? ORDER BY id', row.id).map(toMessage);
    return {
      id: row.id,
      docId: row.doc_id,
      path: row.path,
      status: row.status,
      anchor: row.anchor ? (JSON.parse(row.anchor) as Anchor) : null,
      createdBy: row.created_by,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
      messages,
    };
  }

  get(id: number): Thread {
    const row = this.db.get<ThreadRow>(`${THREAD_SELECT} WHERE t.id = ?`, id);
    if (!row) throw notFound(`thread ${id}`);
    return this.toThread(row);
  }

  /** `docId`: undefined = all threads, null = project-level threads only. */
  list(filter: { docId?: number | null; status?: ThreadStatus }): Thread[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.docId === null) where.push('t.doc_id IS NULL');
    else if (filter.docId !== undefined) {
      where.push('t.doc_id = ?');
      params.push(filter.docId);
    }
    if (filter.status) {
      where.push('t.status = ?');
      params.push(filter.status);
    }
    const sql = `${THREAD_SELECT}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY t.id`;
    return this.db.all<ThreadRow>(sql, ...params).map((row) => this.toThread(row));
  }

  create(docId: number | null, anchor: Anchor | null, author: Author): number {
    if (docId !== null) this.docs.requireDoc(docId);
    if (docId === null && anchor) throw badRequest('a project-level thread cannot have an anchor');
    return this.db.run(
      'INSERT INTO threads (doc_id, status, anchor, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
      docId,
      'open',
      anchor ? JSON.stringify(anchor) : null,
      author,
      nowIso(),
    ).lastInsertRowid;
  }

  addMessage(threadId: number, author: Author, body: string): number {
    this.get(threadId);
    return this.db.run('INSERT INTO messages (thread_id, author, body, created_at) VALUES (?, ?, ?, ?)', threadId, author, body, nowIso()).lastInsertRowid;
  }

  setStatus(threadId: number, status: ThreadStatus): Thread {
    this.get(threadId);
    this.db.run('UPDATE threads SET status = ?, resolved_at = ? WHERE id = ?', status, status === 'resolved' ? nowIso() : null, threadId);
    return this.changed(threadId);
  }

  markRead(threadId: number): Thread {
    this.get(threadId);
    this.db.run("UPDATE messages SET read_at = ? WHERE thread_id = ? AND author = 'claude' AND read_at IS NULL", nowIso(), threadId);
    return this.changed(threadId);
  }

  updateAnchor(threadId: number, anchor: Anchor): Thread {
    const thread = this.get(threadId);
    if (thread.docId === null) throw badRequest('a project-level thread cannot have an anchor');
    this.db.run('UPDATE threads SET anchor = ? WHERE id = ?', JSON.stringify(anchor), threadId);
    return this.changed(threadId);
  }

  /** Emits the thread to the UI and returns it. */
  changed(threadId: number): Thread {
    const thread = this.get(threadId);
    this.events.thread(thread);
    return thread;
  }

  collectedCount(): number {
    return Number(this.db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE author = 'user' AND trigger_id IS NULL")?.n ?? 0);
  }
}
