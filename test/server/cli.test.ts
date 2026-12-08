import { type ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Thread } from '../../src/shared/api.ts';
import { readServerJson } from '../../src/server/project.ts';
import { cleanup, startServer, tempProject, waitFor } from './helpers.ts';

const CMU = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/cmu');

afterEach(cleanup);

function cmu(cwd: string, args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CMU, ...args], { cwd, timeout: 15_000, env: { ...process.env, CMU_NO_BUILD: '1' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
    if (input !== undefined) child.stdin!.end(input);
    else child.stdin!.end();
  });
}

function spawnCmu(cwd: string, args: string[]): { child: ChildProcess; output: () => string; exit: Promise<number> } {
  const child = spawn(process.execPath, [CMU, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  child.stderr!.on('data', (chunk) => (output += chunk));
  const exit = new Promise<number>((resolve) => child.on('exit', (code) => resolve(code ?? -1)));
  return { child, output: () => output, exit };
}

describe('cmu CLI', () => {
  it('runs the Claude loop against a running server', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n\nThe port is 520 here.\n' });
    const server = await startServer(dir, {}, { writeServerJson: true });
    const sub = path.join(dir, 'docs');

    expect((await cmu(sub, ['inbox'])).stdout).toBe('inbox empty\n');
    expect((await cmu(dir, ['url'])).stdout).toBe(server.url + '\n');

    const wait = spawnCmu(dir, ['wait']);
    await waitFor(async () => (await server.api<{ claude: { state: string } }>('GET', '/api/project')).body.claude.state === 'listening', 'wait connected');
    const thread = (await server.api<Thread>('POST', '/api/threads', { docId: 1, anchor: null, body: 'Warum 520?', send: true })).body;
    expect(await wait.exit).toBe(0);
    expect(wait.output()).toBe('claude-md-ui: trigger #1 — 1 message. Run: cmu inbox\n');

    const inbox = await cmu(dir, ['inbox']);
    expect(inbox.stdout).toContain(`[thread ${thread.id}, new] (whole document) docs/a.md`);
    expect(inbox.stdout).toContain('  user: Warum 520?');

    expect((await cmu(dir, ['reply', String(thread.id)], 'Laut Handbuch.\n')).stdout).toBe(`replied in thread ${thread.id}\n`);
    expect((await cmu(dir, ['thread', String(thread.id)])).stdout).toContain('claude');

    const asked = await cmu(dir, ['ask', 'docs/a.md', '--quote', 'port is 520', '-m', 'Stimmt das?']);
    expect(asked.stdout).toMatch(/^thread \d+ created \(docs\/a\.md › A\)\n$/);
    const missing = await cmu(dir, ['ask', path.join(dir, 'docs/a.md'), '--quote', 'port is 521', '-m', 'x']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('not found in docs/a.md');
    expect(missing.stderr).toContain('1. The [port is] 520 here.');

    expect((await cmu(dir, ['threads', '--open', '--file', 'a.md'])).stdout.split('\n').filter(Boolean)).toHaveLength(2);
    expect((await cmu(dir, ['search', 'Handbuch'])).stdout).toContain(`msg  thread ${thread.id}`);
    expect((await cmu(dir, ['log', '--file', 'docs/a.md'])).stdout).toMatch(/-\s+baseline {2}docs\/a\.md/);
    expect((await cmu(dir, ['thread', asked.stdout.match(/\d+/)![0]])).stdout).toContain('  quote: The [port is 520] here.');

    await server.api('POST', `/api/threads/${thread.id}/messages`, { body: 'Und 521?', send: true });
    const followUp = (await cmu(dir, ['inbox'])).stdout;
    expect(followUp).toContain(`[thread ${thread.id}] (whole document) docs/a.md\n  previous (claude, 2 earlier messages): Laut Handbuch.\n  user: Und 521?`);

    const overview = (await cmu(dir, ['status'])).stdout;
    expect(overview).toContain(`url: ${server.url}`);
    expect(overview).toContain('open threads: 2');
    expect(overview).toContain('unreported user changes: none');
    expect((await cmu(dir, ['status', '-m', 'working on it'])).stdout).toBe('status set\n');
    expect((await cmu(dir, ['status', '--clear'])).stdout).toBe('status cleared\n');
    expect((await cmu(dir, ['done'])).stdout).toMatch(/^handled trigger/);
    await waitFor(async () => (await server.api<{ claude: { state: string } }>('GET', '/api/project')).body.claude.state === 'offline', 'offline');

    const watch = spawnCmu(dir, ['watch']);
    await waitFor(async () => (await server.api<{ claude: { state: string } }>('GET', '/api/project')).body.claude.state !== 'offline', 'watch connected');
    await server.close();
    expect(await watch.exit).toBe(1);
    expect(watch.output()).toContain('stopped or is unreachable');
  });

  it('asks about a file written just before, explains a missing file, reports orphaned quotes, runs doctor', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n\nAlt.\n' });
    const server = await startServer(dir, { watchDebounceMs: 2000 }, { writeServerJson: true });
    fs.writeFileSync(path.join(dir, 'docs/a.md'), '# A\n\nAlt.\n\nGerade ergänzt.\n');
    const asked = await cmu(dir, ['ask', 'docs/a.md', '--quote', 'Gerade ergänzt', '-m', 'Passt das?']);
    expect(asked.stdout).toMatch(/^thread \d+ created \(docs\/a\.md › A\)\n$/);
    const missing = await cmu(dir, ['ask', 'docs/b.md', '-m', 'x']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toBe('cmu: docs/b.md does not exist — write the file first, then ask about it\n');

    fs.writeFileSync(path.join(dir, 'docs/a.md'), '# A\n\nAlt.\n');
    const threadId = asked.stdout.match(/\d+/)![0];
    await server.docs.syncFile('a.md');
    expect((await cmu(dir, ['thread', threadId])).stdout).toContain('  quote: [Gerade ergänzt]. (text gone)');
    expect((await cmu(dir, ['threads'])).stdout).toContain('"Gerade ergänzt" (text gone)');

    await server.api('POST', '/api/docs/1/revert', { revId: 2 });
    expect((await cmu(dir, ['log', '--limit', '1'])).stdout).toMatch(/user +revert +docs\/a\.md \(to rev 2\)/);

    const doctor = (await cmu(dir, ['doctor'])).stdout;
    expect(doctor).toContain(`project: ${dir}\n`);
    expect(doctor).toContain('docs root: docs\n');
    expect(doctor).toMatch(/documents: 1, threads: 1 \(1 open\), revisions: \d+\n/);
    expect(doctor).toMatch(/web bundle(: ok| is stale|: missing)/);
    expect(doctor).toContain(`server: running at ${server.url}`);
  }, 15_000);

  it('explains a missing server and prints help', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    for (const command of [['url'], ['stop'], ['inbox'], ['status']]) {
      const result = await cmu(dir, command);
      expect(result.code, command[0]).toBe(1);
      expect(result.stderr, command[0]).toBe(`cmu: no claude-md-ui server for ${dir} — run: cmu start\n`);
    }
    const help = (await cmu(dir, ['--help'])).stdout;
    for (const command of ['start', 'inbox', 'reply', 'ask', 'status', 'diff']) expect(help).toContain(`cmu ${command}`);
    expect((await cmu(dir, ['inbox', '--help'])).stdout).toMatch(/^usage: cmu inbox \[--json\] \[--peek \| --last\]\n/);
    expect((await cmu(dir, ['help', 'reply'])).stdout).toContain('usage: cmu reply <thread>');
  });

  it('starts and stops a detached server', async () => {
    const dir = tempProject({ 'notes.txt': 'x' });
    fs.mkdirSync(path.join(dir, '.git/info'), { recursive: true });
    const started = await cmu(dir, ['start']);
    expect(started.stdout).toMatch(/^claude-md-ui running at http:\/\/localhost:\d+\/\ncreated docs folder docs\/ in /);
    expect(fs.statSync(path.join(dir, 'docs')).isDirectory()).toBe(true);
    await cmu(dir, ['stop']);
  });

  it('restarts idempotently', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    fs.mkdirSync(path.join(dir, '.git/info'), { recursive: true });
    const started = await cmu(dir, ['start']);
    expect(started.stdout).toMatch(/^claude-md-ui running at http:\/\/localhost:\d+\/\n$/);
    const info = readServerJson(dir)!;
    try {
      expect((await cmu(dir, ['start'])).stdout).toBe(started.stdout);
      expect(fs.readFileSync(path.join(dir, '.git/info/exclude'), 'utf8')).toContain('.claude-md-ui/');
      expect((await cmu(dir, ['inbox'])).stdout).toBe('inbox empty\n');
    } finally {
      expect((await cmu(dir, ['stop'])).stdout).toBe('claude-md-ui stopped\n');
    }
    expect(readServerJson(dir)).toBeNull();
    expect(() => process.kill(info.pid, 0)).toThrow();
  });
});
