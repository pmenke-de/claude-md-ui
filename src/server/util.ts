import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Keeps only the last `keepBytes` (whole lines) of `file` once it exceeds `maxBytes`. */
export function trimLogFile(file: string, maxBytes = 5 * 1024 * 1024, keepBytes = 1024 * 1024): boolean {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return false;
  }
  if (size <= maxBytes) return false;
  const buffer = Buffer.alloc(keepBytes);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buffer, 0, keepBytes, size - keepBytes);
  } finally {
    fs.closeSync(fd);
  }
  const newline = buffer.indexOf(0x0a);
  fs.writeFileSync(file, newline === -1 ? buffer : buffer.subarray(newline + 1));
  return true;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Writes via a temp file in the same directory and renames it over the target. */
export function writeFileAtomic(file: string, content: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${randomBytes(6).toString('hex')}.cmu-tmp`);
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

export function readFileOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'EISDIR') return null;
    throw error;
  }
}

/** Serialises async work per key. */
export class KeyedLock {
  private readonly tails = new Map<string | number, Promise<unknown>>();

  run<T>(key: string | number, fn: () => Promise<T> | T): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(fn, fn);
    const tail = result.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}

export class ApiFailure extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown> | undefined;

  constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const notFound = (what: string) => new ApiFailure(404, 'not-found', `${what} not found`);
export const badRequest = (message: string) => new ApiFailure(400, 'bad-request', message);
export const conflict = (message: string) => new ApiFailure(409, 'conflict', message);
export const invalidPath = (message: string) => new ApiFailure(400, 'invalid-path', message);

/** Directory names never scanned for documents (besides dot-directories). */
export const IGNORED_DIRS = new Set(['node_modules', 'target', 'dist', 'build']);

export function isIgnoredSegment(name: string): boolean {
  return name.startsWith('.') || IGNORED_DIRS.has(name);
}

/**
 * Normalises a client-supplied path relative to the docs root (forward slashes, no `.`
 * segments). Throws `invalid-path` if it is absolute, empty or leaves the root.
 */
export function normalizeRelPath(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) throw invalidPath('path is empty');
  if (input.includes('\0')) throw invalidPath('path contains NUL');
  const slashed = input.replace(/\\/g, '/').trim();
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) throw invalidPath('path must be relative to the docs root');
  const normalized = path.posix.normalize(slashed).replace(/\/+$/, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw invalidPath('path leaves the docs root');
  }
  return normalized;
}

/** Absolute path of `rel` below `root`; throws if it would leave the root. */
export function resolveInside(root: string, rel: string): string {
  const abs = path.resolve(root, rel);
  const back = path.relative(root, abs);
  if (!back || back.startsWith('..') || path.isAbsolute(back)) throw invalidPath('path leaves the docs root');
  return abs;
}

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}
