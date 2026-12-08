import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Thread, UploadDocResponse, UploadMessageResponse } from '../../src/shared/api.ts';
import { sanitizeStem, sniffExtension } from '../../src/server/uploads.ts';
import { UPLOAD_MAX_BYTES } from '../../src/shared/uploads.ts';
import { expandAttachments } from '../../src/cli/attachments.ts';
import { cleanup, startServer, tempProject, type TestServer } from './helpers.ts';

const CMU = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/cmu');

afterEach(cleanup);

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const SVG = Buffer.from('<?xml version="1.0"?>\n<!-- diagram -->\n<!DOCTYPE svg>\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const PDF = Buffer.from('%PDF-1.7\n%âãÏÓ\n', 'latin1');

function upload(server: TestServer, query: string, body: Buffer, headers: Record<string, string> = {}) {
  return fetch(`http://127.0.0.1:${server.port}/api/uploads?${query}`, {
    method: 'POST',
    headers: { Origin: server.origin, 'Content-Type': 'application/octet-stream', ...headers },
    body: new Uint8Array(body),
  });
}

function cmu(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CMU, ...args], { cwd, timeout: 15_000, env: { ...process.env, CMU_NO_BUILD: '1' } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
    child.stdin!.end();
  });
}

describe('upload type sniffing', () => {
  it('decides the type by content, not by name', () => {
    expect(sniffExtension(PNG, 'shot.png', 'doc')).toBe('png');
    expect(sniffExtension(PNG, 'shot.jpg', 'doc')).toBe('png');
    expect(sniffExtension(JPEG, 'photo.jpeg', 'doc')).toBe('jpg');
    expect(sniffExtension(GIF, 'x', 'doc')).toBe('gif');
    expect(sniffExtension(WEBP, 'x.webp', 'doc')).toBe('webp');
    expect(sniffExtension(SVG, 'd.svg', 'doc')).toBe('svg');
    expect(sniffExtension(PDF, 'a.pdf', 'message')).toBe('pdf');
    expect(sniffExtension(Buffer.from('{"a":1}'), 'data.json', 'message')).toBe('json');
    expect(sniffExtension(Buffer.from('line\n'), 'server.log', 'message')).toBe('log');
    expect(sniffExtension(Buffer.from('plain'), 'notes', 'message')).toBe('txt');
  });

  it('rejects what is not allowed for the kind', () => {
    expect(() => sniffExtension(PDF, 'a.pdf', 'doc')).toThrow(/only PNG/);
    expect(() => sniffExtension(Buffer.from('<html><script>x</script>'), 'x.png', 'doc')).toThrow();
    expect(() => sniffExtension(Buffer.from('<html></html>'), 'page.html', 'message')).toThrow(/\.html/);
    expect(() => sniffExtension(Buffer.from([0x4d, 0x5a, 0, 0, 1]), 'tool.exe', 'message')).toThrow();
    expect(() => sniffExtension(Buffer.from([0xc3, 0x28]), 'bad.txt', 'message')).toThrow();
  });

  it('sanitises file names', () => {
    expect(sanitizeStem('Bildschirmfoto 2026-12-08 um 10.15.32.png', 'image')).toBe('bildschirmfoto-2026-12-08-um-10-15-32');
    expect(sanitizeStem('../../etc/passwd', 'file')).toBe('passwd');
    expect(sanitizeStem('C:\\Users\\x\\Größe Übersicht.png', 'image')).toBe('grosse-ubersicht');
    expect(sanitizeStem('.env', 'file')).toBe('env');
    expect(sanitizeStem('..', 'file')).toBe('file');
    expect(sanitizeStem('a\u0000b\u001fc\nd.png', 'image')).toBe('a-b-c-d');
    expect(sanitizeStem('x'.repeat(200), 'image')).toHaveLength(60);
    expect(sanitizeStem('shot.svg.png', 'image')).toBe('shot-svg');
  });
});

describe('POST /api/uploads', () => {
  it('stores a document image next to the document and serves it via /files', async () => {
    const dir = tempProject({ 'docs/sub/a.md': '# A\n' });
    const server = await startServer(dir);
    const response = await upload(server, 'kind=doc&docId=1&name=Screenshot%201.png', PNG, { 'Content-Type': 'image/png' });
    expect(response.status).toBe(201);
    const body = (await response.json()) as UploadDocResponse;
    expect(body).toMatchObject({ path: 'sub/assets/screenshot-1.png', relPath: 'assets/screenshot-1.png', name: 'screenshot-1.png', mime: 'image/png', size: PNG.length });
    expect(fs.readFileSync(path.join(dir, 'docs/sub/assets/screenshot-1.png'))).toEqual(PNG);

    const again = (await (await upload(server, 'kind=doc&docId=1&name=Screenshot%201.png', PNG)).json()) as UploadDocResponse;
    expect(again.relPath).toMatch(/^assets\/screenshot-1-[0-9a-f]{6}\.png$/);
    expect(fs.readFileSync(path.join(dir, 'docs/sub/assets/screenshot-1.png'))).toEqual(PNG);

    const served = await fetch(`http://127.0.0.1:${server.port}/files/sub/assets/screenshot-1.png`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/png');

    expect((await upload(server, 'kind=doc&docId=1&name=a.pdf', PDF)).status).toBe(415);
    expect((await upload(server, 'kind=doc&docId=99&name=a.png', PNG)).status).toBe(404);
    expect((await upload(server, 'kind=doc&docId=1&name=a.png', Buffer.alloc(0))).status).toBe(400);
    expect((await upload(server, 'kind=other&name=a.png', PNG)).status).toBe(400);
  });

  it('refuses an assets folder that leads out of the docs root', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n', 'outside/x.txt': 'x' });
    fs.symlinkSync(path.join(dir, 'outside'), path.join(dir, 'docs/assets'));
    const server = await startServer(dir);
    expect((await upload(server, 'kind=doc&docId=1&name=a.png', PNG)).status).toBe(400);
    expect(fs.readdirSync(path.join(dir, 'outside'))).toEqual(['x.txt']);
  });

  it('stores message attachments in the data folder and serves them with protective headers', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    const server = await startServer(dir);
    const response = await upload(server, 'kind=message&name=diagram.svg', SVG);
    expect(response.status).toBe(201);
    const body = (await response.json()) as UploadMessageResponse;
    expect(body.url).toMatch(/^\/attachments\/\d{4}-\d{2}\/diagram\.svg$/);
    expect(body.absPath).toBe(path.join(dir, '.claude-md-ui', 'attachments', body.url.slice('/attachments/'.length)));
    expect(fs.readFileSync(body.absPath)).toEqual(SVG);

    const served = await fetch(`http://127.0.0.1:${server.port}${body.url}`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/svg+xml');
    expect(served.headers.get('content-security-policy')).toMatch(/^sandbox; default-src 'none'/);
    expect(served.headers.get('x-content-type-options')).toBe('nosniff');
    expect(served.headers.get('cross-origin-resource-policy')).toBe('same-origin');

    const text = (await (await upload(server, 'kind=message&name=server.log', Buffer.from('<script>alert(1)</script>\n'))).json()) as UploadMessageResponse;
    const log = await fetch(`http://127.0.0.1:${server.port}${text.url}`);
    expect(log.headers.get('content-type')).toBe('text/plain; charset=utf-8');

    for (const bad of ['/attachments/2026-12%2f..%2f..%2fdb.sqlite', '/attachments/..%2fdb.sqlite', '/attachments/2026-12/.hidden.png', '/attachments/2026-12/missing.png', '/attachments/x.png']) {
      expect((await fetch(`http://127.0.0.1:${server.port}${bad}`)).status, bad).toBe(404);
    }
  });

  it('rejects foreign origins and oversized bodies', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    const server = await startServer(dir);
    expect((await upload(server, 'kind=message&name=a.png', PNG, { Origin: 'http://evil.example' })).status).toBe(403);
    expect((await upload(server, 'kind=message&name=a.png', PNG, { 'Sec-Fetch-Site': 'cross-site', Origin: server.origin })).status).toBe(403);

    // Declared too large: rejected before the body is read.
    const status = await new Promise<number>((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port: server.port, method: 'POST', path: '/api/uploads?kind=message&name=big.png', headers: { Origin: server.origin, 'Content-Length': String(UPLOAD_MAX_BYTES + 1) } },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on('error', reject);
      request.write(PNG);
    });
    expect(status).toBe(413);

    // Streamed without a length: rejected once the limit is crossed.
    const big = Buffer.concat([PNG, Buffer.alloc(UPLOAD_MAX_BYTES)]);
    const chunked = await new Promise<number>((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port: server.port, method: 'POST', path: '/api/uploads?kind=message&name=big.png', headers: { Origin: server.origin, 'Transfer-Encoding': 'chunked' } },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on('error', reject);
      for (let offset = 0; offset < big.length; offset += 1024 * 1024) request.write(big.subarray(offset, offset + 1024 * 1024));
      request.end();
    });
    expect(chunked).toBe(413);
    expect(fs.existsSync(path.join(dir, '.claude-md-ui', 'attachments'))).toBe(false);
  });
});

describe('attachments for Claude', () => {
  it('expands attachment links into absolute paths', () => {
    const resolve = (url: string) => ({ absPath: `/p${url}`, mime: 'image/png', size: 188_416 });
    const result = expandAttachments('Sieh mal:\n\n![shot](/attachments/2026-12/shot.png)\n[log](/attachments/2026-12/x.log) und [doc](other.md)', resolve);
    expect(result.text).toBe('Sieh mal:\n\n[attachment 1]\n[attachment 2] und [doc](other.md)');
    expect(result.lines).toEqual(['attachment 1: /p/attachments/2026-12/shot.png (image/png, 184 KB)', 'attachment 2: /p/attachments/2026-12/x.log (image/png, 184 KB)']);
  });

  it('cmu inbox and cmu thread list attachments; cmu reply --attach adds one', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n\nText.\n' });
    const server = await startServer(dir, {}, { writeServerJson: true });
    const uploaded = (await (await upload(server, 'kind=message&name=Screenshot.png', PNG)).json()) as UploadMessageResponse;
    const thread = (await server.api<Thread>('POST', '/api/threads', { docId: 1, anchor: null, body: `Das ist zu groß:\n\n![Screenshot](${uploaded.url})`, send: true })).body;

    const inbox = await cmu(dir, ['inbox']);
    expect(inbox.stdout).toContain('  user: Das ist zu groß:\n    \n    [attachment 1]\n');
    expect(inbox.stdout).toContain(`    attachment 1: ${uploaded.absPath} (image/png, ${PNG.length} B)`);
    expect(fs.existsSync(uploaded.absPath)).toBe(true);

    const local = path.join(dir, 'out', 'Result Diagram.png');
    fs.mkdirSync(path.dirname(local));
    fs.writeFileSync(local, PNG);
    const replied = await cmu(dir, ['reply', String(thread.id), '-m', 'Hier das Ergebnis.', '--attach', local]);
    expect(replied.stdout).toBe(`replied in thread ${thread.id} with 1 attachment\n`);
    const shown = await cmu(dir, ['thread', String(thread.id)]);
    expect(shown.stdout).toMatch(/claude [^\n]*: Hier das Ergebnis\.\n {4}\n {4}\[attachment 1\]\n {4}attachment 1: \S+\/\.claude-md-ui\/attachments\/\d{4}-\d{2}\/result-diagram\.png \(image\/png, \d+ B\)/);
    const stored = (await server.api<Thread>('GET', `/api/threads/${thread.id}`)).body.messages.at(-1)!.body;
    expect(stored).toMatch(/^Hier das Ergebnis\.\n\n!\[Result Diagram\.png\]\(\/attachments\/\d{4}-\d{2}\/result-diagram\.png\)$/);

    const html = path.join(dir, 'out', 'page.html');
    fs.writeFileSync(html, '<html></html>');
    const refused = await cmu(dir, ['reply', String(thread.id), '-m', 'x', '--attach', html]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('.html files are not accepted');

    expect((await cmu(dir, ['doctor'])).stdout).toMatch(/attachments: 2 files, [\d.]+ KB \(\.claude-md-ui\/attachments, delete by hand\)|attachments: 2 files, \d+ B/);
  });
});
