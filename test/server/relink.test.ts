import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RenameDirResponse, RenameDocResponse, RevisionListResponse } from '../../src/shared/api.ts';
import { applyMarkdownToYDoc, yDocToMarkdown } from '../../src/shared/ydoc.ts';
import { cleanup, connectDoc, read, startServer, tempProject, waitFor } from './helpers.ts';

afterEach(cleanup);

const MOVED = [
  '# Plan',
  '',
  'See [the index](index.md#start "Start page") and [other](other.md).',
  '',
  '![Diagram](img/flow.png)',
  '',
  'Self: [top](plan.md#plan), anchor [here](#plan), [web](https://example.com/a.md), [abs](/plan.md), [[index]], [gone](missing.md).',
  '',
].join('\n');

const INDEX = [
  '# Index',
  '',
  '- [Plan](plan.md#ziele "Der Plan")',
  '- [Plan again](./plan.md)',
  '- [Other](other.md)',
  '- ![flow](img/flow.png)',
  '',
].join('\n');

async function revisions(server: Awaited<ReturnType<typeof startServer>>, id: number) {
  return (await server.api<RevisionListResponse>('GET', `/api/docs/${id}/revisions`)).body.revisions;
}

describe('relative links follow renames', () => {
  it('rewrites inbound and outbound links when a document moves into a subfolder', async () => {
    const dir = tempProject({ 'docs/plan.md': MOVED, 'docs/index.md': INDEX, 'docs/other.md': '# Other\n\n[x](https://x.org)\n', 'docs/img/flow.png': 'png' });
    const server = await startServer(dir);
    const tree = (await server.api<{ docs: { id: number; path: string }[] }>('GET', '/api/tree')).body.docs;
    const id = (rel: string) => tree.find((doc) => doc.path === rel)!.id;

    const response = await server.api<RenameDocResponse>('PATCH', `/api/docs/${id('plan.md')}`, { path: 'sub/deep/plan.md' });
    expect(response.status).toBe(200);
    expect(response.body.path).toBe('sub/deep/plan.md');
    expect(response.body.relinked!.map((doc) => doc.path).sort()).toEqual(['index.md', 'sub/deep/plan.md']);

    expect(read(dir, 'docs/sub/deep/plan.md')).toBe(
      [
        '# Plan',
        '',
        'See [the index](../../index.md#start "Start page") and [other](../../other.md).',
        '',
        '![Diagram](../../img/flow.png)',
        '',
        'Self: [top](plan.md#plan), anchor [here](#plan), [web](https://example.com/a.md), [abs](/plan.md), [[index]], [gone](missing.md).',
        '',
      ].join('\n'),
    );
    expect(read(dir, 'docs/index.md')).toBe(
      ['# Index', '', '- [Plan](sub/deep/plan.md#ziele "Der Plan")', '- [Plan again](./sub/deep/plan.md)', '- [Other](other.md)', '- ![flow](img/flow.png)', ''].join('\n'),
    );
    expect(read(dir, 'docs/other.md')).toBe('# Other\n\n[x](https://x.org)\n');

    const indexRevs = await revisions(server, id('index.md'));
    expect(indexRevs[0]).toMatchObject({ author: 'user', kind: 'edit' });
    const planRevs = await revisions(server, id('plan.md'));
    expect(planRevs.map((rev) => rev.kind)).toEqual(['edit', 'rename', 'baseline']);
    expect((await revisions(server, id('other.md'))).length).toBe(1);

    // the server's own writes are not external changes
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await revisions(server, id('index.md'))).length).toBe(2);
  });

  it('rewrites links into and out of a moved folder', async () => {
    const dir = tempProject({
      'docs/notes/a.md': '# A\n\n[B](b.md) [Top](../top.md) ![i](pic.png)\n',
      'docs/notes/b.md': '# B\n\n[A](a.md#a)\n',
      'docs/notes/pic.png': 'png',
      'docs/top.md': '# Top\n\n[A](notes/a.md) [Folder](notes/) ![p](notes/pic.png) [B](notes/b.md "t")\n',
    });
    const server = await startServer(dir);
    const response = await server.api<RenameDirResponse>('PATCH', '/api/dirs', { from: 'notes', to: 'archive/2026/notes' });
    expect(response.status).toBe(200);
    expect(response.body.relinked!.map((doc) => doc.path).sort()).toEqual(['archive/2026/notes/a.md', 'top.md']);
    expect(read(dir, 'docs/archive/2026/notes/a.md')).toBe('# A\n\n[B](b.md) [Top](../../../top.md) ![i](pic.png)\n');
    expect(read(dir, 'docs/archive/2026/notes/b.md')).toBe('# B\n\n[A](a.md#a)\n');
    expect(read(dir, 'docs/top.md')).toBe(
      '# Top\n\n[A](archive/2026/notes/a.md) [Folder](archive/2026/notes/) ![p](archive/2026/notes/pic.png) [B](archive/2026/notes/b.md "t")\n',
    );
  });

  it('updates an open editor and keeps its unsaved edits', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n\nLink to [B](b.md).\n\nSecond paragraph.\n', 'docs/b.md': '# B\n' });
    const server = await startServer(dir);
    const { ydoc } = await connectDoc(server, 1);
    applyMarkdownToYDoc(ydoc, '# A\n\nLink to [B](b.md).\n\nSecond paragraph, edited.\n');
    const response = await server.api<RenameDocResponse>('PATCH', '/api/docs/2', { path: 'x/b.md' });
    expect(response.body.relinked!.map((doc) => doc.path)).toEqual(['a.md']);
    await waitFor(() => yDocToMarkdown(ydoc) === '# A\n\nLink to [B](x/b.md).\n\nSecond paragraph, edited.\n', 'editor updated');
    await waitFor(() => read(dir, 'docs/a.md') === '# A\n\nLink to [B](x/b.md).\n\nSecond paragraph, edited.\n', 'file written');
  });

  it('follows a rename made on disk, authored by claude', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n\n[B](b.md#x)\n', 'docs/b.md': '# B\n\nLong enough to be recognised after a move: [A](a.md)\n' });
    const server = await startServer(dir);
    fs.mkdirSync(path.join(dir, 'docs/sub'));
    fs.renameSync(path.join(dir, 'docs/b.md'), path.join(dir, 'docs/sub/b.md'));
    await waitFor(() => read(dir, 'docs/a.md') === '# A\n\n[B](sub/b.md#x)\n', 'inbound link rewritten');
    await waitFor(() => read(dir, 'docs/sub/b.md') === '# B\n\nLong enough to be recognised after a move: [A](../a.md)\n', 'outbound link rewritten');
    expect((await revisions(server, 1))[0]).toMatchObject({ author: 'claude', kind: 'edit' });
    const b = await revisions(server, 2);
    expect(b.slice(0, 2).map((rev) => `${rev.author} ${rev.kind}`)).toEqual(['claude edit', 'claude rename']);
  });
});

describe('link rewriting and a file removed on disk', () => {
  const A = '# A\n\nPoints at [b](b.md) and is long enough for anything.\n';

  it('does not bring back a file Claude has just removed', async () => {
    const dir = tempProject({ 'docs/a.md': A, 'docs/b.md': '# B\n' });
    const server = await startServer(dir, { renameWindowMs: 300 });
    fs.rmSync(path.join(dir, 'docs/a.md'));
    expect((await server.api('PATCH', '/api/docs/2', { path: 'c.md' })).status).toBe(200);
    await waitFor(async () => (await server.api<{ trash: { id: number }[] }>('GET', '/api/tree')).body.trash.some((doc) => doc.id === 1), 'a.md in the trash');
    expect(fs.existsSync(path.join(dir, 'docs/a.md'))).toBe(false);
  });

  it('keeps edits typed just before the removal pending instead of overwriting them', async () => {
    const dir = tempProject({ 'docs/a.md': A, 'docs/b.md': '# B\n' });
    const server = await startServer(dir, { renameWindowMs: 300 });
    const { ydoc, provider } = await connectDoc(server, 1);
    const edited = `${A}\nTyped.\n`;
    applyMarkdownToYDoc(ydoc, edited);
    fs.rmSync(path.join(dir, 'docs/a.md'));
    await waitFor(() => !provider.hasUnsyncedChanges, 'edit received');
    expect((await server.api('PATCH', '/api/docs/2', { path: 'c.md' })).status).toBe(200);
    expect(fs.existsSync(path.join(dir, 'docs/a.md'))).toBe(false);
    expect(yDocToMarkdown(ydoc)).toBe(edited);
    expect((await server.api<{ markdown: string }>('GET', '/api/docs/1/markdown')).body.markdown).toBe(edited);
  });
});
