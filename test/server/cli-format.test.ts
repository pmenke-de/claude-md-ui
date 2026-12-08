import { afterEach, describe, expect, it } from 'vitest';
import { formatInbox, formatThread, RECENT_DELIVERY_MS, terminalSafe } from '../../src/cli/format.ts';
import type { InboxResponse, Thread } from '../../src/shared/api.ts';
import { cleanup, startServer, tempProject } from './helpers.ts';

afterEach(cleanup);

const same = (rel: string) => rel;

describe('terminal output', () => {
  it('strips ANSI sequences and control characters but keeps newlines and tabs', () => {
    expect(terminalSafe('a\u001b[31mred\u001b[0m b\u001b]0;title\u0007c\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\ d\u0007e\rf\u0000g\u009bh\u0085i\tj\nk\u001bcl')).toBe(
      'ared bclink defghi\tj\nkl',
    );
  });

  it('is applied to message bodies, quotes and paths in the inbox and threads', () => {
    const inbox: InboxResponse = {
      triggerIds: [3],
      messages: [
        {
          threadId: 7,
          messageId: 1,
          path: 'a\u001b[2J.md',
          line: 2,
          headingPath: ['H\u001b[1m'],
          quote: 'q\u001b[31m',
          context: null,
          body: 'hello\u001b[0m\nsecond\u0007 line',
          createdAt: new Date().toISOString(),
          newThread: true,
          previous: null,
          earlierMessages: 0,
        } as unknown as InboxResponse['messages'][number],
      ],
      changedDocs: [],
    };
    const text = formatInbox(inbox, same);
    expect(text).toBe(terminalSafe(text));
    expect(text).not.toContain('\u001b');
    expect(text).toContain('a.md:2 › H');
    expect(text).toContain('user: hello\n    second line');

    const thread = {
      id: 7,
      docId: 1,
      path: 'x\u001b[1m.md',
      status: 'open',
      anchor: { quote: 'q\u001b[0m', prefix: '', suffix: '', headingPath: [] },
      context: null,
      createdBy: 'user',
      messages: [{ id: 1, author: 'user', body: 'b\u001b[31mody', createdAt: new Date().toISOString(), collected: false }],
    } as unknown as Thread;
    const printed = formatThread(thread, same);
    expect(printed).not.toContain('\u001b');
    expect(printed).toContain('x.md');
    expect(printed).toContain('body');
  });
});

describe('empty inbox', () => {
  it('says when another cmu inbox has just read the trigger', async () => {
    const empty: InboxResponse = { triggerIds: [], messages: [], changedDocs: [] };
    const now = Date.parse('2026-12-08T10:00:00Z');
    expect(formatInbox(empty, same, undefined, now)).toBe('inbox empty');
    expect(formatInbox({ ...empty, lastDeliveredAt: new Date(now - 2000).toISOString() }, same, undefined, now)).toBe('inbox empty (already read by another cmu inbox)');
    expect(formatInbox({ ...empty, lastDeliveredAt: new Date(now - RECENT_DELIVERY_MS - 1).toISOString() }, same, undefined, now)).toBe('inbox empty');

    const server = await startServer(tempProject({ 'docs/a.md': '# A\n' }));
    expect((await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox')).body.lastDeliveredAt).toBeUndefined();
    await server.api('POST', '/api/threads', { docId: 1, anchor: null, body: 'question', send: true });
    expect((await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox')).body.triggerIds.length).toBe(1);
    const second = (await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox')).body;
    expect(second.triggerIds).toEqual([]);
    expect(formatInbox(second, same)).toBe('inbox empty (already read by another cmu inbox)');
  });
});
