import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocInfo, RevisionListResponse, Thread, TreeResponse } from '../../src/shared/api.ts';
import { Db } from '../../src/server/db.ts';
import { MISSING_WITH_EDITS } from '../../src/server/store.ts';
import { ApiFailure } from '../../src/server/util.ts';
import { applyMarkdownToYDoc, yDocToMarkdown } from '../../src/shared/ydoc.ts';
import { cleanup, connectDoc, read, sleep, startServer, tempProject, waitFor, write } from './helpers.ts';

afterEach(cleanup);

type Server = Awaited<ReturnType<typeof startServer>>;

const BASE = '# A\n\nFirst paragraph.\n';
const TYPED = '# A\n\nFirst paragraph.\n\nTyped while broken.\n';
const CLAUDE = '# A\n\nFirst paragraph.\n\nClaude added this.\n';
const MERGED = '# A\n\nFirst paragraph.\n\nTyped while broken.\n\nClaude added this.\n';
const BROKEN = `${'>'.repeat(60)} too deep\n`;
const BROKEN_2 = `${'>'.repeat(61)} still too deep\n`;

async function tree(server: Server): Promise<TreeResponse> {
  return (await server.api<TreeResponse>('GET', '/api/tree')).body;
}

async function doc(server: Server, id = 1): Promise<DocInfo | undefined> {
  return (await tree(server)).docs.find((info) => info.id === id);
}

const pendingRev = (server: Server, id = 1) => server.docs.getDoc(id)!.pending_rev;

/** Tab open, the file breaks, the user types, the tab closes: the typed text is pending. */
async function typeWhileBroken(server: Server, dir: string, rel = 'docs/a.md', typed = TYPED, broken = BROKEN): Promise<void> {
  const { ydoc, close } = await connectDoc(server, 1);
  write(dir, rel, broken);
  await waitFor(async () => (await doc(server))?.error, 'document unavailable');
  applyMarkdownToYDoc(ydoc, typed);
  await waitFor(() => server.docs.headRevision(1)?.content === typed, 'typed text stored');
  close();
  await waitFor(() => !server.docs.live.has(1), 'document unloaded');
  expect(pendingRev(server)).toBe(server.docs.headRevision(1)!.id);
}

/** Claude writes `content`; waits until the document is available and holds `expected`. */
async function claudeFixes(server: Server, dir: string, rel: string, content: string, expected: string): Promise<void> {
  write(dir, rel, content);
  await waitFor(() => read(dir, rel) === expected, `${rel} merged`);
  await waitFor(async () => !(await doc(server))?.error, 'document available again');
  expect(pendingRev(server)).toBeNull();
}

/** A later change by Claude alone ends up in the file exactly as written: nothing old comes back. */
async function laterChangeIsExact(server: Server, dir: string, rel: string): Promise<void> {
  const later = '# A\n\nRewritten by Claude.\n';
  write(dir, rel, later);
  await waitFor(() => server.docs.headRevision(1)?.content === later, 'later change recorded');
  await sleep(100);
  expect(read(dir, rel)).toBe(later);
}

describe('pending edits (typed while the file is unparseable)', () => {
  it('survive a rename in the app and are merged when Claude fixes the file', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    await typeWhileBroken(server, dir);

    const renamed = await server.api<DocInfo>('PATCH', '/api/docs/1', { path: 'b.md' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.error).toMatch(/nesting too deep/);
    expect(read(dir, 'docs/b.md')).toBe(BROKEN);
    expect(server.docs.headRevision(1)).toMatchObject({ kind: 'rename', content: TYPED });

    await claudeFixes(server, dir, 'docs/b.md', CLAUDE, MERGED);
    expect((await tree(server)).docs.map((info) => info.id)).toEqual([1]);
    await laterChangeIsExact(server, dir, 'docs/b.md');
  });

  it('survive a folder rename', async () => {
    const dir = tempProject({ 'docs/sub/a.md': BASE });
    const server = await startServer(dir);
    await typeWhileBroken(server, dir, 'docs/sub/a.md');
    const response = await server.api('PATCH', '/api/dirs', { from: 'sub', to: 'neu' });
    expect(response.status).toBe(200);
    expect((await doc(server))!.path).toBe('neu/a.md');
    expect((await doc(server))!.error).toMatch(/nesting too deep/);
    await claudeFixes(server, dir, 'docs/neu/a.md', CLAUDE, MERGED);
  });

  it('survive delete and restore; the restored document stays unavailable until the fix', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    await server.api<Thread>('POST', '/api/threads', { docId: 1, anchor: null, body: 'Frage', send: false });
    await typeWhileBroken(server, dir);

    expect((await server.api('DELETE', '/api/docs/1')).status).toBe(200);
    expect(fs.existsSync(path.join(dir, 'docs/a.md'))).toBe(false);
    const restored = await server.api<DocInfo>('POST', '/api/docs/1/restore');
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ id: 1, path: 'a.md', error: expect.stringMatching(/nesting too deep/) });
    expect(read(dir, 'docs/a.md')).toBe(BROKEN);
    expect((await tree(server)).trash).toEqual([]);
    expect((await server.api('POST', '/api/docs/1/restore')).status).toBe(409);
    expect(server.docs.headRevision(1)).toMatchObject({ kind: 'restore', content: TYPED });

    await claudeFixes(server, dir, 'docs/a.md', CLAUDE, MERGED);
    const docs = (await tree(server)).docs;
    expect(docs.map((info) => info.id)).toEqual([1]);
    expect(docs[0].openThreads).toBe(1);
    await laterChangeIsExact(server, dir, 'docs/a.md');
  });

  it('are merged exactly once over two broken phases in a row', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    await typeWhileBroken(server, dir);
    await claudeFixes(server, dir, 'docs/a.md', CLAUDE, MERGED);

    const typed2 = `${MERGED}\nSecond phase.\n`;
    await typeWhileBroken(server, dir, 'docs/a.md', typed2, BROKEN_2);
    const claude2 = `${MERGED}\nClaude again.\n`;
    await claudeFixes(server, dir, 'docs/a.md', claude2, `${MERGED}\nSecond phase.\n\nClaude again.\n`);
    expect(read(dir, 'docs/a.md').match(/Typed while broken\./g)).toHaveLength(1);
    await laterChangeIsExact(server, dir, 'docs/a.md');
  });

  it('are written as they are when the file returns to the last good content', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    await typeWhileBroken(server, dir);
    await claudeFixes(server, dir, 'docs/a.md', BASE, TYPED);
  });

  it('make revert wait for the fix', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    const first = server.docs.headRevision(1)!.id;
    await typeWhileBroken(server, dir);
    expect((await server.api('POST', '/api/docs/1/revert', { revId: first })).status).toBe(409);
    await claudeFixes(server, dir, 'docs/a.md', CLAUDE, MERGED);
    expect((await server.api('POST', '/api/docs/1/revert', { revId: first })).status).toBe(200);
    expect(read(dir, 'docs/a.md')).toBe(BASE);
    await laterChangeIsExact(server, dir, 'docs/a.md');
  });

  it('follow a move of the broken file on disk', async () => {
    const dir = tempProject({ 'docs/a.md': BASE, 'docs/z.md': '# Z\n\n[a](a.md)\n' });
    const server = await startServer(dir);
    await typeWhileBroken(server, dir);
    fs.renameSync(path.join(dir, 'docs/a.md'), path.join(dir, 'docs/b.md'));
    await waitFor(async () => (await doc(server))?.path === 'b.md', 'document follows the move');
    expect((await doc(server))!.error).toMatch(/nesting too deep/);
    await waitFor(() => read(dir, 'docs/z.md') === '# Z\n\n[a](b.md)\n', 'links rewritten');
    await claudeFixes(server, dir, 'docs/b.md', CLAUDE, MERGED);
    expect((await tree(server)).docs.map((info) => info.path)).toEqual(['b.md', 'z.md']);
  });

  it('typed and removed again: the trashed text is the base, not the earlier pending edit', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    const { ydoc } = await connectDoc(server, 1);
    write(dir, 'docs/a.md', BROKEN);
    await waitFor(async () => (await doc(server))?.error, 'document unavailable');
    applyMarkdownToYDoc(ydoc, TYPED);
    await waitFor(() => pendingRev(server) !== null, 'typed text pending');
    applyMarkdownToYDoc(ydoc, BASE);
    await waitFor(() => pendingRev(server) === null, 'nothing pending any more');
    fs.rmSync(path.join(dir, 'docs/a.md'));
    await waitFor(async () => (await tree(server)).trash.some((item) => item.id === 1), 'trashed');
    expect((await server.api<{ markdown: string }>('GET', '/api/docs/1/markdown')).body.markdown).toBe(BASE);
    expect(server.docs.headRevision(1)).toMatchObject({ kind: 'delete', content: BASE });
  });

  it('keep a document whose file disappears listed until the file is back', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    await typeWhileBroken(server, dir);
    fs.rmSync(path.join(dir, 'docs/a.md'));
    await waitFor(async () => (await doc(server))?.error === MISSING_WITH_EDITS, 'missing, edits kept');
    await sleep(300);
    expect((await tree(server)).trash).toEqual([]);
    await server.close();

    const restarted = await startServer(dir);
    expect((await doc(restarted))!.error).toBe(MISSING_WITH_EDITS);
    expect(pendingRev(restarted)).not.toBeNull();
    await claudeFixes(restarted, dir, 'docs/a.md', CLAUDE, MERGED);
  });

  describe('typed just before the file is removed on disk, unloaded before the watcher decides', () => {
    const LONG = '# A\n\nA paragraph long enough to be recognised as the same file after a move.\n';
    const EDITED = `${LONG}\nTyped right before.\n`;

    async function typeThenRemove(server: Server, remove: () => void): Promise<void> {
      const { ydoc, provider, close } = await connectDoc(server, 1);
      applyMarkdownToYDoc(ydoc, EDITED);
      remove();
      await waitFor(() => !provider.hasUnsyncedChanges, 'edit received');
      close();
      await waitFor(() => !server.docs.live.has(1), 'document unloaded');
    }

    it('rm: the document is kept with the edits', async () => {
      const dir = tempProject({ 'docs/a.md': LONG });
      const server = await startServer(dir, { renameWindowMs: 300 });
      await typeThenRemove(server, () => fs.rmSync(path.join(dir, 'docs/a.md')));
      await waitFor(async () => (await doc(server))?.error === MISSING_WITH_EDITS, 'missing, edits kept');
      expect((await server.api<{ markdown: string }>('GET', '/api/docs/1/markdown')).body.markdown).toBe(EDITED);
      await claudeFixes(server, dir, 'docs/a.md', LONG, EDITED);
    });

    it('mv: the edits are written to the moved file', async () => {
      const dir = tempProject({ 'docs/a.md': LONG });
      const server = await startServer(dir, { renameWindowMs: 300 });
      await typeThenRemove(server, () => fs.renameSync(path.join(dir, 'docs/a.md'), path.join(dir, 'docs/b.md')));
      await waitFor(() => fs.existsSync(path.join(dir, 'docs/b.md')) && read(dir, 'docs/b.md') === EDITED, 'edits written to the moved file');
      expect(await doc(server)).toMatchObject({ path: 'b.md' });
      expect((await doc(server))!.error).toBeUndefined();
      expect(pendingRev(server)).toBeNull();
    });

    it('rm, then the server stops: the edits survive the restart', async () => {
      const dir = tempProject({ 'docs/a.md': LONG });
      const server = await startServer(dir, { renameWindowMs: 300, storeDebounceMs: 5000, storeMaxDebounceMs: 10_000 });
      const { ydoc, provider } = await connectDoc(server, 1);
      applyMarkdownToYDoc(ydoc, EDITED);
      await waitFor(() => !provider.hasUnsyncedChanges, 'edit received');
      fs.rmSync(path.join(dir, 'docs/a.md'));
      await server.close();
      const restarted = await startServer(dir);
      expect((await doc(restarted))?.error).toBe(MISSING_WITH_EDITS);
      expect((await restarted.api<{ markdown: string }>('GET', '/api/docs/1/markdown')).body.markdown).toBe(EDITED);
    });
  });

  it('are written when the user moves a document with a missing file to the trash and back', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    await typeWhileBroken(server, dir);
    fs.rmSync(path.join(dir, 'docs/a.md'));
    await waitFor(async () => (await doc(server))?.error === MISSING_WITH_EDITS, 'missing, edits kept');
    expect((await server.api('DELETE', '/api/docs/1')).status).toBe(200);
    const restored = await server.api<DocInfo>('POST', '/api/docs/1/restore');
    expect(restored.status).toBe(200);
    expect(restored.body.error).toBeUndefined();
    expect(read(dir, 'docs/a.md')).toBe(TYPED);
    expect(pendingRev(server)).toBeNull();
  });

  describe('survive a restart', () => {
    it('while the file is broken (stored Y state and pending revision)', async () => {
      const dir = tempProject({ 'docs/a.md': BASE });
      const server = await startServer(dir);
      await typeWhileBroken(server, dir);
      await server.close();
      const restarted = await startServer(dir);
      expect((await doc(restarted))!.error).toMatch(/nesting too deep/);
      expect((await restarted.api<{ markdown: string }>('GET', '/api/docs/1/markdown')).body.markdown).toBe(TYPED);
      await claudeFixes(restarted, dir, 'docs/a.md', CLAUDE, MERGED);
    });

    it('after a rename while broken', async () => {
      const dir = tempProject({ 'docs/a.md': BASE });
      const server = await startServer(dir);
      await typeWhileBroken(server, dir);
      await server.api('PATCH', '/api/docs/1', { path: 'b.md' });
      await server.close();
      const restarted = await startServer(dir);
      expect((await doc(restarted))).toMatchObject({ path: 'b.md', error: expect.stringMatching(/nesting too deep/) });
      await claudeFixes(restarted, dir, 'docs/b.md', CLAUDE, MERGED);
    });

    it('in the trash, and after the restore', async () => {
      const dir = tempProject({ 'docs/a.md': BASE });
      const server = await startServer(dir);
      await typeWhileBroken(server, dir);
      await server.api('DELETE', '/api/docs/1');
      await server.close();
      const second = await startServer(dir);
      expect((await tree(second)).trash.map((item) => item.id)).toEqual([1]);
      expect((await second.api('POST', '/api/docs/1/restore')).status).toBe(200);
      await second.close();
      const third = await startServer(dir);
      expect((await doc(third))!.error).toMatch(/nesting too deep/);
      await claudeFixes(third, dir, 'docs/a.md', CLAUDE, MERGED);
    });

    it('with the file fixed while the server was down', async () => {
      const dir = tempProject({ 'docs/a.md': BASE });
      const server = await startServer(dir);
      await typeWhileBroken(server, dir);
      await server.close();
      write(dir, 'docs/a.md', CLAUDE);
      const restarted = await startServer(dir);
      expect(read(dir, 'docs/a.md')).toBe(MERGED);
      expect(pendingRev(restarted)).toBeNull();
      expect((await doc(restarted))!.error).toBeUndefined();
    });
  });
});

describe('no false merges in normal flows', () => {
  it('edits written fine, coalesced, then an external change by Claude', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    const { ydoc } = await connectDoc(server, 1);
    applyMarkdownToYDoc(ydoc, `${BASE}\nOne.\n`);
    await waitFor(() => read(dir, 'docs/a.md').includes('One.'), 'first edit written');
    applyMarkdownToYDoc(ydoc, `${BASE}\nOne. Two.\n`);
    await waitFor(() => read(dir, 'docs/a.md').includes('Two.'), 'second edit written');
    expect(pendingRev(server)).toBeNull();
    write(dir, 'docs/a.md', CLAUDE);
    await waitFor(() => yDocToMarkdown(ydoc) === CLAUDE, 'browser shows Claude content');
    await sleep(150);
    expect(read(dir, 'docs/a.md')).toBe(CLAUDE);
  });

  it('rename of a healthy document and a revert, each followed by a change by Claude', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    const first = server.docs.headRevision(1)!.id;
    const { ydoc, close } = await connectDoc(server, 1);
    applyMarkdownToYDoc(ydoc, `${BASE}\nUser line.\n`);
    await waitFor(() => read(dir, 'docs/a.md').includes('User line.'), 'edit written');
    close();
    await waitFor(() => !server.docs.live.has(1), 'unloaded');
    expect((await server.api('PATCH', '/api/docs/1', { path: 'b.md' })).status).toBe(200);
    expect(pendingRev(server)).toBeNull();
    write(dir, 'docs/b.md', CLAUDE);
    await waitFor(() => server.docs.headRevision(1)?.content === CLAUDE, 'Claude change recorded');
    await sleep(100);
    expect(read(dir, 'docs/b.md')).toBe(CLAUDE);

    expect((await server.api('POST', '/api/docs/1/revert', { revId: first })).status).toBe(200);
    await laterChangeIsExact(server, dir, 'docs/b.md');
  });
});

describe('document operations are all or nothing', () => {
  const failOnce = (server: Server) => {
    const original = server.docs.record.bind(server.docs);
    let failed = false;
    server.docs.record = (...args) => {
      if (!failed) {
        failed = true;
        throw new ApiFailure(500, 'internal', 'simulated failure');
      }
      return original(...args);
    };
  };

  it('restore of an unparseable file without pending edits keeps the document', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    write(dir, 'docs/a.md', BROKEN);
    await waitFor(async () => (await doc(server))?.error, 'unavailable');
    expect((await server.api('DELETE', '/api/docs/1')).status).toBe(200);
    const restored = await server.api<DocInfo>('POST', '/api/docs/1/restore');
    expect(restored.status).toBe(200);
    expect(restored.body.error).toMatch(/nesting too deep/);
    write(dir, 'docs/a.md', CLAUDE);
    await waitFor(async () => (await doc(server))?.error === undefined, 'available');
    expect((await tree(server)).docs.map((info) => info.id)).toEqual([1]);
    expect(server.docs.getDoc(1)!.content).toBe(CLAUDE);
  });

  it('restore rolls the file back when the database step fails', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const server = await startServer(dir);
    await server.api('DELETE', '/api/docs/1');
    failOnce(server);
    expect((await server.api('POST', '/api/docs/1/restore')).status).toBe(500);
    expect(fs.existsSync(path.join(dir, 'docs/a.md'))).toBe(false);
    expect((await tree(server)).trash.map((item) => item.id)).toEqual([1]);
    expect((await server.api('POST', '/api/docs/1/restore')).status).toBe(200);
    expect(read(dir, 'docs/a.md')).toBe(BASE);
  });

  it('delete, rename, folder rename and revert roll back the file system', async () => {
    const dir = tempProject({ 'docs/sub/a.md': BASE });
    const server = await startServer(dir);
    const first = server.docs.headRevision(1)!.id;
    write(dir, 'docs/sub/a.md', CLAUDE);
    await waitFor(() => server.docs.getDoc(1)!.content === CLAUDE, 'change recorded');

    failOnce(server);
    expect((await server.api('DELETE', '/api/docs/1')).status).toBe(500);
    expect(read(dir, 'docs/sub/a.md')).toBe(CLAUDE);
    expect((await doc(server))!.path).toBe('sub/a.md');

    failOnce(server);
    expect((await server.api('PATCH', '/api/docs/1', { path: 'sub/b.md' })).status).toBe(500);
    expect(fs.existsSync(path.join(dir, 'docs/sub/b.md'))).toBe(false);
    expect(read(dir, 'docs/sub/a.md')).toBe(CLAUDE);

    failOnce(server);
    expect((await server.api('PATCH', '/api/dirs', { from: 'sub', to: 'neu' })).status).toBe(500);
    expect(fs.existsSync(path.join(dir, 'docs/neu'))).toBe(false);
    expect((await doc(server))!.path).toBe('sub/a.md');

    failOnce(server);
    expect((await server.api('POST', '/api/docs/1/revert', { revId: first })).status).toBe(500);
    expect(read(dir, 'docs/sub/a.md')).toBe(CLAUDE);
    expect(server.docs.getDoc(1)!.content).toBe(CLAUDE);
    await sleep(100);
    expect((await server.api<RevisionListResponse>('GET', '/api/docs/1/revisions')).body.revisions.map((rev) => rev.kind)).toEqual(['edit', 'baseline']);
  });
});

describe('unparseable files and the log', () => {
  it('opening or asking about an unparseable document logs one line, no stack trace', async () => {
    const dir = tempProject({ 'docs/a.md': BASE });
    const lines: string[] = [];
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const server = await startServer(dir);
      (server.docs as unknown as { log: (line: string) => void }).log = (line) => lines.push(line);
      write(dir, 'docs/a.md', BROKEN);
      await waitFor(async () => (await doc(server))?.error, 'unavailable');
      const asked = await server.claudeApi<{ code: string }>('POST', '/api/claude/ask', { path: 'a.md', body: 'Frage' });
      expect(asked.status).toBe(409);
      expect(asked.body.code).toBe('unavailable');
      await expect(connectDoc(server, 1)).rejects.toThrow();
      expect(errors).not.toHaveBeenCalled();
      expect(lines.filter((line) => line.startsWith('unavailable:'))).toEqual([expect.stringMatching(/^unavailable: a\.md: .*nesting too deep/)]);
    } finally {
      errors.mockRestore();
    }
  });
});

describe('database migration', () => {
  it('marks stored edits of an existing database as pending', () => {
    const dir = tempProject();
    const file = path.join(dir, 'db.sqlite');
    const db = new Db(file);
    db.raw.exec(`ALTER TABLE docs DROP COLUMN pending_rev; PRAGMA user_version = 3;
      INSERT INTO docs (id, path, last_path, content, created_at, updated_at) VALUES (1, 'a.md', 'a.md', 'base', 'x', 'x'), (2, 'b.md', 'b.md', 'same', 'x', 'x');
      INSERT INTO revisions (id, doc_id, author, kind, created_at, updated_at, content, added, removed) VALUES
        (1, 1, 'claude', 'baseline', 'x', 'x', 'base', 1, 0), (2, 1, 'user', 'edit', 'x', 'x', 'typed', 1, 1),
        (3, 2, 'claude', 'baseline', 'x', 'x', 'old', 1, 0), (4, 2, 'user', 'edit', 'x', 'x', 'same', 1, 1);`);
    db.close();
    const migrated = new Db(file);
    expect(migrated.all('SELECT id, pending_rev FROM docs ORDER BY id')).toEqual([
      { id: 1, pending_rev: 2 },
      { id: 2, pending_rev: null },
    ]);
    migrated.close();
  });
});
