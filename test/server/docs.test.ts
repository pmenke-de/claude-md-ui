import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiError, DirResponse, DocInfo, MarkdownResponse, RenameDirResponse, RevisionDetail, RevisionInfo, RevisionListResponse, Thread, TreeResponse } from '../../src/shared/api.ts';
import { applyMarkdownToYDoc, yDocToMarkdown } from '../../src/shared/ydoc.ts';
import { cleanup, connectDoc, read, startServer, tempProject, waitFor, write } from './helpers.ts';

afterEach(cleanup);

describe('documents', () => {
  it('creates, renames, deletes and restores', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    const server = await startServer(dir);
    const created = await server.api<DocInfo>('POST', '/api/docs', { path: 'notes/new', content: '# New\n\ntext' });
    expect(created.status).toBe(201);
    expect(created.body.path).toBe('notes/new.md');
    expect(read(dir, 'docs/notes/new.md')).toBe('# New\n\ntext\n');
    const id = created.body.id;

    expect((await server.api<ApiError>('POST', '/api/docs', { path: 'notes/new.md' })).status).toBe(409);

    const renamed = await server.api<DocInfo>('PATCH', `/api/docs/${id}`, { path: 'moved/deeper/x.md' });
    expect(renamed.body).toMatchObject({ id, path: 'moved/deeper/x.md' });
    expect(fs.existsSync(path.join(dir, 'docs/notes/new.md'))).toBe(false);
    expect(read(dir, 'docs/moved/deeper/x.md')).toContain('# New');

    const deleted = await server.api<DocInfo>('DELETE', `/api/docs/${id}`);
    expect(deleted.status).toBe(200);
    expect(fs.existsSync(path.join(dir, 'docs/moved/deeper/x.md'))).toBe(false);
    let tree = (await server.api<TreeResponse>('GET', '/api/tree')).body;
    expect(tree.docs.map((doc) => doc.path)).toEqual(['a.md']);
    expect(tree.trash).toMatchObject([{ id, path: 'moved/deeper/x.md' }]);
    expect(fs.readdirSync(path.join(dir, '.claude-md-ui/trash')).length).toBe(1);

    const restored = await server.api<DocInfo>('POST', `/api/docs/${id}/restore`);
    expect(restored.body.path).toBe('moved/deeper/x.md');
    expect(read(dir, 'docs/moved/deeper/x.md')).toContain('# New');
    tree = (await server.api<TreeResponse>('GET', '/api/tree')).body;
    expect(tree.trash).toEqual([]);

    const revs = (await server.api<RevisionListResponse>('GET', `/api/docs/${id}/revisions`)).body.revisions;
    expect(revs.map((rev) => rev.kind)).toEqual(['restore', 'delete', 'rename', 'create']);
    expect(revs[2]).toMatchObject({ fromPath: 'notes/new.md', toPath: 'moved/deeper/x.md' });
    const detail = (await server.api<RevisionDetail>('GET', `/api/revisions/${revs[3].id}`)).body;
    expect(detail).toMatchObject({ content: '# New\n\ntext\n', previousContent: '', previousRev: null });
    const md = (await server.api<MarkdownResponse>('GET', `/api/docs/${id}/markdown`)).body;
    expect(md).toMatchObject({ docId: id, rev: revs[0].id, markdown: '# New\n\ntext\n' });
    // the server's own file operations must not show up as external changes
    await new Promise((resolve) => setTimeout(resolve, 250));
    const after = (await server.api<RevisionListResponse>('GET', `/api/docs/${id}/revisions`)).body.revisions;
    expect(after.length).toBe(4);
  });

  it('delete reads a change Claude has just written before trashing the file', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    const server = await startServer(dir, { watchDebounceMs: 2000 });
    write(dir, 'docs/a.md', '# A\n\nWritten by Claude.\n');
    expect((await server.api('DELETE', '/api/docs/1')).status).toBe(200);
    expect((await server.api<MarkdownResponse>('GET', '/api/docs/1/markdown')).body.markdown).toBe('# A\n\nWritten by Claude.\n');
    const revs = (await server.api<RevisionListResponse>('GET', '/api/docs/1/revisions')).body.revisions;
    expect(revs.map((rev) => `${rev.author} ${rev.kind}`)).toEqual(['user delete', 'claude edit', 'claude baseline']);
  });

  it('rejects paths outside the docs root', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n', 'secret.txt': 'secret' });
    const server = await startServer(dir);
    for (const bad of ['../x.md', '/etc/x.md', 'a/../../x.md', '..', '.git/x.md', '']) {
      const response = await server.api<ApiError>('POST', '/api/docs', { path: bad });
      expect(response.status, bad).toBe(400);
      expect(response.body.code, bad).toBe('invalid-path');
    }
    expect((await server.api<ApiError>('PATCH', '/api/docs/1', { path: '../../escape.md' })).body.code).toBe('invalid-path');
    expect((await server.api('GET', '/files/..%2Fsecret.txt')).status).toBe(400);
    expect((await server.api('GET', '/files/a.md')).status).toBe(404);
  });

  it('serves non-Markdown files read-only', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n', 'docs/img/p.png': 'PNGDATA' });
    const server = await startServer(dir);
    const response = await fetch(`http://127.0.0.1:${server.port}/files/img/p.png`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(await response.text()).toBe('PNGDATA');
  });

  it('detects external create, rename and delete', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n\nA body long enough to be recognised after a rename.\n' });
    const server = await startServer(dir);
    const thread = await server.api<Thread>('POST', '/api/threads', { docId: 1, anchor: null, body: 'note', send: false });
    expect(thread.status).toBe(201);

    fs.renameSync(path.join(dir, 'docs/a.md'), path.join(dir, 'docs/b.md'));
    const moved = await waitFor(async () => (await server.api<TreeResponse>('GET', '/api/tree')).body.docs.find((doc) => doc.path === 'b.md'), 'rename');
    expect(moved.id).toBe(1);
    expect(moved.openThreads).toBe(1);

    write(dir, 'docs/c.md', '# C\n');
    const created = await waitFor(async () => (await server.api<TreeResponse>('GET', '/api/tree')).body.docs.find((doc) => doc.path === 'c.md'), 'create');
    expect(created.unseenClaudeChanges).toBe(true);

    fs.rmSync(path.join(dir, 'docs/c.md'));
    const trash = await waitFor(async () => {
      const tree = (await server.api<TreeResponse>('GET', '/api/tree')).body;
      return tree.trash.length ? tree.trash : null;
    }, 'delete');
    expect(trash[0].path).toBe('c.md');
    const restored = await server.api<DocInfo>('POST', `/api/docs/${created.id}/restore`);
    expect(restored.status).toBe(200);
    expect(read(dir, 'docs/c.md')).toBe('# C\n');
  });

  it('serves the web app with SPA fallback', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n', 'no-web/index.html': '<html>app</html>', 'no-web/assets/x.js': 'js' });
    const server = await startServer(dir);
    for (const pathname of ['/', '/doc/a.md', '/activity']) {
      const response = await fetch(`http://127.0.0.1:${server.port}${pathname}`);
      expect(await response.text()).toBe('<html>app</html>');
    }
    expect(await (await fetch(`http://127.0.0.1:${server.port}/assets/x.js`)).text()).toBe('js');
    expect((await fetch(`http://127.0.0.1:${server.port}/api/nope`)).status).toBe(404);
  });
});

describe('folders', () => {
  it('creates, renames and deletes folders', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n', 'docs/old/b.md': '# B\n\nBody.\n', 'docs/old/sub/c.md': '# C\n' });
    const server = await startServer(dir);
    const tree = (await server.api<TreeResponse>('GET', '/api/tree')).body;
    const b = tree.docs.find((doc) => doc.path === 'old/b.md')!;
    const c = tree.docs.find((doc) => doc.path === 'old/sub/c.md')!;
    await server.api<Thread>('POST', '/api/threads', { docId: b.id, anchor: null, body: 'note', send: false });
    const { ydoc } = await connectDoc(server, b.id);

    const created = await server.api<DirResponse>('POST', '/api/dirs', { path: 'empty/inner' });
    expect(created).toMatchObject({ status: 201, body: { path: 'empty/inner' } });
    expect(fs.statSync(path.join(dir, 'docs/empty/inner')).isDirectory()).toBe(true);
    expect((await server.api<ApiError>('POST', '/api/dirs', { path: 'old' })).body.code).toBe('conflict');
    expect((await server.api<ApiError>('POST', '/api/dirs', { path: '../x' })).body.code).toBe('invalid-path');
    expect((await server.api<ApiError>('POST', '/api/dirs', { path: 'node_modules' })).body.code).toBe('invalid-path');

    expect((await server.api<ApiError>('PATCH', '/api/dirs', { from: 'old', to: 'empty' })).body.code).toBe('conflict');
    expect((await server.api<ApiError>('PATCH', '/api/dirs', { from: 'old', to: 'old/sub/x' })).body.code).toBe('invalid-path');
    const renamed = await server.api<RenameDirResponse>('PATCH', '/api/dirs', { from: 'old', to: 'new/place' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.docs.map((doc) => [doc.id, doc.path]).sort()).toEqual([
      [b.id, 'new/place/b.md'],
      [c.id, 'new/place/sub/c.md'],
    ]);
    expect(read(dir, 'docs/new/place/sub/c.md')).toBe('# C\n');
    expect(fs.existsSync(path.join(dir, 'docs/old'))).toBe(false);
    const after = (await server.api<TreeResponse>('GET', '/api/tree')).body;
    expect(after.docs.find((doc) => doc.id === b.id)).toMatchObject({ path: 'new/place/b.md', openThreads: 1 });
    const revs = (await server.api<RevisionListResponse>('GET', `/api/docs/${b.id}/revisions`)).body.revisions;
    expect(revs[0]).toMatchObject({ kind: 'rename', author: 'user', fromPath: 'old/b.md', toPath: 'new/place/b.md' });

    // the open editor connection survives and keeps writing to the moved file
    applyMarkdownToYDoc(ydoc, '# B\n\nBody edited.\n');
    await waitFor(() => read(dir, 'docs/new/place/b.md').includes('edited'), 'edit after folder rename');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const final = (await server.api<RevisionListResponse>('GET', `/api/docs/${b.id}/revisions`)).body.revisions;
    expect(final.map((rev) => rev.kind)).toEqual(['edit', 'rename', 'baseline']);

    expect((await server.api<ApiError>('DELETE', '/api/dirs', { path: 'new' })).body.code).toBe('conflict');
    expect((await server.api<DirResponse>('DELETE', '/api/dirs', { path: 'empty/inner' })).status).toBe(200);
    expect(fs.existsSync(path.join(dir, 'docs/empty/inner'))).toBe(false);
    expect((await server.api<ApiError>('DELETE', '/api/dirs', { path: 'empty/inner' })).status).toBe(404);
  });
});

describe('a folder renamed right after Claude removed a file in it', () => {
  it('still notices the removal', async () => {
    const dir = tempProject({ 'docs/old/gone.md': '# Gone\n', 'docs/old/kept.md': '# Kept\n' });
    const server = await startServer(dir, { watchDebounceMs: 300 });
    const gone = (await server.api<TreeResponse>('GET', '/api/tree')).body.docs.find((doc) => doc.path === 'old/gone.md')!;
    fs.rmSync(path.join(dir, 'docs/old/gone.md'));
    expect((await server.api<RenameDirResponse>('PATCH', '/api/dirs', { from: 'old', to: 'new' })).status).toBe(200);
    await waitFor(async () => (await server.api<TreeResponse>('GET', '/api/tree')).body.trash.some((doc) => doc.id === gone.id), 'gone.md in the trash');
    expect((await server.api<TreeResponse>('GET', '/api/tree')).body.docs.map((doc) => doc.path)).toEqual(['new/kept.md']);
  });
});

describe('revert', () => {
  it('sets the content of an earlier revision as a user edit', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n\nOne.\n', 'docs/b.md': '# B\n' });
    const server = await startServer(dir);
    const first = (await server.api<RevisionListResponse>('GET', '/api/docs/1/revisions')).body.revisions[0];
    write(dir, 'docs/a.md', '# A\n\nTwo.\n');
    await waitFor(async () => (await server.api<RevisionListResponse>('GET', '/api/docs/1/revisions')).body.revisions.length === 2, 'external edit');
    const { ydoc } = await connectDoc(server, 1);

    const reverted = await server.api<RevisionInfo>('POST', '/api/docs/1/revert', { revId: first.id });
    expect(reverted.status).toBe(200);
    expect(reverted.body).toMatchObject({ docId: 1, author: 'user', kind: 'revert', revertedTo: first.id });
    expect(read(dir, 'docs/a.md')).toBe('# A\n\nOne.\n');
    await waitFor(() => yDocToMarkdown(ydoc) === '# A\n\nOne.\n', 'open editor updated');

    const again = await server.api<RevisionInfo>('POST', '/api/docs/1/revert', { revId: first.id });
    expect(again.body.id).toBe(reverted.body.id);
    const otherRev = (await server.api<RevisionListResponse>('GET', '/api/docs/2/revisions')).body.revisions[0];
    expect((await server.api<ApiError>('POST', '/api/docs/1/revert', { revId: otherRev.id })).status).toBe(404);
    expect((await server.api<ApiError>('POST', '/api/docs/1/revert', { revId: 9999 })).status).toBe(404);
  });
});
