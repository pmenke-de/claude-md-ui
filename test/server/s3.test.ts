import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InboxResponse, RevisionListResponse, Thread, ThreadListResponse } from '../../src/shared/api.ts';
import { formatInbox, formatLog } from '../../src/cli/format.ts';
import { Db } from '../../src/server/db.ts';
import { createServer } from '../../src/server/server.ts';
import { applyMarkdownToYDoc, yDocToMarkdown } from '../../src/shared/ydoc.ts';
import { cleanup, connectDoc, FAST, read, startServer, tempProject, waitFor, write } from './helpers.ts';

afterEach(cleanup);

async function conflictingEdit(dir: string, server: Awaited<ReturnType<typeof startServer>>) {
  const { ydoc } = await connectDoc(server, 1);
  applyMarkdownToYDoc(ydoc, '# T\n\nAlpha by user.\n\nBeta.\n');
  await waitFor(() => {
    const live = server.docs.live.get(1);
    return live && yDocToMarkdown(live).includes('Alpha by user');
  }, 'server received the edit');
  write(dir, 'docs/a.md', '# T\n\nAlpha by Claude.\n\nBeta.\n');
  await waitFor(() => yDocToMarkdown(ydoc).includes('Alpha by Claude'), 'merged into browser');
  return ydoc;
}

describe('merge conflicts surfaced to Claude', () => {
  it('records the conflicts on the claude revision, in events, log and inbox note (once)', async () => {
    const dir = tempProject({ 'docs/a.md': '# T\n\nAlpha.\n\nBeta.\n' });
    const server = await startServer(dir, { storeDebounceMs: 10_000, storeMaxDebounceMs: 20_000 });
    await conflictingEdit(dir, server);
    expect(read(dir, 'docs/a.md')).toContain('Alpha by user.');
    expect(read(dir, 'docs/a.md')).toContain('Alpha by Claude.');

    const revs = (await server.api<RevisionListResponse>('GET', '/api/docs/1/revisions')).body.revisions;
    expect(revs[0]).toMatchObject({ author: 'claude', conflicts: 1 });
    expect(revs[1].conflicts).toBeUndefined();
    expect(formatLog([revs[0]], (p) => p)).toContain('(1 merge conflict: both versions kept)');

    // nothing to deliver yet: the note rides on the next inbox
    await server.api<Thread>('POST', '/api/threads', { docId: 1, anchor: null, body: 'Schau mal', send: true });
    const peek = (await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox?peek=1')).body;
    expect(peek.mergeConflicts).toEqual([{ revId: revs[0].id, path: 'a.md', conflicts: 1 }]);
    const again = (await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox?peek=1')).body;
    expect(again.triggerIds).toEqual(peek.triggerIds);
    expect(again.messages).toHaveLength(1);

    const inbox = (await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox')).body;
    const text = formatInbox(inbox, (p) => `docs/${p}`);
    expect(text.split('\n')[0]).toBe(
      'note: your change to docs/a.md overlapped with unsaved edits by the user in 1 place; both versions were kept one after the other — check the document',
    );
    expect((await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox?peek=1')).body.triggerIds).toEqual([]);

    await server.api<Thread>('POST', '/api/threads', { docId: 1, anchor: null, body: 'Nochmal', send: true });
    const next = (await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox')).body;
    expect(next.mergeConflicts).toBeUndefined();
  });

  it('migrates a database created before the conflicts column', () => {
    const dir = tempProject();
    const file = path.join(dir, 'db.sqlite');
    new Db(file).close();
    const raw = new Db(file);
    raw.raw.exec('ALTER TABLE docs DROP COLUMN pending_rev; ALTER TABLE revisions DROP COLUMN conflicts; PRAGMA user_version = 2');
    raw.close();
    const migrated = new Db(file);
    expect(migrated.all<{ name: string }>('PRAGMA table_info(revisions)').some((column) => column.name === 'conflicts')).toBe(true);
    migrated.close();
  });
});

describe('threads --unanswered (server side)', () => {
  it('lists open threads whose last message is a delivered user message', async () => {
    const dir = tempProject({ 'docs/a.md': '# T\n' });
    const server = await startServer(dir);
    const delivered = (await server.api<Thread>('POST', '/api/threads', { docId: 1, anchor: null, body: 'one', send: true })).body;
    const collected = (await server.api<Thread>('POST', '/api/threads', { docId: 1, anchor: null, body: 'two', send: false })).body;
    const list = async () => (await server.claudeApi<ThreadListResponse>('GET', '/api/claude/threads?unanswered=1')).body.threads.map((t) => t.id);
    expect(await list()).toEqual([]);
    await server.claudeApi('GET', '/api/claude/inbox');
    expect(await list()).toEqual([delivered.id]);
    expect(collected.id).not.toBe(delivered.id);
    await server.claudeApi('POST', '/api/claude/reply', { threadId: delivered.id, body: 'ok' });
    expect(await list()).toEqual([]);
  });
});

describe('server log', () => {
  it('logs lifecycle and trigger events, not edits', async () => {
    const dir = tempProject({ 'docs/a.md': '# T\n\nAlpha.\n' });
    const lines: string[] = [];
    const server = await createServer({ projectDir: dir, port: 0, timings: FAST, webDir: path.join(dir, 'no-web'), log: (line) => lines.push(line) });
    try {
      const origin = `http://localhost:${server.port}`;
      const post = (p: string, body: unknown, headers: Record<string, string>) =>
        fetch(`http://127.0.0.1:${server.port}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
      await post('/api/threads', { docId: 1, anchor: null, body: 'hi', send: true }, { Origin: origin });
      await fetch(`http://127.0.0.1:${server.port}/api/claude/inbox`, { headers: { 'X-CMU-Client': 'cli' } });
      await post('/api/claude/done', {}, { 'X-CMU-Client': 'cli' });
      write(dir, 'docs/a.md', '# T\n\nAlpha 2.\n');
      await waitFor(() => lines.some((line) => line.startsWith('external change: a.md')), 'external change logged');
    } finally {
      await server.close();
    }
    expect(lines[0]).toMatch(/^started claude-md-ui \d+\.\d+\.\d+ on http:\/\/localhost:\d+\/ \(docs: .*docs\)$/);
    expect(lines).toContain('trigger #1 created (1 message(s), 0 changed document(s))');
    expect(lines).toContain('trigger #1 delivered');
    expect(lines).toContain('trigger #1 handled');
    expect(lines.at(-1)).toBe('stopped');
  });
});

describe('ignored directories', () => {
  it('neither scans nor watches node_modules, build, target, dist or dot-directories', async () => {
    const dir = tempProject({ 'a.md': '# A\n', 'node_modules/x/readme.md': 'x', 'build/b.md': 'b', 'sub/.git/c.md': 'c' });
    const server = await createServer({ projectDir: dir, docsDir: '.', port: 0, timings: FAST, webDir: path.join(dir, 'no-web') });
    try {
      expect(server.docs.listMarkdownFiles()).toEqual(['a.md']);
      const watched = (server.docs as unknown as { watcher: { getWatched(): Record<string, string[]> } }).watcher.getWatched();
      expect(Object.keys(watched).filter((key) => /node_modules|build|\.git/.test(key))).toEqual([]);
    } finally {
      await server.close();
    }
    expect(fs.existsSync(path.join(dir, 'node_modules'))).toBe(true);
  });
});
