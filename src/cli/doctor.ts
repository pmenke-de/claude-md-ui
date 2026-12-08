import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { APP_DIR } from '../server/options.ts';
import { dataDir, readConfig, readServerJson } from '../server/project.ts';
import { attachmentsRoot } from '../server/uploads.ts';
import { isIgnoredSegment, toPosix } from '../server/util.ts';

/** Sources that end up in the web bundle. */
const WEB_SOURCES = [path.join(APP_DIR, 'src', 'web'), path.join(APP_DIR, 'src', 'shared')];
const BUNDLE_INDEX = path.join(APP_DIR, 'dist', 'web', 'index.html');

export interface WebBundleState {
  state: 'missing' | 'stale' | 'ok';
  builtAt: Date | null;
  /** Newest source file and its modification time. */
  newest: { file: string; mtime: Date } | null;
}

function newestFile(dirs: string[]): { file: string; mtime: Date } | null {
  let best: { file: string; mtime: Date } | null = null;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (isIgnoredSegment(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        const mtime = fs.statSync(file).mtime;
        if (!best || mtime > best.mtime) best = { file, mtime };
      }
    }
  };
  for (const dir of dirs) walk(dir);
  return best;
}

/** Whether `dist/web` exists and is newer than every file in `src/web` and `src/shared`. */
export function webBundleState(): WebBundleState {
  const newest = newestFile(WEB_SOURCES);
  let builtAt: Date;
  try {
    builtAt = fs.statSync(BUNDLE_INDEX).mtime;
  } catch {
    return { state: 'missing', builtAt: null, newest };
  }
  return { state: newest && newest.mtime > builtAt ? 'stale' : 'ok', builtAt, newest };
}

function dirSize(dir: string): number {
  let total = 0;
  const walk = (current: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) total += fs.statSync(file).size;
    }
  };
  walk(dir);
  return total;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const time = (date: Date) => date.toLocaleString('sv-SE').slice(0, 16);

function counts(dbFile: string): string {
  if (!fs.existsSync(dbFile)) return 'no database yet (the server has not run for this project)';
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const n = (sql: string) => Number((db!.prepare(sql).get() as { n: number }).n);
    const docs = n('SELECT count(*) AS n FROM docs WHERE deleted_at IS NULL');
    const trashed = n('SELECT count(*) AS n FROM docs WHERE deleted_at IS NOT NULL');
    const threads = n('SELECT count(*) AS n FROM threads');
    const open = n("SELECT count(*) AS n FROM threads WHERE status = 'open'");
    const revisions = n('SELECT count(*) AS n FROM revisions');
    return `documents: ${docs}${trashed ? ` (+${trashed} in trash)` : ''}, threads: ${threads} (${open} open), revisions: ${revisions}`;
  } catch (error) {
    return `database unreadable: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    db?.close();
  }
}

/** Message attachments: count and size; they are never deleted automatically. */
function attachmentsLine(projectDir: string): string {
  const root = attachmentsRoot(projectDir);
  let files = 0;
  let bytes = 0;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        files++;
        bytes += fs.statSync(file).size;
      }
    }
  };
  walk(root);
  return `attachments: ${files} file${files === 1 ? '' : 's'}, ${formatBytes(bytes)} (${toPosix(path.relative(projectDir, root))}, delete by hand)`;
}

export interface DoctorInput {
  projectDir: string;
  /** null: not running; otherwise whether it answered. */
  server: { url: string; pid: number; reachable: boolean } | null;
}

/** Lines of `cmu doctor`. */
export function doctorReport(input: DoctorInput): string[] {
  const { projectDir } = input;
  let version = '?';
  try {
    version = (JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')) as { version: string }).version;
  } catch {
    // reported as '?'
  }
  const config = readConfig(projectDir);
  const docs = config.docs ?? 'docs';
  const docsAbs = path.resolve(projectDir, docs);
  const data = dataDir(projectDir);
  const out = [
    `node: ${process.version}`,
    `claude-md-ui: ${version} (${APP_DIR})`,
    `project: ${projectDir}`,
    `docs root: ${toPosix(path.relative(projectDir, docsAbs)) || '.'}${fs.existsSync(docsAbs) ? '' : ' (missing, created by cmu start)'}`,
    `data dir: ${fs.existsSync(data) ? `${toPosix(path.relative(projectDir, data))}, ${formatBytes(dirSize(data))}` : 'none yet'}`,
    counts(path.join(data, 'db.sqlite')),
    attachmentsLine(projectDir),
  ];
  const bundle = webBundleState();
  if (bundle.state === 'missing') out.push('web bundle: missing — run: npm run build (cmu start does it)');
  else if (bundle.state === 'stale') {
    const newest = bundle.newest!;
    out.push(
      `web bundle is stale — run: npm run build (built ${time(bundle.builtAt!)}, ${toPosix(path.relative(APP_DIR, newest.file))} changed ${time(newest.mtime)}; cmu start rebuilds)`,
    );
  } else out.push(`web bundle: ok (built ${time(bundle.builtAt!)})`);
  const stale = readServerJson(projectDir);
  if (input.server) {
    out.push(`server: ${input.server.reachable ? 'running' : 'NOT ANSWERING'} at ${input.server.url} (pid ${input.server.pid})`);
  } else {
    out.push(`server: not running${stale ? ` (stale server.json, pid ${stale.pid} is gone)` : ''}`);
  }
  return out;
}
