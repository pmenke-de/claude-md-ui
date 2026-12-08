import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import type { UploadDocResponse, UploadMessageResponse } from '../shared/api.ts';
import { allowedExtensions, IMAGE_EXTENSIONS, TEXT_EXTENSIONS, UPLOAD_MAX_BYTES, UPLOAD_TYPES, type UploadKind } from '../shared/uploads.ts';
import { DATA_DIR_NAME } from './options.ts';
import type { DocStore } from './store.ts';
import { ApiFailure, badRequest, notFound, toPosix } from './util.ts';

export const ATTACHMENTS_DIR_NAME = 'attachments';

const tooLarge = () => new ApiFailure(413, 'too-large', `upload exceeds ${UPLOAD_MAX_BYTES / 1024 / 1024} MB`);
const unsupported = (message: string) => new ApiFailure(415, 'unsupported-type', message);

const startsWith = (bytes: Uint8Array, signature: number[], offset = 0) =>
  bytes.length >= offset + signature.length && signature.every((byte, index) => bytes[offset + index] === byte);
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

/** Text if `bytes` are valid UTF-8 without NUL bytes, else null. */
function asText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** True when the text's root element is `<svg` (after BOM, XML declaration, comments, doctype). */
function isSvg(text: string): boolean {
  let rest = text.replace(/^\uFEFF/, '');
  for (;;) {
    rest = rest.trimStart();
    const skip = /^(<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>)/i.exec(rest);
    if (!skip) break;
    rest = rest.slice(skip[0].length);
  }
  return /^<svg[\s>/]/.test(rest);
}

function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  const ext = base.slice(dot + 1).toLowerCase();
  return ext === 'jpeg' ? 'jpg' : ext;
}

/**
 * The stored extension of an upload, decided by its bytes: magic numbers for raster images
 * and PDF, root element for SVG, valid UTF-8 without NUL for text (the file name's extension
 * then picks txt/log/json/csv/md; none means txt). The `Content-Type` header is not trusted.
 * Throws 415 when the content is not one of the types allowed for `kind`.
 */
export function sniffExtension(bytes: Uint8Array, name: string, kind: UploadKind): string {
  let ext: string | null = null;
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ext = 'png';
  else if (startsWith(bytes, [0xff, 0xd8, 0xff])) ext = 'jpg';
  else if (startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a'))) ext = 'gif';
  else if (startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8)) ext = 'webp';
  else if (startsWith(bytes, ascii('%PDF-'))) ext = 'pdf';
  else {
    const text = asText(bytes);
    if (text !== null && isSvg(text)) ext = 'svg';
    else if (text !== null) {
      const named = extensionOf(name);
      if (named === '') ext = 'txt';
      else if (TEXT_EXTENSIONS.includes(named)) ext = named;
      else throw unsupported(`.${named} files are not accepted (text attachments: txt, log, json, csv, md)`);
    }
  }
  const allowed = allowedExtensions(kind);
  if (!ext || !allowed.includes(ext)) {
    throw unsupported(kind === 'doc' ? 'only PNG, JPEG, GIF, WebP and SVG images can be inserted into documents' : `accepted: ${allowed.join(', ')}`);
  }
  return ext;
}

const MAX_STEM = 60;

/**
 * Readable file-name stem: base name only, diacritics folded, lower case, everything except
 * `a-z 0-9 _ -` replaced by `-` (dots too, so no double extensions or dot-files), at most 60
 * characters. Empty → `fallback`.
 */
export function sanitizeStem(name: string, fallback: string): string {
  const base = (name.split(/[\\/]/).pop() ?? '').normalize('NFKD');
  const dot = base.lastIndexOf('.');
  const stem = (dot > 0 ? base.slice(0, dot) : base)
    .replace(/[̀-ͯ]/g, '')
    .replace(/ß/g, 'ss')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, MAX_STEM)
    .replace(/[-_]+$/, '');
  return stem || fallback;
}

/** Creates `<dir>/<stem>.<ext>`, or `<stem>-<hex>.<ext>` if taken; never overwrites. Returns the file name. */
function writeUnique(dir: string, stem: string, ext: string, bytes: Uint8Array): string {
  for (let attempt = 0; attempt < 20; attempt++) {
    const name = attempt === 0 ? `${stem}.${ext}` : `${stem}-${randomBytes(3).toString('hex')}.${ext}`;
    try {
      fs.writeFileSync(path.join(dir, name), bytes, { flag: 'wx' });
      return name;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new ApiFailure(409, 'conflict', 'no free file name');
}

/** Creates `dir` and checks that its real path stays below `root`'s real path. */
function confinedDir(root: string, dir: string): string {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
      throw new ApiFailure(409, 'conflict', `${path.basename(dir)} exists and is not a folder`);
    }
    throw error;
  }
  const real = fs.realpathSync(dir);
  const back = path.relative(fs.realpathSync(root), real);
  if (back.startsWith('..') || path.isAbsolute(back)) throw new ApiFailure(400, 'invalid-path', 'upload folder leaves its root');
  if (!fs.statSync(real).isDirectory()) throw new ApiFailure(409, 'conflict', `${path.basename(dir)} is not a folder`);
  return real;
}

export function attachmentsRoot(projectDir: string): string {
  return path.join(projectDir, DATA_DIR_NAME, ATTACHMENTS_DIR_NAME);
}

const month = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

/** Stores a message attachment under `.claude-md-ui/attachments/<yyyy-mm>/`. */
export function saveAttachment(projectDir: string, bytes: Uint8Array, name: string, now = new Date()): UploadMessageResponse {
  if (!bytes.length) throw badRequest('upload is empty');
  if (bytes.length > UPLOAD_MAX_BYTES) throw tooLarge();
  const ext = sniffExtension(bytes, name, 'message');
  const root = attachmentsRoot(projectDir);
  fs.mkdirSync(root, { recursive: true });
  const dir = confinedDir(root, path.join(root, month(now)));
  const file = writeUnique(dir, sanitizeStem(name, IMAGE_EXTENSIONS.includes(ext) ? 'image' : 'file'), ext, bytes);
  return { url: `/attachments/${month(now)}/${file}`, absPath: path.join(dir, file), name: file, mime: UPLOAD_TYPES[ext], size: bytes.length };
}

/** Stores an image for a document in `<doc folder>/assets/`. */
export function saveDocImage(docs: DocStore, docId: number, bytes: Uint8Array, name: string): UploadDocResponse {
  if (!bytes.length) throw badRequest('upload is empty');
  if (bytes.length > UPLOAD_MAX_BYTES) throw tooLarge();
  const doc = docs.getDoc(docId);
  if (!doc || doc.deleted_at || !doc.path) throw notFound(`document ${docId}`);
  const ext = sniffExtension(bytes, name, 'doc');
  const docDir = path.dirname(docs.abs(doc.path));
  const dir = confinedDir(docs.docsRoot, path.join(docDir, 'assets'));
  const file = writeUnique(dir, sanitizeStem(name, 'image'), ext, bytes);
  const abs = path.join(dir, file);
  return {
    path: toPosix(path.relative(fs.realpathSync(docs.docsRoot), abs)),
    relPath: `assets/${file}`,
    name: file,
    mime: UPLOAD_TYPES[ext],
    size: bytes.length,
  };
}

/** Reads the request body, failing with 413 as soon as it exceeds the limit (before when Content-Length says so). */
async function readLimited(c: Context): Promise<Uint8Array> {
  const declared = Number(c.req.header('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > UPLOAD_MAX_BYTES) throw tooLarge();
  const stream = c.req.raw.body;
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > UPLOAD_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Response headers for user-supplied files: no script execution, no sniffing, not embeddable cross-origin. */
export const UNTRUSTED_FILE_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-cache',
};

const ATTACHMENT_PATH = /^\d{4}-\d{2}\/[a-z0-9_-][a-z0-9_.-]*$/;

/**
 * `POST /api/uploads?kind=doc&docId=&name=` / `?kind=message&name=` (raw body) and
 * `GET /attachments/<yyyy-mm>/<name>`. Register before the `/api/*` and SPA fallbacks.
 */
export function registerUploads(app: Hono, deps: { docs: DocStore; projectDir: () => string }): void {
  app.post('/api/uploads', async (c) => {
    const kind = c.req.query('kind');
    const name = c.req.query('name') ?? '';
    if (kind !== 'doc' && kind !== 'message') throw badRequest('kind must be doc or message');
    if (name.length > 1000) throw badRequest('name is too long');
    if (kind === 'doc') {
      const docId = Number(c.req.query('docId'));
      if (!Number.isInteger(docId) || docId <= 0) throw badRequest('docId must be a positive integer');
      const bytes = await readLimited(c);
      return c.json(saveDocImage(deps.docs, docId, bytes, name), 201);
    }
    const bytes = await readLimited(c);
    return c.json(saveAttachment(deps.projectDir(), bytes, name), 201);
  });

  app.get('/attachments/*', (c) => {
    let rel: string;
    try {
      rel = decodeURIComponent(new URL(c.req.url).pathname.slice('/attachments/'.length));
    } catch {
      throw notFound('attachment');
    }
    if (!ATTACHMENT_PATH.test(rel) || rel.includes('..')) throw notFound('attachment');
    const ext = rel.slice(rel.lastIndexOf('.') + 1);
    const type = UPLOAD_TYPES[ext];
    if (!type) throw notFound('attachment');
    const root = attachmentsRoot(deps.projectDir());
    let real: string;
    try {
      real = fs.realpathSync(path.join(root, rel));
      const back = path.relative(fs.realpathSync(root), real);
      if (!back || back.startsWith('..') || path.isAbsolute(back) || !fs.statSync(real).isFile()) throw new Error('outside');
    } catch {
      throw notFound('attachment');
    }
    const data = fs.readFileSync(real);
    return new Response(data, { headers: { 'Content-Type': type, 'Content-Length': String(data.length), ...UNTRUSTED_FILE_HEADERS } });
  });
}
