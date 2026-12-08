import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** All delays of the server in milliseconds; tests shorten them. */
export interface Timings {
  /** Hocuspocus store debounce after the last change. */
  storeDebounceMs: number;
  /** Upper bound for the store debounce while edits keep coming. */
  storeMaxDebounceMs: number;
  /** Delay before a file-watcher event is processed (coalesces bursts per path). */
  watchDebounceMs: number;
  /** A delete followed by a create with identical content within this window is a rename. */
  renameWindowMs: number;
  /** An open user revision is closed after this long without edits. */
  userRevisionIdleMs: number;
  /** Claude counts as listening for this long after the last `cmu watch`/`wait` disconnected. */
  listeningGraceMs: number;
  /** Keep-alive comment interval on SSE streams. */
  keepAliveMs: number;
  /** Coalescing window for `tree` and `project` UI events. */
  eventCoalesceMs: number;
}

export const DEFAULT_TIMINGS: Timings = {
  storeDebounceMs: 1000,
  storeMaxDebounceMs: 5000,
  watchDebounceMs: 50,
  renameWindowMs: 500,
  userRevisionIdleMs: 10 * 60 * 1000,
  listeningGraceMs: 20_000,
  keepAliveMs: 15_000,
  eventCoalesceMs: 30,
};

export interface ServerOptions {
  /** Absolute project directory. */
  projectDir: string;
  /** Docs root, relative to the project directory (default `docs`) or absolute inside it. */
  docsDir?: string;
  /** 0 = ephemeral port; undefined = derived from the project path, next free one if taken. */
  port?: number;
  /** When true, an explicit port that is taken is not replaced by the next free one. */
  strictPort?: boolean;
  timings?: Partial<Timings>;
  /** Directory of the built web app (default `<app>/dist/web`). */
  webDir?: string;
  /** Also accept the Vite dev server origin/host (default: env `CMU_DEV=1`). */
  dev?: boolean;
  /** Write `.claude-md-ui/server.json` after listening and remove it on close. */
  writeServerJson?: boolean;
  /** Log function for diagnostics (default: none). */
  log?: (line: string) => void;
}

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const APP_VERSION: string = (() => {
  try {
    return String((JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')) as { version?: string }).version ?? 'unknown');
  } catch {
    return 'unknown';
  }
})();
export const DATA_DIR_NAME = '.claude-md-ui';
/** Port of the Vite dev server accepted in dev mode (env `CMU_DEV_PORT`). */
export const DEV_PORT = Number(process.env.CMU_DEV_PORT ?? 5173);
