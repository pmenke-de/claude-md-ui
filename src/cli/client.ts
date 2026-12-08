import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { ApiError, ProjectInfo, WatchEvent } from '../shared/api.ts';
import { findProjectDir, isPidAlive, readServerJson, type ServerJson } from '../server/project.ts';
import { toPosix } from '../server/util.ts';

export class CliError extends Error {
  readonly exitCode: number;
  readonly details: string[];
  /** ApiError code when the server rejected the request. */
  readonly code: string | null;

  constructor(message: string, details: string[] = [], exitCode = 1, code: string | null = null) {
    super(message);
    this.details = details;
    this.exitCode = exitCode;
    this.code = code;
  }
}

/** Error for client commands when no server runs for the project. */
export function notRunning(projectDir: string): CliError {
  return new CliError(`no claude-md-ui server for ${projectDir} — run: cmu start`);
}

export function resolveProjectDir(flag: string | undefined): string {
  const dir = flag ? path.resolve(flag) : (findProjectDir(process.cwd()) ?? process.cwd());
  try {
    return fs.realpathSync(dir);
  } catch {
    throw new CliError(`project directory ${dir} does not exist`);
  }
}

/** The running server of a project, or null (a stale server.json counts as not running). */
export function runningServer(projectDir: string): ServerJson | null {
  const info = readServerJson(projectDir);
  if (!info || !isPidAlive(info.pid)) return null;
  return info;
}

export class Client {
  readonly projectDir: string;
  readonly server: ServerJson;
  private project: ProjectInfo | null = null;

  constructor(projectDir: string) {
    const server = runningServer(projectDir);
    if (!server) throw notRunning(projectDir);
    this.projectDir = projectDir;
    this.server = server;
  }

  private get base(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  async request<T>(method: string, pathname: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.base}${pathname}`, {
        method,
        headers: { 'X-CMU-Client': 'cli', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new CliError(`no claude-md-ui server reachable at ${this.server.url} for ${this.projectDir} — run: cmu start`);
    }
    const text = await response.text();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new CliError(`unexpected response (${response.status}): ${text.slice(0, 200)}`);
    }
    if (!response.ok) {
      const error = data as ApiError;
      throw new CliError(error.error ?? `request failed (${response.status})`, error.candidates ?? [], 1, error.code ?? null);
    }
    return data as T;
  }

  async info(): Promise<ProjectInfo> {
    this.project ??= await this.request<ProjectInfo>('GET', '/api/project');
    return this.project;
  }

  async docsAbs(): Promise<string> {
    const info = await this.info();
    return path.resolve(info.projectDir, info.docsRoot);
  }

  /** Project-relative display path for a docs-root-relative path. */
  async mapper(): Promise<(docsRel: string) => string> {
    const info = await this.info();
    return (docsRel) => (info.docsRoot === '.' ? docsRel : `${info.docsRoot}/${docsRel}`);
  }

  /** Accepts project-relative, cwd-relative, docs-root-relative or absolute paths. */
  async toDocsRel(input: string): Promise<string> {
    const info = await this.info();
    const docsAbs = path.resolve(info.projectDir, info.docsRoot);
    const candidates = path.isAbsolute(input)
      ? [input]
      : [path.resolve(info.projectDir, input), path.resolve(process.cwd(), input), path.resolve(docsAbs, input)];
    const inside = candidates
      .map((candidate) => ({ candidate, rel: path.relative(docsAbs, candidate) }))
      .filter(({ rel }) => rel && !rel.startsWith('..') && !path.isAbsolute(rel));
    const existing = inside.find(({ candidate }) => fs.existsSync(candidate));
    const chosen = existing ?? inside[0];
    if (!chosen) throw new CliError(`${input} is not below the docs root ${docsAbs}`);
    return toPosix(chosen.rel);
  }

  /**
   * Holds GET /api/claude/watch open and calls `onEvent` per trigger event. Resolves with 'event' when
   * `onEvent` returns true, with 'timeout' after `timeoutMs`; rejects with a CliError when the server goes away.
   */
  watch(onEvent: (event: WatchEvent) => boolean | void, keepAliveMs = 15_000, timeoutMs?: number): Promise<'event' | 'timeout'> {
    return new Promise((resolve, reject) => {
      let done = false;
      const deadline = timeoutMs === undefined ? null : setTimeout(() => finish(undefined, 'timeout'), timeoutMs);
      const finish = (error?: CliError, outcome: 'event' | 'timeout' = 'event') => {
        if (done) return;
        done = true;
        clearTimeout(idle);
        if (deadline) clearTimeout(deadline);
        request.destroy();
        if (error) reject(error);
        else resolve(outcome);
      };
      const gone = () => finish(new CliError(`claude-md-ui: server at ${this.server.url} stopped or is unreachable. Run: cmu start`));
      let idle: NodeJS.Timeout = setTimeout(gone, keepAliveMs * 3);
      const request = http.get(
        { host: '127.0.0.1', port: this.server.port, path: '/api/claude/watch', headers: { 'X-CMU-Client': 'cli', Accept: 'text/event-stream' } },
        (response) => {
          if (response.statusCode !== 200) {
            finish(new CliError(`watch failed with status ${response.statusCode}`));
            return;
          }
          response.setEncoding('utf8');
          let buffer = '';
          response.on('data', (chunk: string) => {
            clearTimeout(idle);
            idle = setTimeout(gone, keepAliveMs * 3);
            buffer += chunk;
            let end: number;
            while ((end = buffer.indexOf('\n\n')) !== -1) {
              const block = buffer.slice(0, end);
              buffer = buffer.slice(end + 2);
              const data = block
                .split('\n')
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trimStart())
                .join('\n');
              if (!data) continue;
              if (onEvent(JSON.parse(data) as WatchEvent) === true) {
                finish();
                return;
              }
            }
          });
          response.on('end', gone);
          response.on('error', gone);
        },
      );
      request.on('error', gone);
    });
  }
}
