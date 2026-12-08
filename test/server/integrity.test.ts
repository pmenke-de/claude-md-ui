import fs from 'node:fs';
import path from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { createServer, type RunningServer } from '../../src/server/server.ts';
import type { RevisionListResponse, TreeResponse } from '../../src/shared/api.ts';
import type * as YDocModule from '../../src/shared/ydoc.ts';
import { applyMarkdownToYDoc } from '../../src/shared/ydoc.ts';
import { cleanup, connectDoc, FAST, read, sleep, startServer, tempProject, waitFor, write } from './helpers.ts';

/** When set, the server's serialisation of a Y.Doc differs from the stored content (a round-trip bug). */
const roundTrip = vi.hoisted(() => ({ broken: false }));

vi.mock('../../src/shared/ydoc.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof YDocModule>();
  return {
    ...actual,
    yDocToMarkdown: (ydoc: Y.Doc) => {
      const md = actual.yDocToMarkdown(ydoc);
      return roundTrip.broken ? md.replace('Some text.', 'Some text, changed by the round trip.') : md;
    },
  };
});

afterEach(async () => {
  roundTrip.broken = false;
  await cleanup();
});

const revisionCount = async (server: { api: <T>(method: string, pathname: string) => Promise<{ body: T }> }, id: number) =>
  (await server.api<RevisionListResponse>('GET', `/api/docs/${id}/revisions`)).body.revisions.length;

describe('opening a document never touches the file', () => {
  const files = {
    // Canonical, with constructs whose marks live on inline atoms.
    'docs/a.md': '# Readme\n\n[![CI](https://x/badge.svg)](https://x/actions) **see [[Other]]**\n\nSome text.\n',
    // Not canonical (bullets, setext heading, wrapped lines).
    'docs/b.md': 'Title\n=====\n\n* one\n* two\n\nwrapped\nparagraph   text\n\nSome text.\n',
  };

  it('for browser connections, inbox flushes, cmu ask and shutdown', async () => {
    const dir = tempProject(files);
    const server = await startServer(dir);
    const before = (await server.api<TreeResponse>('GET', '/api/tree')).body.docs;
    const counts = await Promise.all(before.map((doc) => revisionCount(server, doc.id)));
    for (const doc of before) await connectDoc(server, doc.id);
    await sleep(150);
    await server.claudeApi('GET', '/api/claude/inbox');
    const asked = await server.claudeApi('POST', '/api/claude/ask', { path: 'b.md', quote: 'Some text', body: 'question?' });
    expect(asked.status).toBe(201);
    await sleep(150);
    expect(read(dir, 'docs/a.md')).toBe(files['docs/a.md']);
    expect(read(dir, 'docs/b.md')).toBe(files['docs/b.md']);
    expect(await Promise.all(before.map((doc) => revisionCount(server, doc.id)))).toEqual(counts);
    await server.close();
    expect(read(dir, 'docs/a.md')).toBe(files['docs/a.md']);
    expect(read(dir, 'docs/b.md')).toBe(files['docs/b.md']);
  });

  it('for cmu ask on a document nobody has open', async () => {
    const dir = tempProject(files);
    const server = await startServer(dir);
    const asked = await server.claudeApi('POST', '/api/claude/ask', { path: 'a.md', quote: 'Some text', body: 'question?' });
    expect(asked.status).toBe(201);
    await sleep(150);
    expect(read(dir, 'docs/a.md')).toBe(files['docs/a.md']);
    expect(await revisionCount(server, 1)).toBe(1);
  });
});

describe('store guard', () => {
  async function start(dir: string): Promise<{ server: RunningServer & { api: (m: string, p: string) => Promise<{ body: unknown }> }; logs: string[] }> {
    const logs: string[] = [];
    const running = await createServer({ projectDir: dir, port: 0, timings: FAST, writeServerJson: false, webDir: path.join(dir, 'no-web'), log: (line) => logs.push(line) });
    const api = async (method: string, pathname: string) => {
      const response = await fetch(`http://127.0.0.1:${running.port}${pathname}`, { method, headers: { Origin: `http://localhost:${running.port}` } });
      return { body: (await response.json()) as unknown };
    };
    return { server: { ...running, api }, logs };
  }

  it('leaves the file alone when the serialisation differs without a client edit, and writes real edits', async () => {
    const md = '# Title\n\nSome text.\n';
    const dir = tempProject({ 'docs/a.md': md });
    const { server, logs } = await start(dir);
    try {
      roundTrip.broken = true;
      const { ydoc } = await connectDoc(server, 1);
      await fetch(`http://127.0.0.1:${server.port}/api/claude/inbox`, { headers: { 'X-CMU-Client': 'cli' } });
      await sleep(150);
      expect(read(dir, 'docs/a.md')).toBe(md);
      expect(logs).toContain('round-trip mismatch for a.md');
      const revisions = (await server.api('GET', '/api/docs/1/revisions')).body as RevisionListResponse;
      expect(revisions.revisions).toHaveLength(1);

      roundTrip.broken = false;
      applyMarkdownToYDoc(ydoc, '# Title\n\nSome text, edited.\n');
      await waitFor(() => read(dir, 'docs/a.md') === '# Title\n\nSome text, edited.\n', 'write of a real edit');
    } finally {
      await server.close();
    }
  });
});

describe('unreadable or pathological files', () => {
  it('do not prevent start-up and are refused cleanly', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n', 'docs/locked.md': '# L\n', 'docs/deep.md': '# D\n' });
    const first = await startServer(dir);
    await first.close();
    fs.chmodSync(path.join(dir, 'docs/locked.md'), 0o000);
    write(dir, 'docs/deep.md', `${'>'.repeat(1500)} x\n`);
    write(dir, 'docs/new-deep.md', `${'- '.repeat(2000)}x\n`);
    try {
      const started = performance.now();
      const server = await startServer(dir);
      expect(performance.now() - started).toBeLessThan(3000);
      const tree = (await server.api<TreeResponse>('GET', '/api/tree')).body;
      const byPath = Object.fromEntries(tree.docs.map((doc) => [doc.path, doc]));
      expect(Object.keys(byPath)).toEqual(['a.md', 'deep.md', 'locked.md']);
      expect(byPath['a.md'].error).toBeUndefined();
      expect(byPath['locked.md'].error).toMatch(/EACCES/);
      expect(byPath['deep.md'].error).toMatch(/nesting too deep/);

      // The editor connection for an unavailable document is refused; others work.
      const ydoc = new Y.Doc();
      const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${server.port}/collab`, WebSocketPolyfill: WebSocket });
      const provider = new HocuspocusProvider({ websocketProvider: socket, name: `doc:${byPath['deep.md'].id}`, document: ydoc });
      provider.attach();
      await sleep(300);
      expect(provider.synced).toBe(false);
      provider.destroy();
      socket.destroy();
      const { ydoc: ok } = await connectDoc(server, byPath['a.md'].id);
      expect(ok.getXmlFragment('default').length).toBeGreaterThan(0);

      // Fixing the file makes it available again.
      write(dir, 'docs/deep.md', '# D fixed\n');
      await waitFor(async () => {
        const docs = (await server.api<TreeResponse>('GET', '/api/tree')).body.docs;
        return docs.find((doc) => doc.path === 'deep.md' && !doc.error && doc.title === 'D fixed');
      }, 'deep.md available again');
    } finally {
      fs.chmodSync(path.join(dir, 'docs/locked.md'), 0o644);
    }
  });
});
