import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '../../src/cli/client.ts';
import type {
  ApiError,
  ClaudeDiffResponse,
  ClaudeDoneResponse,
  ClaudeOverviewResponse,
  InboxResponse,
  ProjectInfo,
  SearchResponse,
  Thread,
  TriggerResponse,
  WatchEvent,
} from '../../src/shared/api.ts';
import { applyMarkdownToYDoc, yDocToMarkdown } from '../../src/shared/ydoc.ts';
import { cleanup, connectDoc, read, startServer, tempProject, waitFor, write } from './helpers.ts';

afterEach(cleanup);

const TECH = [
  '# Technik',
  '',
  'Intro.',
  '',
  '## ACD-Anbindung',
  '',
  'Der Standardport ist 520 laut Handbuch.',
  '',
  'Weitere Details folgen hier.',
  '',
  'Port 520 again, and port 520 once more.',
  '',
].join('\n');

const anchorFor = (quote: string, prefix: string, suffix: string) => ({ relStart: null, relEnd: null, quote, prefix, suffix, headingPath: [] });

describe('Claude loop', () => {
  it('collects, sends, wakes Claude, delivers the inbox and handles the trigger on reply', async () => {
    const dir = tempProject({ 'docs/05-technik.md': TECH, 'docs/plan.md': '# Plan\n\nLang.\n' });
    const server = await startServer(dir, {}, { writeServerJson: true });
    const client = new Client(dir);
    const state = async () => (await server.api<ProjectInfo>('GET', '/api/project')).body;
    expect((await state()).claude.state).toBe('offline');

    // nothing to report yet
    expect((await server.api<TriggerResponse>('POST', '/api/trigger')).body.triggerId).toBeNull();

    // a collected message on the whole document
    const collected = await server.api<Thread>('POST', '/api/threads', { docId: 2, anchor: null, body: 'Bitte kürzen.', send: false });
    expect(collected.body.messages[0].collected).toBe(true);
    expect((await state()).collectedMessages).toBe(1);

    // the user edits the technik document in the browser
    const { ydoc } = await connectDoc(server, 1);
    applyMarkdownToYDoc(ydoc, TECH.replace('Weitere Details folgen hier.', 'Weitere Details folgen hier.\n\nNeue Zeile vom Nutzer.'));
    await waitFor(() => read(dir, 'docs/05-technik.md').includes('Neue Zeile'), 'browser edit stored');

    // Claude waits
    const events: WatchEvent[] = [];
    const waiting = client.watch((event) => {
      events.push(event);
      return true;
    });
    await waitFor(async () => (await state()).claude.state === 'listening', 'listening');

    const sent = await server.api<Thread>('POST', '/api/threads', {
      docId: 1,
      anchor: anchorFor('520', 'Der Standardport ist ', ' laut Handbuch'),
      body: 'Warum 520?',
      send: true,
    });
    expect(sent.body.messages[0].collected).toBe(false);
    await waiting;
    expect(events).toEqual([{ type: 'trigger', triggerIds: [1], messages: 2, changedDocs: 1 }]);

    const inbox = (await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox')).body;
    expect(inbox.triggerIds).toEqual([1]);
    const byThread = Object.fromEntries(inbox.messages.map((message) => [message.threadId, message]));
    expect(byThread[sent.body.id]).toMatchObject({
      path: '05-technik.md',
      quote: '520',
      line: 7,
      headingPath: ['Technik', 'ACD-Anbindung'],
      newThread: true,
      body: 'Warum 520?',
    });
    expect(byThread[sent.body.id].context).toBe('Der Standardport ist [520] laut Handbuch.');
    expect(byThread[sent.body.id]).toMatchObject({ earlierMessages: 0, previous: null });
    expect(byThread[collected.body.id]).toMatchObject({ path: 'plan.md', quote: null, line: null, body: 'Bitte kürzen.' });
    expect(inbox.changedDocs).toHaveLength(1);
    expect(inbox.changedDocs[0]).toMatchObject({ path: '05-technik.md', added: 2, removed: 0 });
    expect(inbox.changedDocs[0].diff).toContain('+Neue Zeile vom Nutzer.');

    // delivered: the inbox is empty now, Claude is working
    expect((await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox')).body.triggerIds).toEqual([]);
    expect((await state()).claude.state).toBe('working');
    expect((await state()).unreportedDocs).toBe(0);

    // the announced diff stays available
    const diff = (await server.claudeApi<ClaudeDiffResponse>('GET', '/api/claude/diff?path=05-technik.md&unreported=1')).body;
    expect(diff.diff).toContain('+Neue Zeile vom Nutzer.');

    await server.claudeApi('POST', '/api/claude/status', { statusLine: 'kürze plan.md' });
    expect((await state()).claude.statusLine).toBe('kürze plan.md');

    await server.claudeApi('POST', '/api/claude/reply', { threadId: sent.body.id, body: 'Laut Handbuch Kap. 4.' });
    expect((await state()).claude.state).toBe('working');
    const reply = await server.claudeApi<Thread>('POST', '/api/claude/reply', { threadId: collected.body.id, body: 'Gekürzt.', resolve: true });
    expect(reply.body.status).toBe('resolved');
    expect(reply.body.messages[1]).toMatchObject({ author: 'claude', unread: true });
    const after = await state();
    expect(after.claude.state).toBe('listening');
    expect(after.claude.statusLine).toBeNull();
    await waitFor(async () => (await state()).claude.state === 'offline', 'grace period over');

    const read1 = await server.api<Thread>('POST', `/api/threads/${collected.body.id}/read`);
    expect(read1.body.messages[1].unread).toBe(false);
  });

  it('announces pending triggers when a watcher connects and handles change-only triggers with done', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    const server = await startServer(dir, {}, { writeServerJson: true });
    await server.api('POST', '/api/docs', { path: 'b.md', content: '# B\n' });
    const trigger = (await server.api<TriggerResponse>('POST', '/api/trigger')).body;
    expect(trigger).toMatchObject({ triggerId: 1, messages: 0, changedDocs: 1 });
    expect(trigger.claude.pendingTriggers).toBe(1);
    const events: WatchEvent[] = [];
    await new Client(dir).watch((event) => {
      events.push(event);
      return true;
    });
    expect(events[0].triggerIds).toEqual([1]);
    const inbox = (await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox')).body;
    expect(inbox.changedDocs[0]).toMatchObject({ path: 'b.md', created: true, added: 1 });
    const done = (await server.claudeApi<ClaudeDoneResponse>('POST', '/api/claude/done', {})).body;
    expect(done.handled).toEqual([1]);
    expect(done.claude.state).not.toBe('working');
  });

  it('lets Claude ask about a quote, rejecting ambiguous and missing quotes', async () => {
    const dir = tempProject({ 'docs/05-technik.md': TECH });
    const server = await startServer(dir);
    const ok = await server.claudeApi<Thread>('POST', '/api/claude/ask', { path: '05-technik.md', quote: 'Weitere Details', body: 'Welche?' });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ createdBy: 'claude', status: 'open' });
    expect(ok.body.anchor).toMatchObject({ quote: 'Weitere Details', headingPath: ['Technik', 'ACD-Anbindung'] });
    expect(ok.body.anchor!.relStart).not.toBeNull();
    expect(ok.body.messages[0]).toMatchObject({ author: 'claude', unread: true });

    const ambiguous = await server.claudeApi<ApiError>('POST', '/api/claude/ask', { path: '05-technik.md', quote: '520', body: 'x' });
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.body.code).toBe('quote-ambiguous');
    expect(ambiguous.body.candidates).toHaveLength(3);
    expect(ambiguous.body.candidates![0]).toContain('[520]');

    const missing = await server.claudeApi<ApiError>('POST', '/api/claude/ask', { path: '05-technik.md', quote: 'Weitere Fakten', body: 'x' });
    expect(missing.body.code).toBe('quote-not-found');
    expect(missing.body.candidates![0]).toContain('[Weitere]');

    const project = await server.claudeApi<Thread>('POST', '/api/claude/ask', { path: null, body: 'Allgemeine Frage' });
    expect(project.body).toMatchObject({ docId: null, path: null, anchor: null });

    // the stored relative positions follow an external edit inside and above the anchor
    const { ydoc } = await connectDoc(server, 1);
    write(dir, 'docs/05-technik.md', TECH.replace('Intro.', 'Intro.\n\nNeu.').replace('Weitere Details', 'Weitere wichtige Details'));
    await waitFor(() => yDocToMarkdown(ydoc).includes('wichtige'), 'external edit applied');
    const user = await server.api<Thread>('POST', `/api/threads/${ok.body.id}/messages`, { body: 'Siehe oben', send: true });
    expect(user.status).toBe(200);
    const inbox = (await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox')).body;
    expect(inbox.messages[0]).toMatchObject({ threadId: ok.body.id, newThread: false, line: 11, quote: 'Weitere wichtige Details' });
    expect(inbox.messages[0].context).toBe('[Weitere wichtige Details] folgen hier.');
    expect(inbox.messages[0]).toMatchObject({ earlierMessages: 1, previous: { author: 'claude', body: 'Welche?' } });
    const located = (await server.claudeApi<Thread>('GET', `/api/claude/threads/${ok.body.id}`)).body;
    expect(located.context).toBe('[Weitere wichtige Details] folgen hier.');
  });

  it('searches messages and documents', async () => {
    const dir = tempProject({ 'docs/a.md': '# Alpha\n\nDer Größenvergleich steht hier.\n' });
    const server = await startServer(dir);
    await server.api('POST', '/api/threads', { docId: 1, anchor: null, body: 'Was ist mit der Größe?', send: false });
    const hits = (await server.api<SearchResponse>('GET', `/api/search?q=${encodeURIComponent('größ')}`)).body.hits;
    expect(hits.find((hit) => hit.type === 'doc')).toMatchObject({ path: 'a.md', line: 3 });
    expect(hits.find((hit) => hit.type === 'message')).toMatchObject({ threadId: 1, author: 'user' });
    const activity = (await server.api<{ items: { type: string }[] }>('GET', '/api/activity')).body.items;
    expect(activity.map((item) => item.type)).toEqual(['message', 'revision']);
  });
});

describe('Claude side details', () => {
  it('shows long changed paragraphs word by word and gives an overview', async () => {
    const para = `${'Der Standardport ist 520 laut Handbuch und gilt für alle Clients im internen Netz. '.repeat(3)}Ende.`;
    const dir = tempProject({ 'docs/a.md': `# A\n\n${para}\n` });
    const server = await startServer(dir);
    const { ydoc } = await connectDoc(server, 1);
    applyMarkdownToYDoc(ydoc, `# A\n\n${para.replace('520', '521')}\n`);
    await waitFor(() => read(dir, 'docs/a.md').includes('521'), 'browser edit stored');
    await server.api('POST', '/api/threads', { docId: null, anchor: null, body: 'Projektfrage', send: false });
    const overview = (await server.claudeApi<ClaudeOverviewResponse>('GET', '/api/claude/overview')).body;
    expect(overview).toMatchObject({ url: server.url, openThreads: 1, unreportedPaths: ['a.md'] });
    expect(overview.project.collectedMessages).toBe(1);
    await server.api('POST', '/api/trigger');
    const inbox = (await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox')).body;
    expect(inbox.changedDocs[0]).toMatchObject({ added: 1, removed: 1 });
    const diff = inbox.changedDocs[0].diff;
    expect(diff).toContain('~ Der Standardport ist [-520-]{+521+} laut Handbuch');
    expect(diff).not.toContain(`-${para}`);
  });

  it('limits the quote context to the enclosing block', async () => {
    const dir = tempProject({ 'docs/a.md': '# Plan\n\nDer Standardport ist 520 laut Handbuch.\n\n## Offene Punkte\n\nLizenzfrage.\n' });
    const server = await startServer(dir);
    const whole = await server.claudeApi<Thread>('POST', '/api/claude/ask', { path: 'a.md', quote: 'Lizenzfrage.', body: 'x' });
    expect(whole.body.anchor).toMatchObject({ prefix: '', suffix: '' });
    const inner = await server.claudeApi<Thread>('POST', '/api/claude/ask', { path: 'a.md', quote: '520', body: 'y' });
    expect(inner.body.anchor).toMatchObject({ prefix: 'Der Standardport ist ', suffix: ' laut Handbuch.' });
    const threads = (await server.claudeApi<{ threads: Thread[] }>('GET', '/api/claude/threads')).body.threads;
    expect(threads.map((thread) => thread.context).sort()).toEqual(['Der Standardport ist [520] laut Handbuch.', '[Lizenzfrage.]']);
  });
});

describe('Claude asks about fresh files and sees orphaned anchors', () => {
  it('syncs the file before locating the quote, and fails clearly for a missing file', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n\nAlt.\n' });
    const server = await startServer(dir, { watchDebounceMs: 2000 });
    write(dir, 'docs/a.md', '# A\n\nAlt.\n\nGanz neuer Absatz.\n');
    const asked = await server.claudeApi<Thread>('POST', '/api/claude/ask', { path: 'a.md', quote: 'neuer Absatz', body: 'So?' });
    expect(asked.status).toBe(201);
    expect(asked.body.anchor).toMatchObject({ quote: 'neuer Absatz' });

    write(dir, 'docs/new/b.md', '# B\n\nFrisch geschrieben.\n');
    const fresh = await server.claudeApi<Thread>('POST', '/api/claude/ask', { path: 'new/b.md', quote: 'Frisch', body: 'Neu?' });
    expect(fresh.status).toBe(201);
    expect(fresh.body.path).toBe('new/b.md');

    const missing = await server.claudeApi<ApiError>('POST', '/api/claude/ask', { path: 'nope.md', body: 'x' });
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('nope.md does not exist');
  });

  it('marks threads whose quote is gone', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n\nDer alte Satz.\n\nRest.\n' });
    const server = await startServer(dir);
    const asked = (await server.claudeApi<Thread>('POST', '/api/claude/ask', { path: 'a.md', quote: 'alte Satz', body: 'Weg?' })).body;
    expect((await server.claudeApi<Thread>('GET', `/api/claude/threads/${asked.id}`)).body.orphaned).toBe(false);
    write(dir, 'docs/a.md', '# A\n\nRest.\n');
    await waitFor(() => server.docs.getDoc(1)!.content === '# A\n\nRest.\n', 'external change');
    const thread = (await server.claudeApi<Thread>('GET', `/api/claude/threads/${asked.id}`)).body;
    expect(thread).toMatchObject({ orphaned: true, context: 'Der [alte Satz].' });
    await server.api('POST', `/api/threads/${asked.id}/messages`, { body: 'Ja', send: true });
    const inbox = (await server.claudeApi<InboxResponse>('GET', '/api/claude/inbox')).body;
    expect(inbox.messages[0]).toMatchObject({ orphaned: true, line: null });
  });
});
