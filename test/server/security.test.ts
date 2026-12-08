import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { cleanup, startServer, tempProject } from './helpers.ts';

afterEach(cleanup);

function rawRequest(port: number, options: { method?: string; path: string; headers: Record<string, string> }): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: options.headers }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', reject);
    request.end();
  });
}

function upgrade(port: number, headers: Record<string, string>): Promise<'open' | number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/collab`, { headers });
    ws.on('open', () => {
      ws.close();
      resolve('open');
    });
    ws.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
    ws.on('error', () => resolve(-1));
  });
}

describe('security', () => {
  it('rejects foreign Host headers', async () => {
    const server = await startServer(tempProject({ 'docs/a.md': '# A\n' }));
    expect(await rawRequest(server.port, { path: '/api/tree', headers: { Host: 'evil.example:80' } })).toBe(403);
    expect(await rawRequest(server.port, { path: '/api/tree', headers: { Host: `localhost:${server.port}` } })).toBe(200);
    expect(await rawRequest(server.port, { path: '/api/tree', headers: { Host: `127.0.0.1:${server.port}` } })).toBe(200);
  });

  it('rejects state-changing requests from foreign origins', async () => {
    const server = await startServer(tempProject({ 'docs/a.md': '# A\n' }));
    const post = (headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${server.port}/api/threads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ docId: 1, anchor: null, body: 'hi', send: true }),
      });
    expect((await post({ Origin: 'http://evil.example' })).status).toBe(403);
    expect((await post({ Origin: 'null' })).status).toBe(403);
    expect((await post({ Origin: server.origin })).status).toBe(201);
    // GETs from other origins are harmless (no CORS headers), Claude endpoints are not
    expect((await fetch(`http://127.0.0.1:${server.port}/api/tree`, { headers: { Origin: 'http://evil.example' } })).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${server.port}/api/claude/inbox`)).status).toBe(403);
    expect((await fetch(`http://127.0.0.1:${server.port}/api/claude/inbox`, { headers: { 'X-CMU-Client': 'cli', Origin: 'http://evil.example' } })).status).toBe(403);
    expect((await fetch(`http://127.0.0.1:${server.port}/api/claude/inbox`, { headers: { 'X-CMU-Client': 'cli' } })).status).toBe(200);
  });

  it('rejects WebSocket upgrades from foreign origins', async () => {
    const server = await startServer(tempProject({ 'docs/a.md': '# A\n' }));
    expect(await upgrade(server.port, { Origin: 'http://evil.example' })).toBe(403);
    expect(await upgrade(server.port, { Origin: server.origin })).toBe('open');
  });
});
