import { afterEach, describe, expect, it } from 'vitest';
import type { RevisionListResponse, TreeResponse } from '../../src/shared/api.ts';
import { canonicalize } from '../../src/shared/markdown.ts';
import { applyMarkdownToYDoc, yDocToMarkdown } from '../../src/shared/ydoc.ts';
import { cleanup, connectDoc, read, sleep, startServer, tempProject, waitFor, write } from './helpers.ts';

afterEach(cleanup);

const DOC = '# Plan\n\nFirst paragraph.\n\nSecond paragraph.\n';

describe('scan', () => {
  it('records a baseline on the first scan without flagging files as unseen', async () => {
    const dir = tempProject({ 'docs/a.md': DOC, 'docs/sub/b.md': '# B\n', 'docs/node_modules/x.md': 'x', 'docs/.hidden/y.md': 'y' });
    const server = await startServer(dir);
    const tree = (await server.api<TreeResponse>('GET', '/api/tree')).body;
    expect(tree.docs.map((doc) => doc.path)).toEqual(['a.md', 'sub/b.md']);
    expect(tree.docs.every((doc) => !doc.unseenClaudeChanges && doc.userSeenRev === doc.headRev)).toBe(true);
    expect(tree.docs[0].title).toBe('Plan');
    expect(tree.dirs).toEqual(['sub']);
    await server.close();

    write(dir, 'docs/c.md', '# New\n');
    write(dir, 'docs/a.md', `${DOC}\nAdded offline.\n`);
    const again = await startServer(dir);
    const docs = (await again.api<TreeResponse>('GET', '/api/tree')).body.docs;
    const byPath = Object.fromEntries(docs.map((doc) => [doc.path, doc]));
    expect(byPath['c.md'].unseenClaudeChanges).toBe(true);
    expect(byPath['c.md'].userSeenRev).toBeNull();
    expect(byPath['a.md'].unseenClaudeChanges).toBe(true);
    expect(byPath['sub/b.md'].unseenClaudeChanges).toBe(false);
    const revs = (await again.api<RevisionListResponse>('GET', `/api/docs/${byPath['a.md'].id}/revisions`)).body.revisions;
    expect(revs.map((rev) => [rev.author, rev.kind])).toEqual([
      ['claude', 'edit'],
      ['claude', 'baseline'],
    ]);
    const created = (await again.api<RevisionListResponse>('GET', `/api/docs/${byPath['c.md'].id}/revisions`)).body.revisions;
    expect(created.map((rev) => [rev.author, rev.kind])).toEqual([['claude', 'create']]);
    const inbox = (await again.claudeApi<{ changedDocs: unknown[] }>('GET', '/api/claude/inbox')).body;
    expect(inbox.changedDocs).toEqual([]);
  });
});

describe('collaboration', () => {
  it('writes browser edits to the file and records a user revision', async () => {
    const dir = tempProject({ 'docs/a.md': DOC });
    const server = await startServer(dir);
    const { ydoc } = await connectDoc(server, 1);
    expect(yDocToMarkdown(ydoc)).toBe(canonicalize(DOC));
    applyMarkdownToYDoc(ydoc, DOC.replace('Second', 'Edited second'));
    await waitFor(() => read(dir, 'docs/a.md').includes('Edited second'), 'file write');
    const revs = (await server.api<RevisionListResponse>('GET', '/api/docs/1/revisions')).body.revisions;
    expect(revs[0]).toMatchObject({ author: 'user', kind: 'edit', added: 1, removed: 1 });
    applyMarkdownToYDoc(ydoc, DOC.replace('Second', 'Edited again'));
    await waitFor(() => read(dir, 'docs/a.md').includes('Edited again'), 'second write');
    const after = (await server.api<RevisionListResponse>('GET', '/api/docs/1/revisions')).body.revisions;
    expect(after.length).toBe(revs.length);
    const project = (await server.api<{ unreportedDocs: number }>('GET', '/api/project')).body;
    expect(project.unreportedDocs).toBe(1);
  });

  it('applies an external change to the open document without rewriting the file', async () => {
    const dir = tempProject({ 'docs/a.md': DOC });
    const server = await startServer(dir);
    const { ydoc } = await connectDoc(server, 1);
    const external = '# Plan\n\nFirst paragraph.\n\n* changed by Claude\n* second item\n';
    write(dir, 'docs/a.md', external);
    await waitFor(() => yDocToMarkdown(ydoc).includes('changed by Claude'), 'browser update');
    await sleep(150);
    expect(read(dir, 'docs/a.md')).toBe(external);
    const revs = (await server.api<RevisionListResponse>('GET', '/api/docs/1/revisions')).body.revisions;
    expect(revs[0]).toMatchObject({ author: 'claude', kind: 'edit' });
    const tree = (await server.api<TreeResponse>('GET', '/api/tree')).body;
    expect(tree.docs[0].unseenClaudeChanges).toBe(true);
  });

  it('ignores formatting-only external changes', async () => {
    const dir = tempProject({ 'docs/a.md': '# T\n\n- a\n- b\n' });
    const server = await startServer(dir);
    write(dir, 'docs/a.md', 'T\n=\n\n* a\n* b\n');
    await sleep(120);
    const revs = (await server.api<RevisionListResponse>('GET', '/api/docs/1/revisions')).body.revisions;
    expect(revs.length).toBe(1);
    expect(read(dir, 'docs/a.md')).toBe('T\n=\n\n* a\n* b\n');
  });

  it('merges an external change with unsaved browser edits', async () => {
    const dir = tempProject({ 'docs/a.md': '# T\n\nAlpha.\n\nBeta.\n\nGamma.\n' });
    const server = await startServer(dir, { storeDebounceMs: 10_000, storeMaxDebounceMs: 20_000 });
    const { ydoc } = await connectDoc(server, 1);
    applyMarkdownToYDoc(ydoc, '# T\n\nAlpha by user.\n\nBeta.\n\nGamma.\n');
    await waitFor(() => {
      const live = server.docs.live.get(1);
      return live && yDocToMarkdown(live).includes('Alpha by user');
    }, 'server received the edit');
    write(dir, 'docs/a.md', '# T\n\nAlpha.\n\nBeta.\n\nGamma by Claude.\n');
    await waitFor(() => yDocToMarkdown(ydoc).includes('Gamma by Claude'), 'merged into browser');
    const merged = yDocToMarkdown(ydoc);
    expect(merged).toContain('Alpha by user.');
    expect(merged).toContain('Gamma by Claude.');
    expect(read(dir, 'docs/a.md')).toBe(merged);
    const revs = (await server.api<RevisionListResponse>('GET', '/api/docs/1/revisions')).body.revisions;
    expect(revs.slice(0, 2).map((rev) => rev.author)).toEqual(['claude', 'user']);
  });
});
