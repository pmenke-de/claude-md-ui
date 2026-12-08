import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { UiEvent } from '../../src/shared/api.ts';
import { cleanup, startServer, tempProject, waitFor, write } from './helpers.ts';

afterEach(cleanup);

function subscribe(port: number): { events: UiEvent[]; close: () => void } {
  const events: UiEvent[] = [];
  let buffer = '';
  const request = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: `localhost:${port}` } }, (response) => {
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split('\n').find((line) => line.startsWith('data: '));
        if (data) events.push(JSON.parse(data.slice(6)) as UiEvent);
      }
    });
  });
  request.on('error', () => {});
  return { events, close: () => request.destroy() };
}

describe('UI events', () => {
  it('streams project, tree, revision and thread events', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    const server = await startServer(dir);
    const stream = subscribe(server.port);
    try {
      await waitFor(() => stream.events.find((event) => event.type === 'project'), 'initial project event');
      write(dir, 'docs/a.md', '# A\n\nChanged by Claude.\n');
      const revision = await waitFor(() => stream.events.find((event) => event.type === 'revision'), 'revision event');
      expect(revision).toMatchObject({ type: 'revision', revision: { author: 'claude', kind: 'edit', path: 'a.md' } });
      await waitFor(() => stream.events.find((event) => event.type === 'tree'), 'tree event');
      await server.api('POST', '/api/threads', { docId: 1, anchor: null, body: 'Frage', send: false });
      const thread = await waitFor(() => stream.events.find((event) => event.type === 'thread'), 'thread event');
      expect(thread).toMatchObject({ type: 'thread', thread: { docId: 1, messages: [{ body: 'Frage', collected: true }] } });
      await waitFor(
        () => stream.events.find((event) => event.type === 'project' && event.project.collectedMessages === 1),
        'project event with the collected message',
      );
    } finally {
      stream.close();
    }
  });
});
