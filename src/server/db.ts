import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

const MIGRATIONS: string[] = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE docs (
    id INTEGER PRIMARY KEY,
    path TEXT UNIQUE,
    last_path TEXT NOT NULL,
    title TEXT,
    content TEXT NOT NULL,
    file_hash TEXT,
    ystate BLOB,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    trash_path TEXT,
    user_seen_rev INTEGER,
    claude_reported_rev INTEGER,
    announced_from_rev INTEGER,
    announced_to_rev INTEGER
  );
  CREATE TABLE revisions (
    id INTEGER PRIMARY KEY,
    doc_id INTEGER NOT NULL REFERENCES docs(id),
    author TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    content TEXT NOT NULL,
    added INTEGER NOT NULL,
    removed INTEGER NOT NULL,
    from_path TEXT,
    to_path TEXT,
    open INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX revisions_doc ON revisions(doc_id, id);
  CREATE INDEX revisions_updated ON revisions(updated_at);
  CREATE TABLE threads (
    id INTEGER PRIMARY KEY,
    doc_id INTEGER REFERENCES docs(id),
    status TEXT NOT NULL,
    anchor TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );
  CREATE INDEX threads_doc ON threads(doc_id);
  CREATE TABLE triggers (
    id INTEGER PRIMARY KEY,
    created_at TEXT NOT NULL,
    delivered_at TEXT,
    handled_at TEXT
  );
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    thread_id INTEGER NOT NULL REFERENCES threads(id),
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    trigger_id INTEGER REFERENCES triggers(id),
    read_at TEXT
  );
  CREATE INDEX messages_thread ON messages(thread_id, id);
  CREATE INDEX messages_trigger ON messages(trigger_id);
  CREATE INDEX messages_created ON messages(created_at);
  CREATE VIRTUAL TABLE messages_fts USING fts5(body, content='messages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
  END;
  CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
  END;
  CREATE TRIGGER messages_au AFTER UPDATE OF body ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
    INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
  END;
  CREATE VIRTUAL TABLE docs_fts USING fts5(path, content, tokenize='unicode61 remove_diacritics 2');
  `,
  `
  ALTER TABLE revisions ADD COLUMN reverted_to INTEGER;
  `,
  `
  ALTER TABLE revisions ADD COLUMN conflicts INTEGER;
  `,
  `
  ALTER TABLE docs ADD COLUMN pending_rev INTEGER;
  UPDATE docs SET pending_rev = (SELECT r.id FROM revisions r WHERE r.doc_id = docs.id ORDER BY r.id DESC LIMIT 1)
   WHERE EXISTS (
     SELECT 1 FROM revisions r WHERE r.id = (SELECT max(id) FROM revisions WHERE doc_id = docs.id)
       AND r.author = 'user' AND r.kind = 'edit' AND r.content <> docs.content);
  `,
];

export type Row = Record<string, SQLInputValue>;

/** Thin wrapper around node:sqlite with cached statements and schema migrations. */
export class Db {
  readonly raw: DatabaseSync;
  private readonly statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    const version = Number((this.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.transaction(() => {
        this.raw.exec(MIGRATIONS[v]);
        this.raw.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  private stmt(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.raw.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.stmt(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.stmt(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
    const result = this.stmt(sql).run(...params);
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  private depth = 0;

  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      return result;
    } catch (error) {
      this.raw.exec('ROLLBACK');
      throw error;
    } finally {
      this.depth--;
    }
  }

  getMeta(key: string): string | null {
    return this.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.run('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }

  close(): void {
    this.statements.clear();
    this.raw.close();
  }
}

/** Turns free text into an FTS5 query: every word must occur, the last one as a prefix. */
export function ftsQuery(text: string): string | null {
  const words = text.split(/\s+/).map((word) => word.replace(/["*^():]/g, '')).filter(Boolean);
  if (!words.length) return null;
  return words.map((word, index) => `"${word}"${index === words.length - 1 ? '*' : ''}`).join(' ');
}
