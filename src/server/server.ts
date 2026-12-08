import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Hocuspocus } from '@hocuspocus/server';
import { getRequestListener } from '@hono/node-server';
import { WebSocketServer } from 'ws';
import type * as Y from 'yjs';
import type { ProjectInfo, UiEvent, WatchEvent } from '../shared/api.ts';
import { ClaudeService } from './claude.ts';
import { Db } from './db.ts';
import { EventHub } from './events.ts';
import { createApp } from './http.ts';
import { APP_DIR, APP_VERSION, DATA_DIR_NAME, DEFAULT_TIMINGS, DEV_PORT, type ServerOptions, type Timings } from './options.ts';
import { derivePort, ensureGitExclude, type ServerJson, serverJsonPath } from './project.ts';
import { DocStore } from './store.ts';
import { ThreadStore } from './threads.ts';
import { ApiFailure, nowIso, toPosix } from './util.ts';

export interface RunningServer {
  url: string;
  port: number;
  projectDir: string;
  docsRoot: string;
  timings: Timings;
  docs: DocStore;
  claude: ClaudeService;
  hocuspocus: Hocuspocus;
  close(): Promise<void>;
}

const DOC_NAME = /^doc:(\d+)$/;

function docIdOf(documentName: string): number {
  const match = DOC_NAME.exec(documentName);
  if (!match) throw new Error(`unknown document ${documentName}`);
  return Number(match[1]);
}

/** Starts the server for one project. Resolves once it listens. */
export async function createServer(options: ServerOptions): Promise<RunningServer> {
  const projectDir = fs.realpathSync(path.resolve(options.projectDir));
  const docsRoot = path.resolve(projectDir, options.docsDir ?? 'docs');
  const docsBack = path.relative(projectDir, docsRoot);
  if (docsBack.startsWith('..') || path.isAbsolute(docsBack)) throw new Error(`docs directory ${docsRoot} is outside the project`);
  fs.mkdirSync(docsRoot, { recursive: true });
  const dataDir = path.join(projectDir, DATA_DIR_NAME);
  fs.mkdirSync(dataDir, { recursive: true });
  ensureGitExclude(projectDir);
  const timings: Timings = { ...DEFAULT_TIMINGS, ...options.timings };
  const log = options.log ?? (() => {});
  const dev = options.dev ?? process.env.CMU_DEV === '1';
  const webDir = path.resolve(options.webDir ?? path.join(APP_DIR, 'dist', 'web'));

  const db = new Db(path.join(dataDir, 'db.sqlite'));
  let port = 0;
  let projectInfo: () => ProjectInfo = () => {
    throw new Error('not ready');
  };
  const events = new EventHub(timings.eventCoalesceMs, () => projectInfo());
  const docs = new DocStore({ db, docsRoot, dataDir, events, timings, log });
  const threads = new ThreadStore(db, docs, events);

  let closing = false;
  const inflight = new Set<Promise<unknown>>();
  const track = <T>(promise: Promise<T>): Promise<T> => {
    inflight.add(promise);
    void promise.finally(() => inflight.delete(promise)).catch(() => undefined);
    return promise;
  };

  const hocuspocus = new Hocuspocus({
    name: 'claude-md-ui',
    quiet: true,
    debounce: timings.storeDebounceMs,
    maxDebounce: timings.storeMaxDebounceMs,
    unloadImmediately: true,
    async onLoadDocument({ documentName, document }) {
      if (closing) throw new Error('server is shutting down');
      const id = docIdOf(documentName);
      try {
        await track(docs.loadDocument(id, document));
      } catch (error) {
        // An unavailable file is logged once per reason, a deleted document is an expected
        // refusal: Hocuspocus logs every error that has a message, with its stack.
        if (error instanceof ApiFailure || docs.isUnavailable(id)) throw new Error('', { cause: error });
        throw error;
      }
    },
    async onStoreDocument({ documentName, document }) {
      if (closing && !docs.live.has(docIdOf(documentName))) return;
      await track(docs.storeDocument(docIdOf(documentName), document));
    },
    async afterUnloadDocument({ documentName }) {
      if (!hocuspocus.documents.has(documentName)) docs.documentUnloaded(docIdOf(documentName));
    },
  });
  docs.closeConnections = (docId) => hocuspocus.closeConnections(`doc:${docId}`);

  const claude = new ClaudeService({
    db,
    docs,
    threads,
    events,
    timings,
    log,
    openDocument: async (docId) => {
      const connection = await hocuspocus.openDirectConnection(`doc:${docId}`, { internal: true });
      return { ydoc: connection.document as unknown as Y.Doc, release: () => connection.disconnect() };
    },
  });

  projectInfo = () => ({
    name: path.basename(projectDir),
    projectDir,
    docsRoot: toPosix(path.relative(projectDir, docsRoot)) || '.',
    claude: claude.status(),
    collectedMessages: threads.collectedCount(),
    unreportedDocs: docs.countUnreportedDocs(),
    ...(docs.caseInsensitive ? { caseInsensitive: true } : {}),
  });

  await docs.startWatcher();
  for (const move of docs.scan()) await docs.relink(move, 'claude');

  // ---------- security
  const allowedHosts = () => {
    const hosts = [`localhost:${port}`, `127.0.0.1:${port}`];
    if (dev) hosts.push(`localhost:${DEV_PORT}`, `127.0.0.1:${DEV_PORT}`);
    return hosts;
  };
  const allowedOrigins = () => allowedHosts().map((host) => `http://${host}`);
  /** Returns a reason when the request must be rejected. */
  const rejectReason = (req: IncomingMessage, upgrade: boolean): string | null => {
    if (!allowedHosts().includes(String(req.headers.host ?? ''))) return 'host not allowed';
    const pathname = (req.url ?? '/').split('?')[0];
    const claudeApi = pathname.startsWith('/api/claude/');
    const stateChanging = upgrade || claudeApi || !['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? 'GET');
    const origin = req.headers.origin;
    if (stateChanging && origin !== undefined && !allowedOrigins().includes(origin)) return 'origin not allowed';
    if (stateChanging && req.headers['sec-fetch-site'] === 'cross-site') return 'cross-site request';
    if (claudeApi && req.headers['x-cmu-client'] !== 'cli') return 'Claude endpoints are for the cmu CLI only';
    return null;
  };

  // ---------- server-sent events
  const streams = new Set<ServerResponse>();
  const openStream = (req: IncomingMessage, res: ServerResponse, onClose: () => void) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    streams.add(res);
    const keepAlive = setInterval(() => res.write(': ping\n\n'), timings.keepAliveMs);
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      streams.delete(res);
      onClose();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    return (data: UiEvent | WatchEvent) => {
      if (!closed) res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
  };

  const honoListener = getRequestListener(createApp({ db, docs, threads, claude, projectInfo: () => projectInfo(), url: () => `http://localhost:${port}/`, webDir }).fetch);

  const server = http.createServer((req, res) => {
    const reason = rejectReason(req, false);
    if (reason) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: reason, code: 'forbidden' }));
      return;
    }
    const pathname = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && pathname === '/api/events') {
      let unsubscribe = () => {};
      const send = openStream(req, res, () => unsubscribe());
      unsubscribe = events.subscribe(send);
      send({ type: 'project', project: projectInfo() });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/claude/watch') {
      let remove = () => {};
      const send = openStream(req, res, () => remove());
      remove = claude.addWatcher(send);
      return;
    }
    void honoListener(req, res);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const pathname = (req.url ?? '/').split('?')[0];
    const reason = pathname === '/collab' || pathname.startsWith('/collab/') ? rejectReason(req, true) : 'not found';
    if (reason || closing) {
      socket.end(`HTTP/1.1 ${reason === 'not found' ? '404 Not Found' : '403 Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(key, value);
        else if (Array.isArray(value)) headers.set(key, value.join(', '));
      }
      const request = new Request(`http://${req.headers.host}${req.url ?? '/'}`, { headers });
      const connection = hocuspocus.handleConnection(ws as unknown as WebSocket, request);
      ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
        const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
        connection.handleMessage(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      });
      ws.on('close', (code: number, reason: Buffer) => connection.handleClose({ code, reason: reason.toString() }));
      ws.on('pong', () => connection.touch());
      ws.on('error', (error: Error) => log(`websocket error: ${error.message}`));
    });
  });

  // ---------- listen
  const listen = (candidate: number) =>
    new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(candidate, '127.0.0.1');
    });
  try {
    if (options.port === 0) await listen(0);
    else {
      const start = options.port ?? derivePort(projectDir);
      for (let attempt = 0; ; attempt++) {
        try {
          await listen(start + attempt);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || options.strictPort || attempt >= 199) throw error;
        }
      }
    }
  } catch (error) {
    await docs.close();
    events.close();
    db.close();
    throw error;
  }
  port = (server.address() as AddressInfo).port;
  const url = `http://localhost:${port}/`;
  const serverJson = serverJsonPath(projectDir);
  if (options.writeServerJson) {
    const info: ServerJson = { pid: process.pid, port, url, startedAt: nowIso(), projectDir, docsDir: toPosix(path.relative(projectDir, docsRoot)) || '.' };
    fs.writeFileSync(serverJson, `${JSON.stringify(info, null, 2)}\n`);
  }
  log(`started claude-md-ui ${APP_VERSION} on ${url} (docs: ${docsRoot})`);

  let closePromise: Promise<void> | null = null;
  const close = () =>
    (closePromise ??= (async () => {
      closing = true;
      claude.close();
      for (const res of streams) res.end();
      streams.clear();
      await docs.flushAll();
      hocuspocus.closeConnections();
      for (const client of wss.clients) client.terminate();
      hocuspocus.flushPendingStores();
      for (let round = 0; round < 10 && inflight.size; round++) await Promise.allSettled([...inflight]);
      await docs.close();
      events.close();
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      for (const document of hocuspocus.documents.values()) hocuspocus.debouncer.cancel(`onStoreDocument-${document.name}`);
      db.close();
      if (options.writeServerJson) {
        try {
          const current = JSON.parse(fs.readFileSync(serverJson, 'utf8')) as ServerJson;
          if (current.pid === process.pid && current.port === port) fs.rmSync(serverJson, { force: true });
        } catch {
          // already gone
        }
      }
      log('stopped');
    })());

  return { url, port, projectDir, docsRoot, timings, docs, claude, hocuspocus, close };
}
