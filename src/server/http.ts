import fs from 'node:fs';
import path from 'node:path';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { ClaudeDoneResponse, ProjectInfo, ThreadStatus } from '../shared/api.ts';
import type { ClaudeService } from './claude.ts';
import type { Db } from './db.ts';
import { activity, search } from './query.ts';
import type { DocStore } from './store.ts';
import { checkAnchor, type ThreadStore } from './threads.ts';
import { registerUploads } from './uploads.ts';
import { ApiFailure, badRequest, isIgnoredSegment, normalizeRelPath, notFound, resolveInside } from './util.ts';

export interface AppDeps {
  db: Db;
  docs: DocStore;
  threads: ThreadStore;
  claude: ClaudeService;
  projectInfo: () => ProjectInfo;
  /** `http://localhost:<port>/` */
  url: () => string;
  webDir: string;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
};

const mimeOf = (file: string) => MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';

function idParam(c: Context, name = 'id'): number {
  const id = Number(c.req.param(name));
  if (!Number.isInteger(id) || id <= 0) throw badRequest(`${name} must be a positive integer`);
  return id;
}

function intQuery(c: Context, name: string): number | null {
  const value = c.req.query(name);
  if (value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n)) throw badRequest(`${name} must be an integer`);
  return n;
}

async function body(c: Context): Promise<Record<string, unknown>> {
  try {
    const value = await c.req.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value as Record<string, unknown>;
  } catch {
    throw badRequest('request body must be a JSON object');
  }
}

function statusParam(value: string | undefined): ThreadStatus | undefined {
  if (value === undefined || value === '' || value === 'all') return undefined;
  if (value !== 'open' && value !== 'resolved') throw badRequest('status must be open or resolved');
  return value;
}

/** `docId` query: absent = all threads, `project`/`null` = project-level threads. */
function docIdParam(value: string | undefined): number | null | undefined {
  if (value === undefined || value === '') return undefined;
  if (value === 'project' || value === 'null') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw badRequest('docId must be a positive integer, "project" or absent');
  return id;
}

function fileResponse(file: string, extraHeaders: Record<string, string> = {}): Response {
  const data = fs.readFileSync(file);
  return new Response(data, { headers: { 'Content-Type': mimeOf(file), 'Content-Length': String(data.length), ...extraHeaders } });
}

export function createApp(deps: AppDeps): Hono {
  const { db, docs, threads, claude } = deps;
  const app = new Hono();

  app.onError((error, c) => {
    if (error instanceof ApiFailure) {
      return c.json({ error: error.message, code: error.code, ...(error.extra ?? {}) }, error.status as ContentfulStatusCode);
    }
    console.error(error);
    return c.json({ error: String((error as Error)?.message ?? error), code: 'internal' }, 500);
  });

  // ---------- project and documents
  app.get('/api/project', (c) => c.json(deps.projectInfo()));
  app.get('/api/tree', (c) => c.json(docs.tree()));
  app.post('/api/docs', async (c) => {
    const input = await body(c);
    return c.json(docs.create(input.path, input.content), 201);
  });
  app.patch('/api/docs/:id', async (c) => c.json(await docs.rename(idParam(c), (await body(c)).path)));
  app.delete('/api/docs/:id', async (c) => c.json(await docs.remove(idParam(c))));
  app.post('/api/docs/:id/restore', async (c) => c.json(await docs.restore(idParam(c))));
  app.post('/api/docs/:id/revert', async (c) => c.json(await docs.revert(idParam(c), (await body(c)).revId)));
  app.post('/api/dirs', async (c) => c.json(docs.createDir((await body(c)).path), 201));
  app.patch('/api/dirs', async (c) => {
    const input = await body(c);
    return c.json(await docs.renameDir(input.from, input.to));
  });
  app.delete('/api/dirs', async (c) => {
    const query = c.req.query('path');
    return c.json(docs.deleteDir(query ?? (await body(c)).path));
  });
  app.get('/api/docs/:id/markdown', (c) => c.json(docs.markdown(idParam(c), intQuery(c, 'rev') ?? undefined)));
  app.get('/api/docs/:id/revisions', (c) => {
    const id = idParam(c);
    docs.requireDoc(id, true);
    return c.json(docs.listRevisions({ docId: id, before: intQuery(c, 'before'), limit: intQuery(c, 'limit') ?? undefined }));
  });
  app.post('/api/docs/:id/seen', async (c) => {
    const revId = (await body(c)).revId;
    if (typeof revId !== 'number' || !Number.isInteger(revId)) throw badRequest('revId must be an integer');
    return c.json(docs.markSeen(idParam(c), revId));
  });
  app.get('/api/revisions', (c) => c.json(docs.listRevisions({ before: intQuery(c, 'before'), limit: intQuery(c, 'limit') ?? undefined })));
  app.get('/api/revisions/:id', (c) => c.json(docs.revisionDetail(idParam(c))));

  // ---------- threads
  app.get('/api/threads', (c) => c.json({ threads: threads.list({ docId: docIdParam(c.req.query('docId')), status: statusParam(c.req.query('status')) }) }));
  app.get('/api/threads/:id', (c) => c.json(threads.get(idParam(c))));
  app.post('/api/threads', async (c) => {
    const input = await body(c);
    const docId = input.docId === null || input.docId === undefined ? null : Number(input.docId);
    if (docId !== null && (!Number.isInteger(docId) || docId <= 0)) throw badRequest('docId must be a positive integer or null');
    const thread = await claude.createThread(docId, checkAnchor(input.anchor), input.body as string, input.send === true);
    return c.json(thread, 201);
  });
  app.post('/api/threads/:id/messages', async (c) => {
    const input = await body(c);
    return c.json(await claude.addUserMessage(idParam(c), input.body as string, input.send === true));
  });
  app.post('/api/threads/:id/resolve', (c) => c.json(threads.setStatus(idParam(c), 'resolved')));
  app.post('/api/threads/:id/reopen', (c) => c.json(threads.setStatus(idParam(c), 'open')));
  app.post('/api/threads/:id/read', (c) => c.json(threads.markRead(idParam(c))));
  app.patch('/api/threads/:id', async (c) => {
    const anchor = checkAnchor((await body(c)).anchor);
    if (!anchor) throw badRequest('anchor is required');
    return c.json(threads.updateAnchor(idParam(c), anchor));
  });
  app.post('/api/trigger', async (c) => c.json(await claude.trigger()));

  // ---------- search and activity
  app.get('/api/search', (c) => c.json(search(db, docs, c.req.query('q') ?? '')));
  app.get('/api/activity', (c) => c.json(activity(db, docs, c.req.query('before') || null, intQuery(c, 'limit'))));

  // ---------- Claude (CLI)
  app.get('/api/claude/inbox', async (c) =>
    c.json(c.req.query('last') === '1' ? claude.lastInbox() : await claude.inbox(c.req.query('peek') === '1')),
  );
  app.post('/api/claude/reply', async (c) => {
    const input = await body(c);
    return c.json(claude.reply(input.threadId, input.body, input.resolve === true));
  });
  app.post('/api/claude/ask', async (c) => {
    const input = await body(c);
    return c.json(await claude.ask(input.path, input.quote, input.body), 201);
  });
  app.post('/api/claude/resolve', async (c) => c.json(claude.resolve((await body(c)).threadId)));
  app.post('/api/claude/done', async (c) => {
    const result: ClaudeDoneResponse = { ...claude.done((await body(c)).triggerId), claude: claude.status() };
    return c.json(result);
  });
  app.post('/api/claude/status', async (c) => c.json(claude.setStatus((await body(c)).statusLine)));
  app.get('/api/claude/threads', (c) => {
    const pathQuery = c.req.query('path');
    let docId: number | null | undefined;
    if (pathQuery) {
      const doc = docs.getDocByPath(normalizeRelPath(pathQuery));
      if (!doc) throw notFound(`document ${pathQuery}`);
      docId = doc.id;
    }
    const listed = threads.list({ docId, status: statusParam(c.req.query('status')) });
    const wanted = c.req.query('unanswered') === '1' ? claude.unanswered(listed) : listed;
    return c.json({ threads: wanted.map((thread) => claude.withContext(thread)) });
  });
  app.get('/api/claude/threads/:id', (c) => c.json(claude.withContext(threads.get(idParam(c)))));
  app.get('/api/claude/overview', (c) => c.json(claude.overview(deps.url(), deps.projectInfo())));
  app.get('/api/claude/log', (c) => {
    const pathQuery = c.req.query('path');
    let docId: number | undefined;
    if (pathQuery) {
      const rel = normalizeRelPath(pathQuery);
      const doc = docs.getDocByPath(rel) ?? db.get<{ id: number }>('SELECT id FROM docs WHERE path IS NULL AND last_path = ? ORDER BY deleted_at DESC LIMIT 1', rel);
      if (!doc) throw notFound(`document ${pathQuery}`);
      docId = doc.id;
    }
    return c.json(docs.listRevisions({ docId, before: intQuery(c, 'before'), limit: intQuery(c, 'limit') ?? 20 }));
  });
  app.get('/api/claude/diff', (c) => c.json(claude.diff({ rev: c.req.query('rev'), path: c.req.query('path') })));
  app.get('/api/claude/search', (c) => c.json(search(db, docs, c.req.query('q') ?? '')));

  registerUploads(app, { docs, projectDir: () => deps.projectInfo().projectDir });

  app.all('/api/*', (c) => c.json({ error: 'unknown endpoint', code: 'not-found' }, 404));

  // ---------- files below the docs root (read-only, no Markdown)
  app.get('/files/*', (c) => {
    const raw = decodeURIComponent(new URL(c.req.url).pathname.slice('/files/'.length));
    const rel = normalizeRelPath(raw);
    if (rel.split('/').some(isIgnoredSegment) || rel.toLowerCase().endsWith('.md')) throw notFound(rel);
    const file = resolveInside(docs.docsRoot, rel);
    let real: string;
    try {
      real = fs.realpathSync(file);
    } catch {
      throw notFound(rel);
    }
    const back = path.relative(fs.realpathSync(docs.docsRoot), real);
    if (!back || back.startsWith('..') || path.isAbsolute(back)) throw notFound(rel);
    if (!fs.statSync(real).isFile()) throw notFound(rel);
    return fileResponse(real, { 'Content-Security-Policy': 'sandbox', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' });
  });

  // ---------- web app with SPA fallback
  app.get('*', (c) => {
    const index = path.join(deps.webDir, 'index.html');
    const pathname = decodeURIComponent(new URL(c.req.url).pathname);
    if (pathname !== '/' && !pathname.includes('\0')) {
      const candidate = path.resolve(deps.webDir, `.${pathname}`);
      if (candidate.startsWith(deps.webDir + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const immutable = pathname.startsWith('/assets/');
        return fileResponse(candidate, { 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache' });
      }
    }
    if (!fs.existsSync(index)) return c.text('web bundle missing: run `npm run build` in the claude-md-ui directory', 503);
    return fileResponse(index, { 'Cache-Control': 'no-cache' });
  });

  return app;
}
