import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR_NAME } from './options.ts';
import { sha256 } from './util.ts';

export interface ProjectConfig {
  docs?: string;
  port?: number;
}

export interface ServerJson {
  pid: number;
  port: number;
  url: string;
  startedAt: string;
  projectDir: string;
  docsDir: string;
}

export const dataDir = (projectDir: string) => path.join(projectDir, DATA_DIR_NAME);
export const serverJsonPath = (projectDir: string) => path.join(dataDir(projectDir), 'server.json');
const configPath = (projectDir: string) => path.join(dataDir(projectDir), 'config.json');

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function readConfig(projectDir: string): ProjectConfig {
  return readJson<ProjectConfig>(configPath(projectDir)) ?? {};
}

export function writeConfig(projectDir: string, config: ProjectConfig): void {
  fs.mkdirSync(dataDir(projectDir), { recursive: true });
  fs.writeFileSync(configPath(projectDir), `${JSON.stringify(config, null, 2)}\n`);
}

export function readServerJson(projectDir: string): ServerJson | null {
  return readJson<ServerJson>(serverJsonPath(projectDir));
}

/** Default port: 4700 + hash(project path) mod 200. */
export function derivePort(projectDir: string): number {
  return 4700 + (parseInt(sha256(projectDir).slice(0, 8), 16) % 200);
}

/** Adds the data directory to `.git/info/exclude` if the project is a git repository. */
export function ensureGitExclude(projectDir: string): void {
  const gitDir = path.join(projectDir, '.git');
  try {
    if (!fs.statSync(gitDir).isDirectory()) return;
  } catch {
    return;
  }
  const exclude = path.join(gitDir, 'info', 'exclude');
  const entry = `${DATA_DIR_NAME}/`;
  let current = '';
  try {
    current = fs.readFileSync(exclude, 'utf8');
  } catch {
    // created below
  }
  if (current.split('\n').some((line) => line.trim() === entry || line.trim() === DATA_DIR_NAME)) return;
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${entry}\n`);
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Nearest directory at or above `start` that has a `.claude-md-ui` directory. */
export function findProjectDir(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, DATA_DIR_NAME))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
