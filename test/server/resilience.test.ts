import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { RenameDirResponse, RenameDocResponse, RevisionListResponse, TreeResponse } from '../../src/shared/api.ts';
import { applyMarkdownToYDoc, yDocToMarkdown } from '../../src/shared/ydoc.ts';
import { cleanup, connectDoc, read, sleep, startServer, tempProject, waitFor, write } from './helpers.ts';

afterEach(cleanup);

type Server = Awaited<ReturnType<typeof startServer>>;

/** Long enough to count as a rename when the file reappears elsewhere with the same content. */
const LONG_A = '# A\n\nThe first document, with enough text to be recognised after a move.\n';
const BROKEN = `${'>'.repeat(60)} too deep\n`;

async function tree(server: Server): Promise<TreeResponse> {
  return (await server.api<TreeResponse>('GET', '/api/tree')).body;
}

async function byPath(server: Server) {
  return Object.fromEntries((await tree(server)).docs.map((doc) => [doc.path, doc]));
}

async function revisions(server: Server, id: number) {
  return (await server.api<RevisionListResponse>('GET', `/api/docs/${id}/revisions`)).body.revisions;
}

/** Whether the temp directory's file system ignores case (probed independently of the server). */
function tempIsCaseInsensitive(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmu-case-'));
  try {
    fs.writeFileSync(path.join(dir, 'probe'), '');
    return fs.existsSync(path.join(dir, 'PROBE'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('an unparseable document does not break link rewriting', () => {
  it('rename via the API: the others are rewritten, the broken one is reported and left alone', async () => {
    const dir = tempProject({ 'docs/a.md': LONG_A, 'docs/bad.md': '# Bad\n\n[a](a.md)\n', 'docs/z.md': '# Z\n\n[a](a.md)\n' });
    const server = await startServer(dir);
    const docs = await byPath(server);
    const broken = `[a](a.md)\n\n${BROKEN}`;
    write(dir, 'docs/bad.md', broken);

    const response = await server.api<RenameDocResponse>('PATCH', `/api/docs/${docs['a.md'].id}`, { path: 'b.md' });
    expect(response.status).toBe(200);
    expect(response.body.path).toBe('b.md');
    expect(response.body.relinked!.map((doc) => doc.path)).toEqual(['z.md']);
    expect(response.body.relinkSkipped).toEqual([{ path: 'bad.md', reason: expect.stringMatching(/nesting too deep/) }]);
    expect(read(dir, 'docs/z.md')).toBe('# Z\n\n[a](b.md)\n');
    expect(read(dir, 'docs/bad.md')).toBe(broken);
    expect((await byPath(server))['bad.md'].error).toMatch(/nesting too deep/);
  });

  it('start-up after an offline rename while another document is unparseable', async () => {
    const dir = tempProject({ 'docs/a.md': LONG_A, 'docs/bad.md': '# Bad\n\n[a](a.md)\n', 'docs/z.md': '# Z\n\n[a](a.md)\n' });
    const first = await startServer(dir);
    const before = await byPath(first);
    await first.close();
    fs.renameSync(path.join(dir, 'docs/a.md'), path.join(dir, 'docs/b.md'));
    write(dir, 'docs/bad.md', `[a](a.md)\n\n${BROKEN}`);

    const server = await startServer(dir);
    const docs = await byPath(server);
    expect(docs['b.md'].id).toBe(before['a.md'].id);
    expect(docs['bad.md'].error).toMatch(/nesting too deep/);
    expect(read(dir, 'docs/z.md')).toBe('# Z\n\n[a](b.md)\n');
    expect(read(dir, 'docs/bad.md')).toBe(`[a](a.md)\n\n${BROKEN}`);
  });
});

describe('edits typed while the file on disk is unparseable', () => {
  const BASE = '# A\n\nFirst paragraph.\n';
  const TYPED = '# A\n\nFirst paragraph.\n\nTyped while broken.\n';
  const CLAUDE = '# A\n\nFirst paragraph.\n\nClaude added this.\n';

  it('are kept in the history and merged once the file can be read again', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    const { ydoc } = await connectDoc(server, 1);
    write(dir, 'docs/a.md', BROKEN);
    await waitFor(async () => (await byPath(server))['a.md'].error, 'a.md unavailable');
    applyMarkdownToYDoc(ydoc, TYPED);
    await waitFor(() => server.docs.headRevision(1)?.content === TYPED, 'user revision with the typed text');
    expect(server.docs.headRevision(1)!.author).toBe('user');
    expect(read(dir, 'docs/a.md')).toBe(BROKEN);

    write(dir, 'docs/a.md', CLAUDE);
    await waitFor(() => read(dir, 'docs/a.md').includes('Typed while broken.') && read(dir, 'docs/a.md').includes('Claude added this.'), 'merged file');
    await waitFor(() => yDocToMarkdown(ydoc).includes('Claude added this.'), 'editor updated');
    expect(yDocToMarkdown(ydoc)).toContain('Typed while broken.');
    await waitFor(async () => !(await byPath(server))['a.md'].error, 'a.md available again');
  });

  it('survive closing the tab and a restart while the file stays broken', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    const { ydoc, close } = await connectDoc(server, 1);
    write(dir, 'docs/a.md', BROKEN);
    await waitFor(async () => (await byPath(server))['a.md'].error, 'a.md unavailable');
    applyMarkdownToYDoc(ydoc, TYPED);
    await sleep(20);
    close();
    await server.close();
    expect(read(dir, 'docs/a.md')).toBe(BROKEN);

    const restarted = await startServer(dir);
    expect((await byPath(restarted))['a.md'].error).toMatch(/nesting too deep/);
    const head = restarted.docs.headRevision(1)!;
    expect(head).toMatchObject({ author: 'user', kind: 'edit', content: TYPED });
    const stored = new Y.Doc();
    Y.applyUpdate(stored, restarted.docs.getDoc(1)!.ystate!);
    expect(yDocToMarkdown(stored)).toBe(TYPED);

    write(dir, 'docs/a.md', CLAUDE);
    await waitFor(() => read(dir, 'docs/a.md').includes('Typed while broken.') && read(dir, 'docs/a.md').includes('Claude added this.'), 'merged file');
    await waitFor(async () => !(await byPath(restarted))['a.md'].error, 'a.md available again');
    const { ydoc: reopened } = await connectDoc(restarted, 1);
    expect(yDocToMarkdown(reopened)).toBe(read(dir, 'docs/a.md'));
    expect((await revisions(restarted, 1))[0]).toMatchObject({ author: 'claude', kind: 'edit' });
  });
});

describe('rename detection on disk', () => {
  it('does not pair an empty file with an unrelated new empty file', async () => {
    const dir = tempProject({ 'docs/draft.md': '', 'docs/idx.md': '# Index\n\n[draft](draft.md)\n' });
    const server = await startServer(dir);
    const draft = (await byPath(server))['draft.md'];
    fs.rmSync(path.join(dir, 'docs/draft.md'));
    write(dir, 'docs/unrelated.md', '');
    const created = await waitFor(async () => (await byPath(server))['unrelated.md'], 'unrelated.md registered');
    expect(created.id).not.toBe(draft.id);
    await waitFor(async () => (await tree(server)).trash.some((doc) => doc.id === draft.id), 'draft.md in the trash');
    await sleep(100);
    expect(read(dir, 'docs/idx.md')).toBe('# Index\n\n[draft](draft.md)\n');
    expect((await revisions(server, created.id)).map((rev) => rev.kind)).toEqual(['create']);
  });

  it('does not pair when several files with the same content disappear and appear', async () => {
    const same = '# Copy\n\nThis text is long enough to count as a rename on its own.\n';
    const dir = tempProject({ 'docs/x1.md': same, 'docs/x2.md': same });
    const server = await startServer(dir);
    const old = await byPath(server);
    fs.rmSync(path.join(dir, 'docs/x1.md'));
    fs.rmSync(path.join(dir, 'docs/x2.md'));
    write(dir, 'docs/y1.md', same);
    write(dir, 'docs/y2.md', same);
    const docs = await waitFor(async () => {
      const current = await byPath(server);
      return current['y1.md'] && current['y2.md'] ? current : null;
    }, 'y1 and y2 registered');
    const oldIds = [old['x1.md'].id, old['x2.md'].id];
    expect(oldIds).not.toContain(docs['y1.md'].id);
    expect(oldIds).not.toContain(docs['y2.md'].id);
    await waitFor(async () => (await tree(server)).trash.length === 2, 'x1 and x2 in the trash');
  });

  it('does not pair them at start-up either', async () => {
    const same = '# Copy\n\nThis text is long enough to count as a rename on its own.\n';
    const dir = tempProject({ 'docs/x1.md': same, 'docs/x2.md': same, 'docs/solo.md': LONG_A, 'docs/tiny.md': '# T\n' });
    const first = await startServer(dir);
    const old = await byPath(first);
    await first.close();
    for (const name of ['x1', 'x2', 'solo', 'tiny']) fs.rmSync(path.join(dir, `docs/${name}.md`));
    write(dir, 'docs/y1.md', same);
    write(dir, 'docs/y2.md', same);
    write(dir, 'docs/moved.md', LONG_A);
    write(dir, 'docs/other.md', '# T\n');
    const server = await startServer(dir);
    const docs = await byPath(server);
    expect(docs['moved.md'].id).toBe(old['solo.md'].id);
    for (const name of ['y1.md', 'y2.md', 'other.md']) expect(Object.values(old).map((doc) => doc.id)).not.toContain(docs[name].id);
    expect((await tree(server)).trash.map((doc) => doc.path).sort()).toEqual(['tiny.md', 'x1.md', 'x2.md']);
  });

  it('notices the removal of a file the server wrote that is gone before the watcher saw it', async () => {
    const dir = tempProject({ 'docs/idx.md': '# Index\n' });
    const server = await startServer(dir);
    const created = server.docs.create('fresh.md', LONG_A);
    fs.rmSync(path.join(dir, 'docs/fresh.md'));
    await waitFor(async () => (await tree(server)).trash.some((doc) => doc.id === created.id), 'fresh.md in the trash');
  });

  it('follows a move at start-up when the moved file was only reformatted', async () => {
    const list = '# List\n\n- the first item of a list long enough to count as a rename\n- second item\n';
    const dir = tempProject({ 'docs/list.md': list });
    const first = await startServer(dir);
    const id = (await byPath(first))['list.md'].id;
    await first.close();
    fs.rmSync(path.join(dir, 'docs/list.md'));
    write(dir, 'docs/moved.md', list.replaceAll('- ', '* '));
    const server = await startServer(dir);
    expect((await byPath(server))['moved.md'].id).toBe(id);
    expect((await tree(server)).trash).toEqual([]);
  });

  it('still follows a genuine move: id, history, threads and links', async () => {
    const dir = tempProject({ 'docs/a.md': LONG_A, 'docs/idx.md': '# Index\n\n[A](a.md)\n' });
    const server = await startServer(dir);
    await server.api('POST', '/api/threads', { docId: 1, anchor: null, body: 'note', send: false });
    fs.mkdirSync(path.join(dir, 'docs/sub'));
    fs.renameSync(path.join(dir, 'docs/a.md'), path.join(dir, 'docs/sub/a.md'));
    const moved = await waitFor(async () => (await byPath(server))['sub/a.md'], 'move detected');
    expect(moved).toMatchObject({ id: 1, openThreads: 1 });
    await waitFor(() => read(dir, 'docs/idx.md') === '# Index\n\n[A](sub/a.md)\n', 'link rewritten');
    expect((await revisions(server, 1)).map((rev) => rev.kind)).toEqual(['rename', 'baseline']);
  });
});

describe('case-insensitive file systems', () => {
  it('detects the file system of the docs root', async () => {
    const server = await startServer(tempProject({ 'docs/a.md': '# A\n' }));
    expect(server.docs.caseInsensitive).toBe(tempIsCaseInsensitive());
    const project = (await server.api<{ caseInsensitive?: boolean }>('GET', '/api/project')).body;
    expect(project.caseInsensitive ?? false).toBe(server.docs.caseInsensitive);
  });

  it('renames a document and a folder by case only', async () => {
    const dir = tempProject({ 'docs/bar.md': '# Bar\n', 'docs/idx.md': '# I\n\n[b](bar.md) [n](notes/n.md)\n', 'docs/notes/n.md': '# N\n' });
    const server = await startServer(dir);
    const docs = await byPath(server);
    const response = await server.api<RenameDocResponse>('PATCH', `/api/docs/${docs['bar.md'].id}`, { path: 'Bar.md' });
    expect(response.status).toBe(200);
    expect(response.body.path).toBe('Bar.md');
    expect(fs.readdirSync(path.join(dir, 'docs'))).toContain('Bar.md');
    expect(fs.readdirSync(path.join(dir, 'docs'))).not.toContain('bar.md');
    const folder = await server.api<RenameDirResponse>('PATCH', '/api/dirs', { from: 'notes', to: 'Notes' });
    expect(folder.status).toBe(200);
    expect(fs.readdirSync(path.join(dir, 'docs'))).toContain('Notes');
    await waitFor(() => read(dir, 'docs/idx.md') === '# I\n\n[b](Bar.md) [n](Notes/n.md)\n', 'links follow the case');
    await sleep(250);
    const after = await tree(server);
    expect(after.docs.map((doc) => [doc.id, doc.path]).sort()).toEqual(
      [
        [docs['bar.md'].id, 'Bar.md'],
        [docs['idx.md'].id, 'idx.md'],
        [docs['notes/n.md'].id, 'Notes/n.md'],
      ].sort(),
    );
    expect(after.trash).toEqual([]);
  });

  it('a case-only rename on disk keeps the document (when the file system ignores case)', async () => {
    const dir = tempProject({ 'docs/bar.md': '# Bar\n' });
    const server = await startServer(dir);
    fs.renameSync(path.join(dir, 'docs/bar.md'), path.join(dir, 'docs/Bar.md'));
    const renamed = await waitFor(async () => (await byPath(server))['Bar.md'], 'Bar.md registered');
    await sleep(250);
    const after = await tree(server);
    if (server.docs.caseInsensitive) {
      expect(renamed.id).toBe(1);
      expect(after.docs.map((doc) => doc.path)).toEqual(['Bar.md']);
      expect(after.trash).toEqual([]);
    } else {
      // A short file on a case-sensitive file system: delete + create.
      expect(renamed.id).not.toBe(1);
    }
  });

  it('follows links written in a different case than the file', async () => {
    const dir = tempProject({ 'docs/Foo.md': '# Foo\n', 'docs/idx.md': '# I\n\n[Foo](foo.md)\n' });
    const server = await startServer(dir);
    const docs = await byPath(server);
    const response = await server.api<RenameDocResponse>('PATCH', `/api/docs/${docs['Foo.md'].id}`, { path: 'sub/Foo.md' });
    expect(response.status).toBe(200);
    expect(read(dir, 'docs/idx.md')).toBe(server.docs.caseInsensitive ? '# I\n\n[Foo](sub/Foo.md)\n' : '# I\n\n[Foo](foo.md)\n');
  });
});

describe('captured links', () => {
  it('reports dangling links that reach the renamed file', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n', 'docs/idx.md': '# I\n\n[b](b.md) and [a](a.md)\n', 'docs/old/x.md': '# X\n', 'docs/j.md': '[n](new/x.md#top)\n' });
    const server = await startServer(dir);
    const docs = await byPath(server);
    const response = await server.api<RenameDocResponse>('PATCH', `/api/docs/${docs['a.md'].id}`, { path: 'b.md' });
    expect(response.body.capturedLinks).toEqual([{ path: 'idx.md', href: 'b.md' }]);
    expect(read(dir, 'docs/idx.md')).toBe('# I\n\n[b](b.md) and [a](b.md)\n');

    const folder = await server.api<RenameDirResponse>('PATCH', '/api/dirs', { from: 'old', to: 'new' });
    expect(folder.body.capturedLinks).toEqual([{ path: 'j.md', href: 'new/x.md#top' }]);

    const plain = await server.api<RenameDocResponse>('PATCH', `/api/docs/${docs['j.md'].id}`, { path: 'k.md' });
    expect(plain.body.capturedLinks).toBeUndefined();
    expect(plain.body.relinkSkipped).toBeUndefined();
  });
});
