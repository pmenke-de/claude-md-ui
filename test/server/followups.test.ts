import { afterEach, describe, expect, it } from 'vitest';
import type { InboxResponse, Thread, ThreadListResponse, TreeResponse } from '../../src/shared/api.ts';
import { formatInbox } from '../../src/cli/format.ts';
import { applyMarkdownToYDoc } from '../../src/shared/ydoc.ts';
import { cleanup, connectDoc, read, startServer, tempProject, waitFor, write } from './helpers.ts';

afterEach(cleanup);

describe('threads --unanswered', () => {
  it('keeps a thread with a delivered question when a follow-up is only collected', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n\nText here.\n' });
    const server = await startServer(dir);
    const list = async () => (await server.claudeApi<ThreadListResponse>('GET', '/api/claude/threads?unanswered=1')).body.threads.map((t) => t.id);
    const thread = (await server.api<Thread>('POST', '/api/threads', { docId: null, anchor: null, body: 'Frage A', send: true })).body;
    await server.claudeApi('GET', '/api/claude/inbox');
    expect(await list()).toEqual([thread.id]);
    await server.api('POST', `/api/threads/${thread.id}/messages`, { body: 'Nachtrag B', send: false });
    expect(await list()).toEqual([thread.id]);
    await server.claudeApi('POST', '/api/claude/reply', { threadId: thread.id, body: 'Antwort' });
    expect(await list()).toEqual([]);
    // a collected message after the reply is not owed yet
    await server.api('POST', `/api/threads/${thread.id}/messages`, { body: 'Noch was', send: false });
    expect(await list()).toEqual([]);
  });
});

describe('cmu inbox --last', () => {
  it('re-reads the last delivered inbox with diffs and conflict notes, changing nothing', async () => {
    const dir = tempProject({ 'docs/a.md': '# T\n\nAlpha.\n\nBeta.\n' });
    const server = await startServer(dir, { storeDebounceMs: 10_000, storeMaxDebounceMs: 20_000 });
    expect((await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox?last=1')).body).toEqual({ triggerIds: [], messages: [], changedDocs: [] });

    const { ydoc } = await connectDoc(server, 1);
    applyMarkdownToYDoc(ydoc, '# T\n\nAlpha by user.\n\nBeta.\n');
    await waitFor(() => server.docs.live.get(1), 'loaded');
    write(dir, 'docs/a.md', '# T\n\nAlpha by Claude.\n\nBeta.\n');
    await waitFor(() => read(dir, 'docs/a.md').includes('Alpha by user.'), 'merged');
    await server.api<Thread>('POST', '/api/threads', { docId: 1, anchor: null, body: 'Schau mal', send: true });

    const delivered = (await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox')).body;
    expect(delivered.mergeConflicts).toHaveLength(1);
    expect(delivered.changedDocs).toHaveLength(1);
    const last = (await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox?last=1')).body;
    const { deliveredAt, ...rest } = last;
    expect(rest).toEqual(delivered);
    expect(Date.parse(deliveredAt!)).not.toBeNaN();
    expect((await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox?last=1')).body).toEqual(last);
    expect((await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox?peek=1')).body.triggerIds).toEqual([]);
    expect(server.claude.status().state).toBe('working');

    const text = formatInbox(last, (p) => `docs/${p}`);
    expect(text.split('\n')[0]).toBe(`(again: the inbox delivered at ${deliveredAt})`);
    expect(text).toContain('note: your change to docs/a.md overlapped');
    expect(text).toContain('user: Schau mal');
  });
});

describe('DocInfo.openThreads', () => {
  it('counts resolved threads with unread Claude messages until they are read', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    const server = await startServer(dir);
    const count = async () => (await server.api<TreeResponse>('GET', '/api/tree')).body.docs[0].openThreads;
    const thread = (await server.api<Thread>('POST', '/api/threads', { docId: 1, anchor: null, body: 'Frage', send: true })).body;
    expect(await count()).toBe(1);
    await server.claudeApi('POST', '/api/claude/reply', { threadId: thread.id, body: 'Erledigt', resolve: true });
    expect(await count()).toBe(1);
    await server.api('POST', `/api/threads/${thread.id}/read`);
    expect(await count()).toBe(0);
  });
});
