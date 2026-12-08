import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';
import type { Timings } from '../../src/server/options.ts';
import { createServer, type RunningServer } from '../../src/server/server.ts';

export const FAST: Partial<Timings> = {
  storeDebounceMs: 40,
  storeMaxDebounceMs: 200,
  watchDebounceMs: 15,
  renameWindowMs: 150,
  listeningGraceMs: 150,
  keepAliveMs: 1000,
  eventCoalesceMs: 5,
};

const tempDirs: string[] = [];

export function tempProject(files: Record<string, string> = {}): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cmu-test-')));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return dir;
}

export interface TestServer extends RunningServer {
  api<T = unknown>(method: string, pathname: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: T }>;
  claudeApi<T = unknown>(method: string, pathname: string, body?: unknown): Promise<{ status: number; body: T }>;
  origin: string;
}

const cleanups: Array<() => Promise<void> | void> = [];

export async function startServer(projectDir: string, timings: Partial<Timings> = {}, extra: { writeServerJson?: boolean } = {}): Promise<TestServer> {
  const server = await createServer({ projectDir, port: 0, timings: { ...FAST, ...timings }, writeServerJson: extra.writeServerJson ?? false, webDir: path.join(projectDir, 'no-web') });
  const origin = `http://localhost:${server.port}`;
  const request = async <T>(method: string, pathname: string, body: unknown, headers: Record<string, string>) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${pathname}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // plain text
    }
    return { status: response.status, body: parsed as T };
  };
  const test: TestServer = {
    ...server,
    origin,
    api: (method, pathname, body, headers = {}) => request(method, pathname, body, { Origin: origin, ...headers }),
    claudeApi: (method, pathname, body) => request(method, pathname, body, { 'X-CMU-Client': 'cli' }),
  };
  cleanups.push(() => server.close());
  return test;
}

/** Closes everything started by the helpers (call in afterEach). */
export async function cleanup(): Promise<void> {
  while (cleanups.length) await cleanups.pop()!();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

export async function waitFor<T>(fn: () => T | Promise<T>, what = 'condition', timeoutMs = 4000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value as NonNullable<T>;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A browser-like collaboration client for one document. */
export async function connectDoc(server: RunningServer, docId: number): Promise<{ ydoc: Y.Doc; provider: HocuspocusProvider; close: () => void }> {
  const ydoc = new Y.Doc();
  const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${server.port}/collab`, WebSocketPolyfill: WebSocket });
  const provider = new HocuspocusProvider({ websocketProvider: socket, name: `doc:${docId}`, document: ydoc });
  provider.attach();
  await waitFor(() => provider.synced, 'provider sync');
  const close = () => {
    provider.destroy();
    socket.destroy();
  };
  cleanups.push(close);
  return { ydoc, provider, close };
}

export function read(projectDir: string, rel: string): string {
  return fs.readFileSync(path.join(projectDir, rel), 'utf8');
}

export function write(projectDir: string, rel: string, content: string): void {
  const file = path.join(projectDir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
