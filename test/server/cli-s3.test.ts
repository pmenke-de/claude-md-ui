import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Thread } from '../../src/shared/api.ts';
import { trimLogFile } from '../../src/server/util.ts';
import { cleanup, startServer, tempProject, waitFor } from './helpers.ts';

const CMU = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/cmu');

afterEach(cleanup);

function cmu(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CMU, ...args], { cwd, timeout: 15_000, env: { ...process.env, CMU_NO_BUILD: '1' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
    child.stdin!.end();
  });
}

function spawnCmu(cwd: string, args: string[]) {
  const child = spawn(process.execPath, [CMU, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  child.stderr!.on('data', (chunk) => (output += chunk));
  const exit = new Promise<number>((resolve) => child.on('exit', (code) => resolve(code ?? -1)));
  return { child, output: () => output, exit };
}

describe('cmu open / wait / inbox --peek / threads --unanswered', () => {
  it('prints the app URL of a document and heading, and rejects other files', async () => {
    const dir = tempProject({ 'docs/a b.md': '# A\n', 'docs/sub/c.md': '# C\n', 'notes.txt': 'x' });
    const server = await startServer(dir, {}, { writeServerJson: true });
    const base = `http://localhost:${server.port}`;
    expect((await cmu(dir, ['open', 'docs/sub/c.md'])).stdout).toBe(`${base}/d/sub/c.md\n`);
    expect((await cmu(dir, ['open', 'sub/c.md#Mein Abschnitt'])).stdout).toBe(`${base}/d/sub/c.md#mein-abschnitt\n`);
    expect((await cmu(dir, ['open', path.join(dir, 'docs/a b.md')])).stdout).toBe(`${base}/d/a%20b.md\n`);
    const missing = await cmu(dir, ['open', 'docs/nope.md']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('is not a document of this project');
    const outside = await cmu(dir, ['open', 'notes.txt']);
    expect(outside.code).toBe(1);
    expect(outside.stderr).toContain('is not a document of this project');
  });

  it('gives up after --timeout with exit code 2', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    await startServer(dir, {}, { writeServerJson: true });
    const wait = spawnCmu(dir, ['wait', '--timeout', '1']);
    expect(await wait.exit).toBe(2);
    expect(wait.output()).toBe('claude-md-ui: no trigger within 1s\n');
  });

  it('serves several wait/watch processes at once', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    const server = await startServer(dir, {}, { writeServerJson: true });
    const first = spawnCmu(dir, ['wait']);
    const second = spawnCmu(dir, ['watch']);
    await waitFor(async () => server.claude.status().state === 'listening' && (server.claude as unknown as { watchers: Set<unknown> }).watchers.size === 2, 'two watchers');
    await server.api<Thread>('POST', '/api/threads', { docId: 1, anchor: null, body: 'hallo', send: true });
    expect(await first.exit).toBe(0);
    await waitFor(() => second.output().includes('trigger #1'), 'watch saw the trigger');
    expect(first.output()).toBe('claude-md-ui: trigger #1 — 1 message. Run: cmu inbox\n');
    expect(second.output()).toBe(first.output());
    second.child.kill();
    await second.exit;
  });

  it('peeks into the inbox without delivering, and lists unanswered threads', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    const server = await startServer(dir, {}, { writeServerJson: true });
    const thread = (await server.api<Thread>('POST', '/api/threads', { docId: 1, anchor: null, body: 'Frage 1', send: true })).body;
    expect((await cmu(dir, ['threads', '--unanswered'])).stdout).toBe('no threads\n');
    expect((await cmu(dir, ['inbox', '--last'])).stdout).toBe('no inbox delivered yet\n');
    const peek = await cmu(dir, ['inbox', '--peek']);
    expect(peek.stdout).toContain('user: Frage 1');
    expect((await cmu(dir, ['threads', '--unanswered'])).stdout).toBe('no threads\n');
    expect((await cmu(dir, ['inbox'])).stdout).toContain('user: Frage 1');
    expect((await cmu(dir, ['inbox'])).stdout).toBe('inbox empty (already read by another cmu inbox)\n');
    const last = (await cmu(dir, ['inbox', '--last'])).stdout;
    expect(last).toMatch(/^\(again: the inbox delivered at .*\)\n/);
    expect(last).toContain('user: Frage 1');
    expect((await cmu(dir, ['threads', '--unanswered'])).stdout).toContain(`[thread ${thread.id}, open]`);
    await cmu(dir, ['reply', String(thread.id), '-m', 'Antwort']);
    expect((await cmu(dir, ['threads', '--unanswered'])).stdout).toBe('no threads\n');
  });
});

describe('trimLogFile', () => {
  it('keeps the last megabyte (whole lines) of a log above 5 MB', () => {
    const dir = tempProject();
    const file = path.join(dir, 'server.log');
    const line = `${'x'.repeat(99)}\n`;
    fs.writeFileSync(file, line.repeat(40_000) + 'last line\n');
    expect(trimLogFile(file)).toBe(false);
    fs.writeFileSync(file, line.repeat(60_000) + 'last line\n');
    expect(trimLogFile(file)).toBe(true);
    const text = fs.readFileSync(file, 'utf8');
    expect(text.length).toBeLessThanOrEqual(1024 * 1024);
    expect(text.length).toBeGreaterThan(1000 * 1024 - 200);
    expect(text.startsWith('x'.repeat(99) + '\n')).toBe(true);
    expect(text.endsWith('last line\n')).toBe(true);
    expect(trimLogFile(path.join(dir, 'missing.log'))).toBe(false);
  });
});
