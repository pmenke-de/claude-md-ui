/**
 * Model-based randomized test of the synchronisation core: browsers (Hocuspocus clients), Claude
 * (writes on disk), the user via the HTTP API and server restarts act on the same documents in a
 * seeded random order; a model tracks which unique tokens each document must (and must not)
 * contain, and invariants are checked at quiescent checkpoints. See DECISIONS.md D36.
 *
 * The merge conflicts the server resolves are reported by the test file through
 * `globalThis.__cmuMergeConflicts` (a wrapped `mergeMarkdown`): tokens inside a conflict region
 * may legitimately appear twice or survive a deletion (both versions are kept).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { Node as PmNode } from '@tiptap/pm/model';
import WebSocket from 'ws';
import * as Y from 'yjs';
import type { Timings } from '../../src/server/options.ts';
import { createServer, type RunningServer } from '../../src/server/server.ts';
import type { DocInfo, MarkdownResponse, RevisionDetail, RevisionListResponse, TreeResponse } from '../../src/shared/api.ts';
import { getEditorSchema } from '../../src/shared/extensions.ts';
import { canonicalize, type JSONContent, parseMarkdown } from '../../src/shared/markdown.ts';
import type { MergeConflict } from '../../src/shared/merge.ts';
import { applyPmNodeToYDoc, yDocToJSON, yDocToMarkdown } from '../../src/shared/ydoc.ts';

export const FUZZ_TIMINGS: Partial<Timings> = {
  storeDebounceMs: 40,
  storeMaxDebounceMs: 200,
  watchDebounceMs: 15,
  renameWindowMs: 400,
  listeningGraceMs: 150,
  keepAliveMs: 1000,
  eventCoalesceMs: 5,
};

type Place = 'para' | 'list' | 'table';
type Author = 'browser' | 'claude' | 'user';

const TOKEN = /qx\d{5}q/g;
const DEEP = `${'>'.repeat(60)} nested too deep\n`;
/** Quiet time after the last watcher event before the server counts as settled. */
const QUIET_MS = 120;

interface MDoc {
  key: number;
  id: number | null;
  path: string;
  state: 'live' | 'trash' | 'missing';
  /** Expected tokens and where they live. */
  tokens: Map<string, Place>;
  /** Tokens deliberately removed from this document (for messages). */
  deleted: Set<string>;
  /** The deep-nesting block Claude appended (file unparseable), or null. */
  broken: string | null;
  /** Last parseable content Claude had for a document whose file it removed while unparseable. */
  lastGood: string | null;
  /**
   * For a document kept while its file is missing: the tokens the server holds (its last synced
   * content and the editor edits), without Claude's writes it never read. Null otherwise.
   */
  serverView: Map<string, Place> | null;
  /** Whether the trashed document has a file in the trash. */
  trashFile: boolean;
  /** Disk move / removal whose outcome the server decides (resolved at the next checkpoint). */
  /**
   * Disk move or removal whose outcome the server decides (resolved at the next checkpoint). A
   * move must be followed when the moved bytes are the ones the server last knew for the document.
   */
  unresolved: null | { kind: 'mv'; from: string; follow: boolean; server: Map<string, Place> } | { kind: 'rm'; lastGood: string; server: Map<string, Place> };
}

interface Client {
  cid: number;
  docId: number;
  ydoc: Y.Doc;
  provider: HocuspocusProvider | null;
  socket: HocuspocusProviderWebsocket | null;
  /** Tokens inserted while offline (committed to the model when the client syncs again). */
  offlineAdds: Map<string, { place: Place; container: string[] | null }>;
  /** Edited while offline (also without tokens, e.g. a ticked task): reconnecting is a user action. */
  offlineDirty: boolean;
}

export interface FuzzOptions {
  seed: number;
  ops: number;
  /** Check invariants every this many operations. */
  checkEvery?: number;
  /** Progress output (one line per operation). */
  trace?: (line: string) => void;
}

export interface FuzzStats {
  ops: number;
  checkpoints: number;
  conflicts: number;
  restarts: number;
}

export class FuzzFailure extends Error {
  readonly seed: number;
  readonly opLog: string[];
  readonly violations: string[];
  constructor(seed: number, violations: string[], opLog: string[]) {
    super(`fuzz seed ${seed}: ${violations.length} violation(s)\n  ${violations.slice(0, 12).join('\n  ')}`);
    this.seed = seed;
    this.violations = violations;
    this.opLog = opLog;
  }
}

/** mulberry32 */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function pick<T>(list: readonly T[], r: number): T | undefined {
  return list.length ? list[Math.floor(r * list.length) % list.length] : undefined;
}

function countToken(text: string, token: string): number {
  return text.split(token).length - 1;
}

function tokensIn(text: string): string[] {
  return text.match(TOKEN) ?? [];
}

/** Place of every token occurrence in parsed Markdown. */
function tokenPlaces(md: string): Map<string, Place[]> {
  const out = new Map<string, Place[]>();
  const walk = (node: JSONContent, place: Place) => {
    const here: Place = node.type === 'tableCell' || node.type === 'tableHeader' ? 'table' : place === 'para' && (node.type === 'listItem' || node.type === 'taskItem') ? 'list' : place;
    if (node.type === 'text' && node.text) {
      for (const token of tokensIn(node.text)) out.set(token, [...(out.get(token) ?? []), here]);
    }
    for (const child of node.content ?? []) walk(child, here);
  };
  walk(parseMarkdown(md), 'para');
  return out;
}

function seedContent(name: string, links: string[], token: string | null): string {
  return (
    `# Document ${name}\n\n` +
    `This is the introduction of document ${name}, long enough to be recognised after a move${token ? ` ${token}` : ''}.\n\n` +
    `- first point of ${name}\n- second point\n\n` +
    `Some text between the lists of ${name}.\n\n` +
    `- [ ] open task\n- [ ] another task\n\n` +
    `| Key | Value |\n|---|---|\n| alpha | one |\n| beta | two |\n\n` +
    (links.length ? `See ${links.map((link, index) => `[link ${index + 1}](${link})`).join(' and ')}.\n` : '')
  );
}

/** Text nodes of a PM JSON document with their place, for browser edits. */
function textSlots(doc: JSONContent): Array<{ node: JSONContent; place: Place }> {
  const out: Array<{ node: JSONContent; place: Place }> = [];
  const walk = (node: JSONContent, place: Place | null, parent: string | null) => {
    let here = place;
    if (node.type === 'tableCell' || node.type === 'tableHeader') here = 'table';
    else if ((node.type === 'listItem' || node.type === 'taskItem') && here === null) here = 'list';
    if (node.type === 'text' && parent === 'paragraph' && node.text && !node.marks?.some((mark) => mark.type === 'code')) out.push({ node, place: here ?? 'para' });
    for (const child of node.content ?? []) walk(child, here, node.type ?? null);
  };
  walk(doc, null, null);
  return out;
}

/**
 * Inserts ` token` at a random space, never right before another token: the editor's text diff
 * places an insertion that starts like the following text after the common prefix, so a
 * concurrent removal of that token would take part of the new one with it.
 */
function insertWord(text: string, token: string, r: number): string {
  const spaces: number[] = [];
  for (let i = 0; i < text.length; i++) if (text[i] === ' ' && !text.startsWith('qx', i + 1)) spaces.push(i);
  const at = pick(spaces, r);
  if (at === undefined) return `${text} ${token}`;
  return `${text.slice(0, at)} ${token}${text.slice(at)}`;
}

function removeWord(text: string, token: string): string {
  if (text.includes(` ${token}`)) return text.replace(` ${token}`, '');
  if (text.includes(`${token} `)) return text.replace(`${token} `, '');
  return text.replace(token, '');
}

/** Removes empty text nodes (invalid in ProseMirror) after an edit. */
function dropEmptyText(node: JSONContent): void {
  if (!node.content) return;
  node.content = node.content.filter((child) => child.type !== 'text' || Boolean(child.text));
  for (const child of node.content) dropEmptyText(child);
}

export async function runFuzz(options: FuzzOptions): Promise<FuzzStats> {
  const run = new FuzzRun(options);
  try {
    await run.execute();
  } finally {
    await run.dispose();
  }
  return run.stats;
}

/**
 * Runs `seed`; on failure re-runs ever shorter prefixes of the same seed (the interleaving is
 * timing dependent, so a shorter prefix that still fails is a candidate, not a guarantee) and
 * throws the failure of the shortest one found, with the original one in the message.
 */
export async function runFuzzMinimised(options: FuzzOptions, attempts = 6): Promise<FuzzStats> {
  try {
    return await runFuzz(options);
  } catch (error) {
    if (!(error instanceof FuzzFailure)) throw error;
    let best = error;
    let low = 0;
    let high = options.ops;
    for (let attempt = 0; attempt < attempts && high - low > 1; attempt++) {
      const length = Math.floor((low + high) / 2);
      try {
        await runFuzz({ ...options, ops: length, trace: undefined });
        low = length;
      } catch (shorter) {
        if (!(shorter instanceof FuzzFailure)) throw shorter;
        best = shorter;
        high = length;
      }
    }
    const report =
      `${error.message}\n\noperation log (seed ${options.seed}, ${options.ops} ops):\n${error.opLog.join('\n')}` +
      (best !== error ? `\n\nshortest failing prefix found: ${best.opLog.filter((line) => line.startsWith('#')).length} ops\n${best.message}\n${best.opLog.join('\n')}` : '');
    const failure = new FuzzFailure(options.seed, error.violations, best.opLog);
    failure.message = report;
    throw failure;
  }
}

class FuzzRun {
  readonly stats: FuzzStats = { ops: 0, checkpoints: 0, conflicts: 0, restarts: 0 };
  private readonly options: FuzzOptions;
  private readonly rng: () => number;
  private readonly dir: string;
  private server!: RunningServer;
  private readonly docs: MDoc[] = [];
  private readonly clients: Client[] = [];
  private readonly authors = new Map<string, Author>();
  private readonly tainted = new Set<string>();
  private readonly violations: string[] = [];
  private readonly opLog: string[] = [];
  private readonly serverLog: string[] = [];
  private readonly userActs = new Map<number, number>();
  private globalUserActs = 0;
  private readonly checkedRevs = new Map<number, { maxId: number; at: string }>();
  private tokenCounter = 0;
  private nameCounter = 0;
  private clientCounter = 0;
  private watchEvents = 0;
  private readonly seenEvents = new Set<string>();
  private readonly conflictSink: MergeConflict[][] = [];
  private readonly onRejection = (reason: unknown) => this.violations.push(`unhandled rejection: ${String(reason)}`);
  private readonly consoleError = console.error;

  constructor(options: FuzzOptions) {
    this.options = options;
    this.rng = prng(options.seed);
    this.dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cmu-fuzz-')));
  }

  // ------------------------------------------------------------ set-up and tear-down

  private failure(): FuzzFailure {
    const tail = this.serverLog.slice(-Number(process.env.CMU_FUZZ_LOG_TAIL ?? 60)).map((line) => `  | ${line}`);
    return new FuzzFailure(this.options.seed, this.violations, [...this.opLog, 'server log and watcher events (last 60 lines):', ...tail]);
  }

  private log(line: string): void {
    this.opLog.push(line);
    if (/^#\d+ /.test(line)) this.serverLog.push(`-- ${line.split(':')[0]}`);
    this.options.trace?.(line);
  }

  private token(author: Author): string {
    const token = `qx${String(++this.tokenCounter).padStart(5, '0')}q`;
    this.authors.set(token, author);
    return token;
  }

  private abs(rel: string): string {
    return path.join(this.dir, 'docs', rel);
  }

  private readFile(rel: string): string | null {
    try {
      return fs.readFileSync(this.abs(rel), 'utf8');
    } catch {
      return null;
    }
  }

  private writeFile(rel: string, content: string): void {
    fs.mkdirSync(path.dirname(this.abs(rel)), { recursive: true });
    fs.writeFileSync(this.abs(rel), content);
  }

  private newDoc(rel: string, id: number | null, tokens: Map<string, Place>): MDoc {
    const doc: MDoc = { key: this.docs.length + 1, id, path: rel, state: 'live', tokens, deleted: new Set(), broken: null, lastGood: null, serverView: null, trashFile: false, unresolved: null };
    this.docs.push(doc);
    return doc;
  }

  private async startServer(): Promise<void> {
    this.server = await createServer({
      projectDir: this.dir,
      port: 0,
      timings: FUZZ_TIMINGS,
      writeServerJson: false,
      webDir: path.join(this.dir, 'no-web'),
      log: (line) => {
        this.serverLog.push(line);
        if (/round-trip mismatch|store \d+ failed|watcher error|delete of document \d+ failed/.test(line)) this.violations.push(`server log: ${line}`);
      },
    });
    const watcher = (this.server.docs as unknown as { watcher: { on(event: 'all', fn: (event: string, file: string) => void): void } }).watcher;
    if (process.env.CMU_FUZZ_RAW) (watcher as unknown as { on(event: 'raw', fn: (...args: unknown[]) => void): void }).on('raw', (...args) => this.serverLog.push(`(raw: ${args.map((arg) => (typeof arg === 'object' ? JSON.stringify(arg) : String(arg))).join(' ')})`));
    watcher.on('all', (event, file) => {
      this.watchEvents++;
      this.seenEvents.add(`${event} ${file}`);
      this.serverLog.push(`(watcher: ${event} ${path.relative(path.join(this.dir, 'docs'), file)})`);
    });
  }

  private async setup(): Promise<void> {
    (globalThis as { __cmuMergeConflicts?: MergeConflict[][] }).__cmuMergeConflicts = this.conflictSink;
    process.on('unhandledRejection', this.onRejection);
    console.error = (...args: unknown[]) => {
      const text = args.map((arg) => (arg instanceof Error ? `${arg.message} ${arg.cause instanceof Error ? arg.cause.message : ''}` : String(arg))).join(' ');
      // Refusals of unavailable/deleted documents carry no message (see server.ts onLoadDocument).
      if (text.trim() && !/^\[?onLoadDocument\]?\s*$/.test(text.trim())) this.violations.push(`console.error: ${text.slice(0, 300)}`);
    };
    const names = ['a.md', 'b.md', 'sub/c.md'];
    const links: Record<string, string[]> = { 'a.md': ['b.md', 'sub/c.md'], 'b.md': ['a.md'], 'sub/c.md': ['../a.md', '../b.md'] };
    for (const rel of names) {
      const token = this.token('claude');
      this.writeFile(rel, seedContent(`S${++this.nameCounter}`, links[rel], token));
      this.newDoc(rel, null, new Map([[token, 'para']]));
    }
    await this.startServer();
    const tree = await this.tree();
    for (const doc of this.docs) doc.id = tree.docs.find((info) => info.path === doc.path)?.id ?? null;
    this.log(`setup: ${this.docs.map((doc) => `doc ${doc.id}=${doc.path}`).join(', ')}`);
  }

  async dispose(): Promise<void> {
    for (const client of this.clients) this.dropProvider(client);
    try {
      await this.server?.close();
    } catch (error) {
      this.violations.push(`close failed: ${String(error)}`);
    }
    process.off('unhandledRejection', this.onRejection);
    console.error = this.consoleError;
    delete (globalThis as { __cmuMergeConflicts?: MergeConflict[][] }).__cmuMergeConflicts;
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  // ------------------------------------------------------------ HTTP

  private async api<T>(method: string, pathname: string, body?: unknown, claude = false): Promise<{ status: number; body: T }> {
    const response = await fetch(`http://127.0.0.1:${this.server.port}${pathname}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(claude ? { 'X-CMU-Client': 'cli' } : { Origin: `http://localhost:${this.server.port}` }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (response.status >= 500) this.violations.push(`${method} ${pathname} answered ${response.status}: ${text.slice(0, 300)}`);
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // plain text
    }
    return { status: response.status, body: parsed as T };
  }

  private async tree(): Promise<TreeResponse> {
    return (await this.api<TreeResponse>('GET', '/api/tree')).body;
  }

  // ------------------------------------------------------------ clients

  private async attach(client: Client, timeoutMs = 2500): Promise<boolean> {
    const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${this.server.port}/collab`, WebSocketPolyfill: WebSocket });
    const provider = new HocuspocusProvider({ websocketProvider: socket, name: `doc:${client.docId}`, document: client.ydoc });
    provider.attach();
    client.provider = provider;
    client.socket = socket;
    const deadline = Date.now() + timeoutMs;
    while (!provider.synced && Date.now() < deadline) await sleep(10);
    if (!provider.synced) {
      this.dropProvider(client);
      return false;
    }
    return true;
  }

  private dropProvider(client: Client): void {
    client.provider?.destroy();
    client.socket?.destroy();
    client.provider = null;
    client.socket = null;
  }

  private async waitClientSynced(client: Client, timeoutMs = 3000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (client.provider && (client.provider.hasUnsyncedChanges || !client.provider.synced)) {
      if (Date.now() > deadline) return false;
      await sleep(5);
    }
    return true;
  }

  private docById(id: number): MDoc | undefined {
    return this.docs.find((doc) => doc.id === id && doc.state !== 'trash') ?? this.docs.find((doc) => doc.id === id);
  }

  private online(): Client[] {
    return this.clients.filter((client) => client.provider !== null);
  }

  private markUser(id: number): void {
    this.userActs.set(id, (this.userActs.get(id) ?? 0) + 1);
  }

  /** Commits the tokens an offline client typed once it is in sync with the server again. */
  /**
   * Reconnects an offline client and commits its tokens to the model. A token typed into a block
   * that the server removed in the meantime (no line of the server's text has most of the block's
   * words any more) is lost by the CRDT merge, as with any concurrent deletion of the container:
   * accepted, and logged.
   */
  private async reconnect(client: Client, timeoutMs: number): Promise<string | null> {
    const before = (await this.api<MarkdownResponse>('GET', `/api/docs/${client.docId}/markdown`)).body.markdown ?? '';
    const lines = before.split('\n').map((line) => new Set(line.replace(TOKEN, ' ').match(/[\p{L}\p{N}_]+/gu) ?? []));
    if (!(await this.attach(client, timeoutMs))) return null;
    if (!(await this.waitClientSynced(client))) this.violations.push(`client c${client.cid} did not sync after reconnecting`);
    const doc = this.docById(client.docId);
    const after = yDocToMarkdown(client.ydoc);
    const accepted: string[] = [];
    if (doc && client.offlineDirty) this.markUser(client.docId);
    client.offlineDirty = false;
    if (doc && client.offlineAdds.size) {
      for (const [token, { place, container }] of client.offlineAdds) {
        // Generated paragraphs differ only in their id word (`c21`, `p10`, `r11`): it must be there, too.
        const ids = container?.filter((word) => /^[cpr]\d+$/.test(word)) ?? [];
        const kept =
          container === null ||
          !container.length ||
          lines.some((words) => ids.every((word) => words.has(word)) && container.filter((word) => words.has(word)).length >= 0.6 * container.length);
        if (!kept && !after.includes(token)) {
          accepted.push(token);
          continue;
        }
        doc.tokens.set(token, place);
        doc.serverView?.set(token, place);
        // Merged into the server's text: also in the trash or the pending edits if the file went.
        doc.unresolved?.server.set(token, place);
      }
      this.markUser(client.docId);
    }
    const count = client.offlineAdds.size;
    client.offlineAdds.clear();
    return `${count} offline token(s)${accepted.length ? `; lost with their block, removed concurrently: ${accepted.join(' ')}` : ''}`;
  }

  /** Clients of a document that left the live set are cut off; their offline edits are dropped. */
  private async orphanClients(doc: MDoc): Promise<void> {
    for (const client of this.clients) {
      if (client.docId !== doc.id || !client.provider) continue;
      // Edits already sent reach the server before the document goes (as with a real browser).
      if (!(await this.waitClientSynced(client, 1000))) this.log(`  c${client.cid} not in sync when its document went (unsynced ${client.provider.unsyncedChanges}, synced ${client.provider.synced})`);
      this.dropProvider(client);
    }
  }

  // ------------------------------------------------------------ quiescence

  private serverBusy(): string | null {
    const store = this.server.docs as unknown as { watchTimers: Map<string, unknown>; pendingDeletes: Map<number, unknown>; lock: { tails: Map<unknown, unknown> } };
    if (store.watchTimers.size) return 'watch timers';
    if (store.pendingDeletes.size) return 'pending deletes';
    if (store.lock.tails.size) return 'locks';
    for (const name of this.server.hocuspocus.documents.keys()) if (this.server.hocuspocus.debouncer.isDebounced(`onStoreDocument-${name}`)) return `store of ${name}`;
    const waiting = this.unprocessedDiskChange();
    if (waiting) return waiting;
    for (const client of this.online()) {
      // A client of a document removed or moved on disk loses its connection if the server trashes it.
      const doc = this.docById(client.docId);
      if (doc?.unresolved || doc?.state === 'trash') continue;
      if (client.provider!.hasUnsyncedChanges || !client.provider!.synced) return `client ${client.cid}`;
    }
    return null;
  }

  /**
   * A removal, move or new file on disk the server has not reacted to yet (watcher events can
   * arrive later than the quiet period under load).
   */
  private unprocessedDiskChange(): string | null {
    const store = this.server.docs;
    for (const doc of this.docs) {
      if (doc.state !== 'live') continue;
      const row = doc.id === null ? undefined : store.getDoc(doc.id);
      if (doc.unresolved?.kind === 'rm' && row && !row.deleted_at && !store.isUnavailable(row.id)) return `removal of ${doc.path}`;
      if (doc.unresolved?.kind === 'mv' && row && !row.deleted_at && row.path !== doc.path && !store.isUnavailable(row.id)) return `move to ${doc.path}`;
      if (doc.id === null && !doc.broken && !doc.unresolved && !store.getDocByPath(doc.path)) return `new file ${doc.path}`;
    }
    return null;
  }

  private async quiesce(): Promise<void> {
    const deadline = Date.now() + 20_000;
    let stableSince = 0;
    let events = -1;
    for (;;) {
      const busy = this.serverBusy();
      if (busy === null && events === this.watchEvents) {
        if (!stableSince) stableSince = Date.now();
        else if (Date.now() - stableSince >= QUIET_MS) return;
      } else {
        stableSince = 0;
        events = this.watchEvents;
      }
      if (Date.now() > deadline) {
        this.violations.push(`server not quiescent after 20 s (${busy ?? 'watch events'})`);
        throw this.failure();
      }
      await sleep(10);
    }
  }

  // ------------------------------------------------------------ operations

  private liveDocs(): MDoc[] {
    return this.docs.filter((doc) => doc.state === 'live' && !doc.unresolved);
  }

  private readyDocs(): MDoc[] {
    return this.liveDocs().filter((doc) => doc.id !== null && !doc.broken);
  }

  private freshPath(r: number, prefix: string): string {
    const dirs = [...new Set(this.liveDocs().map((doc) => path.posix.dirname(doc.path)).filter((dir) => dir !== '.'))];
    const dir = r < 0.3 ? pick(dirs, r / 0.3) : undefined;
    const name = `${prefix}${++this.nameCounter}.md`;
    return dir ? `${dir}/${name}` : name;
  }

  async execute(): Promise<void> {
    await this.setup();
    const checkEvery = this.options.checkEvery ?? 15;
    for (let index = 1; index <= this.options.ops; index++) {
      const r = Array.from({ length: 8 }, () => this.rng());
      const line = await this.step(r);
      this.stats.ops++;
      this.log(`#${index} ${line}`);
      if (this.violations.length) throw this.failure();
      if (index % checkEvery === 0 && index < this.options.ops) {
        await this.checkpoint(`checkpoint after #${index}`, r[7] < 0.4);
      } else if (r[6] < 0.35) {
        // no pause: the next operation overlaps with this one's processing
      } else if (r[6] < 0.6) {
        await new Promise((resolve) => setImmediate(resolve));
      } else {
        await sleep(Math.floor(r[6] * 60));
      }
    }
    await this.finish();
  }

  private async step(r: number[]): Promise<string> {
    const roll = r[0];
    if (roll < 0.3) return this.browserOp(r);
    if (roll < 0.58) return this.claudeOp(r);
    if (roll < 0.7) return this.clientOp(r);
    if (roll < 0.83) return this.apiOp(r);
    if (roll < 0.95) return this.fileOp(r);
    return this.lifecycleOp(r);
  }

  // ---- browser

  private async browserOp(r: number[]): Promise<string> {
    const candidates = this.clients.filter((client) => {
      const doc = this.docById(client.docId);
      return doc && doc.state !== 'trash' && !doc.unresolved && (client.provider === null || client.provider.synced);
    });
    const client = pick(candidates, r[1]);
    if (!client) return this.connectOp(r);
    const doc = this.docById(client.docId)!;
    const offline = client.provider === null;
    const json = yDocToJSON(client.ydoc);
    const kind = r[2];
    let what: string;
    if (kind < 0.25) {
      const token = this.token('browser');
      const blocks = json.content ?? [];
      const at = Math.floor(r[3] * (blocks.length + 1));
      blocks.splice(Math.min(at, blocks.length), 0, { type: 'paragraph', content: [{ type: 'text', text: `Browser paragraph p${this.tokenCounter} added ${token} here.` }] });
      json.content = blocks;
      this.typed(client, doc, token, 'para', null);
      what = `insert-paragraph ${token} at block ${at}`;
    } else if (kind < 0.7) {
      const want: Place = r[3] < 0.4 ? 'para' : r[3] < 0.7 ? 'list' : 'table';
      const slots = textSlots(json).filter((slot) => slot.place === want);
      const slot = pick(slots, r[4]);
      if (!slot) return `browser c${client.cid}: no ${want} text`;
      const token = this.token('browser');
      const before = slot.node.text!;
      slot.node.text = insertWord(before, token, r[5]);
      this.typed(client, doc, token, want, before.replace(TOKEN, ' ').match(/[\p{L}\p{N}_]+/gu) ?? []);
      what = `insert-${want} ${token} into "${before.slice(0, 40)}"`;
    } else if (kind < 0.88 && !offline) {
      const md = yDocToMarkdown(client.ydoc);
      const deletable = [...doc.tokens.keys()].filter((token) => !this.tainted.has(token) && countToken(md, token) === 1);
      const token = pick(deletable, r[3]);
      if (!token) return `browser c${client.cid}: nothing to delete`;
      for (const slot of textSlots(json)) if (slot.node.text!.includes(token)) slot.node.text = removeWord(slot.node.text!, token);
      if (!JSON.stringify(json).includes(token)) {
        dropEmptyText(json);
        doc.tokens.delete(token);
        doc.serverView?.delete(token);
        doc.deleted.add(token);
        this.markUser(client.docId);
        what = `delete ${token}`;
      } else return `browser c${client.cid}: ${token} not in plain text`;
    } else {
      const tasks: JSONContent[] = [];
      const walk = (node: JSONContent) => {
        if (node.type === 'taskItem') tasks.push(node);
        for (const child of node.content ?? []) walk(child);
      };
      walk(json);
      const task = pick(tasks, r[3]);
      if (!task) return `browser c${client.cid}: no task`;
      task.attrs = { ...task.attrs, checked: !task.attrs?.checked };
      if (!offline) this.markUser(client.docId);
      what = `toggle task ${tasks.indexOf(task)}`;
    }
    applyPmNodeToYDoc(client.ydoc, PmNode.fromJSON(getEditorSchema(), json));
    if (offline) client.offlineDirty = true;
    return `browser c${client.cid}${offline ? ' (offline)' : ''} doc ${client.docId} ${doc.path}: ${what}`;
  }

  private typed(client: Client, doc: MDoc, token: string, place: Place, container: string[] | null): void {
    if (client.provider === null) client.offlineAdds.set(token, { place, container });
    else {
      doc.tokens.set(token, place);
      doc.serverView?.set(token, place);
      this.markUser(client.docId);
    }
  }

  // ---- clients

  private async connectOp(r: number[]): Promise<string> {
    const doc = pick(
      this.readyDocs().filter((candidate) => this.clients.filter((client) => client.docId === candidate.id).length < 2),
      r[3],
    );
    if (!doc) return 'connect: no document';
    const client: Client = { cid: ++this.clientCounter, docId: doc.id!, ydoc: new Y.Doc(), provider: null, socket: null, offlineAdds: new Map(), offlineDirty: false };
    if (!(await this.attach(client))) return `connect c${client.cid} doc ${doc.id} ${doc.path}: refused`;
    this.clients.push(client);
    return `connect c${client.cid} doc ${doc.id} ${doc.path}`;
  }

  private async clientOp(r: number[]): Promise<string> {
    const roll = r[1];
    if (roll < 0.4 || !this.clients.length) return this.connectOp(r);
    const client = pick(this.clients, r[2])!;
    const doc = this.docById(client.docId);
    if (client.provider === null) {
      if (!doc || doc.state === 'trash') return `reconnect c${client.cid}: document ${client.docId} in the trash`;
      const outcome = await this.reconnect(client, 1500);
      return `reconnect c${client.cid} doc ${client.docId}: ${outcome ?? 'refused'}`;
    }
    if (roll < 0.7) {
      // The connection drops after the last online edit reached the server; edits made from now on
      // are the offline ones the model tracks.
      if (!(await this.waitClientSynced(client))) this.log(`  c${client.cid} not in sync when going offline`);
      this.dropProvider(client);
      return `offline c${client.cid} doc ${client.docId}`;
    }
    await this.waitClientSynced(client);
    this.dropProvider(client);
    this.clients.splice(this.clients.indexOf(client), 1);
    return `disconnect c${client.cid} doc ${client.docId}`;
  }

  // ---- Claude on disk

  private claudeTarget(r: number): MDoc | undefined {
    return pick(
      this.liveDocs().filter((doc) => !doc.broken && this.readFile(doc.path) !== null),
      r,
    );
  }

  private claudeEdit(doc: MDoc, r: number[], kind: number): string | null {
    const raw = this.readFile(doc.path);
    if (raw === null) return null;
    const lines = raw.split('\n');
    if (kind < 0.3) {
      const token = this.token('claude');
      const gaps = [raw.length];
      for (let i = raw.indexOf('\n\n'); i !== -1; i = raw.indexOf('\n\n', i + 1)) gaps.push(i + 1);
      const at = pick(gaps, r[3])!;
      const next = `${raw.slice(0, at).replace(/\n*$/, '\n')}\nClaude paragraph c${this.tokenCounter} wrote ${token} here.\n\n${raw.slice(at).replace(/^\n+/, '')}`;
      fs.writeFileSync(this.abs(doc.path), next);
      doc.tokens.set(token, 'para');
      return `new paragraph ${token} at offset ${at}`;
    }
    if (kind < 0.6) {
      const want: Place = r[3] < 0.4 ? 'para' : r[3] < 0.7 ? 'list' : 'table';
      const delimiter = lines.findIndex((line) => /^\|[-:| ]+\|$/.test(line));
      const candidates = lines
        .map((line, index) => ({ line, index }))
        .filter(({ line, index }) =>
          want === 'para' ? /^[A-Za-z]/.test(line) && line.includes(' ') : want === 'list' ? /^\s*[-*+] (\[[ xX]\] )?\S/.test(line) : line.startsWith('|') && index > delimiter && delimiter !== -1 && !/^\|[-:| ]+\|$/.test(line),
        );
      const target = pick(candidates, r[4]);
      if (!target) return null;
      const token = this.token('claude');
      let line = target.line;
      if (want === 'para') line = insertWord(line, token, r[5]);
      else if (want === 'list') line = `${line} ${token}`;
      else {
        const cells = line.split('|');
        const cell = 1 + Math.floor(r[5] * Math.max(1, cells.length - 2));
        cells[cell] = `${cells[cell].trimEnd()} ${token} `;
        line = cells.join('|');
      }
      lines[target.index] = line;
      fs.writeFileSync(this.abs(doc.path), lines.join('\n'));
      doc.tokens.set(token, want);
      return `insert-${want} ${token} in line ${target.index + 1}`;
    }
    if (kind < 0.8) {
      const own = [...doc.tokens.keys()].filter((token) => this.authors.get(token) === 'claude' && !this.tainted.has(token) && countToken(raw, token) === 1);
      const token = pick(own, r[3]);
      if (!token) return null;
      fs.writeFileSync(this.abs(doc.path), removeWord(raw, token));
      doc.tokens.delete(token);
      doc.deleted.add(token);
      return `delete ${token}`;
    }
    // Formatting only: re-wrap a paragraph or change bullet markers.
    let next: string;
    let what: string;
    if (r[3] < 0.5) {
      const candidates = lines.map((line, index) => ({ line, index })).filter(({ line }) => /^[A-Za-z]/.test(line) && line.split(' ').length > 3);
      const target = pick(candidates, r[4]);
      if (!target) return null;
      const spaces = [...target.line.matchAll(/ (?=[A-Za-z])/g)].map((match) => match.index);
      const at = pick(spaces, r[5]);
      if (at === undefined) return null;
      lines[target.index] = `${target.line.slice(0, at)}\n${target.line.slice(at + 1)}`;
      next = lines.join('\n');
      what = `re-wrap line ${target.index + 1}`;
    } else {
      next = raw.replace(/(^|\n)- /g, '$1* ');
      what = 'bullets - to *';
    }
    let same: boolean;
    try {
      same = canonicalize(next) === canonicalize(raw);
    } catch {
      same = false;
    }
    if (!same || next === raw) return null;
    fs.writeFileSync(this.abs(doc.path), next);
    return what;
  }

  private async claudeOp(r: number[]): Promise<string> {
    const doc = this.claudeTarget(r[1]);
    if (!doc) return 'claude: no document';
    if (r[2] < 0.15) {
      // Two writes in quick succession.
      const first = this.claudeEdit(doc, r, r[6] * 0.6);
      const second = this.claudeEdit(doc, [...r.slice(0, 3), r[5], r[4], r[3]], 0.3 + r[7] * 0.3);
      return `claude ${doc.path}: twice: ${first ?? 'skip'}; ${second ?? 'skip'}`;
    }
    const what = this.claudeEdit(doc, r, r[2]);
    return `claude ${doc.path}: ${what ?? 'skip'}`;
  }

  // ---- files on disk

  private async fileOp(r: number[]): Promise<string> {
    const roll = r[1];
    if (roll < 0.15) {
      const rel = this.freshPath(r[2], 'n');
      const token = this.token('claude');
      const links = this.liveDocs().slice(0, 2).map((doc) => path.posix.relative(path.posix.dirname(rel), doc.path));
      this.writeFile(rel, seedContent(`N${this.nameCounter}`, links, token));
      this.newDoc(rel, null, new Map([[token, 'para']]));
      return `claude create ${rel} with ${token}`;
    }
    const doc = pick(this.liveDocs(), r[2]);
    if (!doc) return 'file: no document';
    const raw = this.readFile(doc.path);
    if (raw === null) return `file ${doc.path}: missing`;
    if (roll < 0.4) {
      const rel = this.freshPath(r[3], 'm');
      const follow = doc.id !== null && this.serverKnows(doc.id, raw);
      fs.mkdirSync(path.dirname(this.abs(rel)), { recursive: true });
      fs.renameSync(this.abs(doc.path), this.abs(rel));
      const from = doc.path;
      doc.path = rel;
      doc.unresolved = { kind: 'mv', from, follow, server: this.serverAdjusted(doc, raw) };
      return `claude mv ${from} ${rel}${doc.broken ? ' (unparseable)' : ''}${follow ? '' : ' (content not synced yet)'}`;
    }
    if (roll < 0.55) {
      fs.rmSync(this.abs(doc.path));
      // Trashed, or kept listed when edits typed in the meantime could not be written (D34).
      doc.unresolved = { kind: 'rm', lastGood: doc.broken ? raw.replace(doc.broken, '') : raw, server: this.serverAdjusted(doc, raw) };
      return `claude rm ${doc.path}${doc.broken ? ' (unparseable)' : ''}`;
    }
    if (!doc.broken) {
      // A deliberate step: the server has seen everything written before.
      await this.quiesce();
      const current = this.readFile(doc.path);
      if (current === null) return `claude break ${doc.path}: missing`;
      doc.broken = `\n${DEEP}`;
      fs.writeFileSync(this.abs(doc.path), `${current.replace(/\n*$/, '\n')}${doc.broken}`);
      return `claude break ${doc.path}`;
    }
    return this.claudeRestore(doc);
  }

  private claudeRestore(doc: MDoc): string {
    const raw = this.readFile(doc.path);
    if (raw === null || !doc.broken) return `claude restore ${doc.path}: missing`;
    const token = this.token('claude');
    fs.writeFileSync(this.abs(doc.path), `${raw.replace(doc.broken, '').replace(/\n*$/, '\n')}\nRestored by Claude r${this.tokenCounter} ${token}.\n`);
    doc.broken = null;
    doc.tokens.set(token, 'para');
    return `claude restore ${doc.path} with ${token}`;
  }

  // ---- user via the API

  /** The user who reverted sees the result before typing on: clients receive the server's state. */
  private async clientsShow(id: number): Promise<void> {
    const served = (await this.api<MarkdownResponse>('GET', `/api/docs/${id}/markdown`)).body.markdown;
    const deadline = Date.now() + 2000;
    for (const client of this.online()) {
      if (client.docId !== id) continue;
      while (yDocToMarkdown(client.ydoc) !== served && Date.now() < deadline) await sleep(5);
    }
  }

  private async syncClientsOf(id: number): Promise<void> {
    for (const client of this.online()) if (client.docId === id) await this.waitClientSynced(client);
  }

  private async apiOp(r: number[]): Promise<string> {
    const roll = r[1];
    if (roll < 0.12) {
      const rel = this.freshPath(r[2], 'u');
      const token = this.token('user');
      const response = await this.api<DocInfo>('POST', '/api/docs', { path: rel, content: seedContent(`U${this.nameCounter}`, [], token) });
      if (response.status !== 201) return `api create ${rel}: ${response.status}`;
      this.newDoc(rel, response.body.id, new Map([[token, 'para']]));
      this.markUser(response.body.id);
      return `api create ${rel} (doc ${response.body.id}) with ${token}`;
    }
    if (roll < 0.25) {
      const trashed = this.docs.filter((doc) => doc.state === 'trash' && doc.id !== null && !this.docs.some((other) => other !== doc && other.state !== 'trash' && other.id === doc.id));
      const doc = pick(trashed, r[2]);
      if (!doc) return 'api restore: trash empty';
      const response = await this.api<DocInfo>('POST', `/api/docs/${doc.id}/restore`);
      if (response.status !== 200) return `api restore doc ${doc.id}: ${response.status}`;
      doc.state = 'live';
      doc.path = response.body.path;
      doc.lastGood = null;
      if (!doc.trashFile) doc.broken = null;
      this.markUser(doc.id!);
      return `api restore doc ${doc.id} ${doc.path}${doc.broken ? ' (unparseable)' : ''}`;
    }
    const doc = pick(
      this.docs.filter((candidate) => (candidate.state === 'live' || candidate.state === 'missing') && !candidate.unresolved && candidate.id !== null),
      r[2],
    );
    if (!doc) return 'api: no document';
    await this.syncClientsOf(doc.id!);
    if (roll < 0.45) {
      const rel = this.freshPath(r[3], 'r');
      const response = await this.api<DocInfo>('PATCH', `/api/docs/${doc.id}`, { path: rel });
      this.globalUserActs++;
      if (response.status !== 200) return `api rename doc ${doc.id} ${doc.path} → ${rel}: ${response.status}`;
      const from = doc.path;
      doc.path = rel;
      if (doc.state === 'missing') {
        doc.state = 'live';
        doc.broken = null;
        doc.lastGood = null;
        doc.tokens = doc.serverView ?? doc.tokens;
        doc.serverView = null;
      }
      return `api rename doc ${doc.id} ${from} → ${rel}`;
    }
    if (roll < 0.58) {
      const dirs = [...new Set(this.liveDocs().map((candidate) => path.posix.dirname(candidate.path)).filter((dir) => dir !== '.'))];
      const from = pick(dirs, r[3]);
      if (!from) return 'api rename folder: none';
      for (const client of this.online()) await this.waitClientSynced(client);
      const to = `d${++this.nameCounter}`;
      const response = await this.api('PATCH', '/api/dirs', { from, to });
      this.globalUserActs++;
      if (response.status !== 200) return `api rename folder ${from} → ${to}: ${response.status}`;
      for (const moved of this.docs) {
        if (moved.state !== 'trash' && moved.path.startsWith(`${from}/`)) moved.path = `${to}${moved.path.slice(from.length)}`;
        if (moved.unresolved?.kind === 'mv' && moved.unresolved.from.startsWith(`${from}/`)) moved.unresolved.from = `${to}${moved.unresolved.from.slice(from.length)}`;
      }
      return `api rename folder ${from} → ${to}`;
    }
    if (roll < 0.75) {
      const response = await this.api('DELETE', `/api/docs/${doc.id}`);
      if (response.status !== 200) return `api delete doc ${doc.id}: ${response.status}`;
      doc.trashFile = doc.state !== 'missing';
      doc.state = 'trash';
      doc.tokens = doc.serverView ?? doc.tokens;
      doc.serverView = null;
      await this.orphanClients(doc);
      this.markUser(doc.id!);
      return `api delete doc ${doc.id} ${doc.path}`;
    }
    const revisions = (await this.api<RevisionListResponse>('GET', `/api/docs/${doc.id}/revisions?limit=500`)).body.revisions;
    const target = pick(revisions, r[3]);
    if (!target) return `api revert doc ${doc.id}: no revisions`;
    const detail = (await this.api<RevisionDetail>('GET', `/api/revisions/${target.id}`)).body;
    const response = await this.api('POST', `/api/docs/${doc.id}/revert`, { revId: target.id });
    if (response.status !== 200) return `api revert doc ${doc.id} to rev ${target.id}: ${response.status}`;
    this.markUser(doc.id!);
    await this.clientsShow(doc.id!);
    const places = tokenPlaces(detail.content);
    for (const token of doc.tokens.keys()) if (!places.has(token)) doc.deleted.add(token);
    doc.tokens = new Map([...places].map(([token, list]) => [token, list[0]]));
    for (const token of doc.tokens.keys()) doc.deleted.delete(token);
    return `api revert doc ${doc.id} ${doc.path} to rev ${target.id} (${doc.tokens.size} tokens)`;
  }

  // ---- lifecycle

  private async lifecycleOp(r: number[]): Promise<string> {
    const roll = r[1];
    if (roll < 0.35) return this.restart(r[2] < 0.5);
    if (roll < 0.65) {
      const response = await this.api('GET', '/api/claude/inbox', undefined, true);
      return `inbox: ${response.status}`;
    }
    const doc = pick(this.readyDocs(), r[2]);
    if (!doc) return 'ask: no document';
    const raw = this.readFile(doc.path) ?? '';
    const quote = pick(
      [...doc.tokens.keys()].filter((token) => countToken(raw, token) === 1),
      r[3],
    );
    const response = await this.api('POST', '/api/claude/ask', { path: doc.path, quote: quote ?? null, body: 'Question from the fuzz test?' }, true);
    if (![201, 404, 409].includes(response.status)) this.violations.push(`ask ${doc.path}: ${response.status}`);
    return `ask ${doc.path} quote ${quote ?? '-'}: ${response.status}`;
  }

  /**
   * Waits until the new watcher delivers events: right after an in-process restart (watchers of
   * the old server closed in the same process) macOS can drop file events for a moment, which a
   * new server process does not see. A probe folder is created and removed.
   */
  /** Waits until the restarted watcher reports changes in every folder (a new watcher can miss the first ones). */
  private async watcherLive(): Promise<boolean> {
    const docsRoot = path.join(this.dir, 'docs');
    const folders = [docsRoot];
    for (const folder of folders) {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) folders.push(path.join(folder, entry.name));
      }
    }
    const probes = folders.map((folder) => path.join(folder, `probe-${++this.nameCounter}`));
    const deadline = Date.now() + 2000;
    const awaitEvents = async (kind: string): Promise<void> => {
      while (probes.some((probe) => !this.seenEvents.has(`${kind} ${probe}`)) && Date.now() < deadline) await sleep(10);
    };
    for (const probe of probes) fs.mkdirSync(probe);
    await awaitEvents('addDir');
    for (const probe of probes) fs.rmdirSync(probe);
    await awaitEvents('unlinkDir');
    return Date.now() < deadline;
  }

  private async restart(withClients: boolean): Promise<string> {
    if (!withClients) {
      for (const client of this.online()) {
        await this.waitClientSynced(client);
        this.dropProvider(client);
        this.clients.splice(this.clients.indexOf(client), 1);
      }
    }
    const online = this.online();
    for (const client of online) {
      if (!(await this.waitClientSynced(client, 1500))) this.log(`  c${client.cid} not in sync at the restart`);
      this.dropProvider(client);
    }
    // The bytes of an unparseable file are known only to the running server: a move it has not
    // processed yet cannot be paired after the restart.
    for (const doc of this.docs) if (doc.unresolved?.kind === 'mv' && doc.broken) doc.unresolved.follow = false;
    await this.server.close();
    await this.startServer();
    // A watcher created right after the previous one closed, in the same process, sometimes gets no
    // events at all on macOS; a real restart is a new process.
    for (let attempt = 1; !(await this.watcherLive()); attempt++) {
      if (attempt === 3) {
        this.violations.push('watcher not live after three restarts');
        break;
      }
      this.log(`  watcher not live after the restart: restarted again`);
      await this.server.close();
      await this.startServer();
    }
    this.stats.restarts++;
    let refused = 0;
    for (const client of online) {
      const doc = this.docById(client.docId);
      if (!doc || doc.state === 'trash' || !(await this.attach(client, 1500))) refused++;
    }
    return `restart (${withClients ? `${online.length} client(s), ${refused} refused` : 'no clients'})`;
  }

  // ------------------------------------------------------------ checkpoints

  /** Settles the model against decisions the server makes on its own (documented heuristics). */
  private async resolve(): Promise<void> {
    const tree = await this.tree();
    for (const doc of this.docs) {
      if (doc.state === 'trash') continue;
      if (doc.unresolved?.kind === 'rm') {
        const info = tree.docs.find((candidate) => candidate.id === doc.id);
        if (info) {
          doc.state = 'missing';
          doc.lastGood = doc.unresolved.lastGood;
          doc.serverView = doc.unresolved.server;
          this.log(`  resolved: doc ${doc.id} ${doc.path} kept (file missing, edits pending)`);
        } else {
          doc.state = 'trash';
          doc.trashFile = false;
          doc.tokens = doc.unresolved.server;
          await this.orphanClients(doc);
          this.log(`  resolved: doc ${doc.id} ${doc.path} trashed`);
        }
        doc.broken = null;
        doc.unresolved = null;
      } else if (doc.unresolved?.kind === 'mv') {
        const info = tree.docs.find((candidate) => candidate.id === doc.id);
        if (info?.path === doc.path) {
          this.log(`  resolved: doc ${doc.id} followed to ${doc.path}`);
        } else {
          if (doc.unresolved.follow) this.violations.push(`move on disk not followed: doc ${doc.id} ${doc.unresolved.from} → ${doc.path}`);
          // Not followed (the moved bytes differ from what the server knew, e.g. a write right
          // before the move, or an unparseable file across a restart): the old document is
          // trashed or kept with its pending edits, the moved file is a new document (D32, D34).
          const raw = this.readFile(doc.path) ?? '';
          const moved = this.newDoc(doc.path, null, new Map(tokensIn(raw).map((token) => [token, doc.tokens.get(token) ?? 'para'] as const)));
          moved.broken = doc.broken;
          doc.path = doc.unresolved.from;
          if (info) {
            doc.state = 'missing';
            doc.lastGood = doc.broken ? raw.replace(doc.broken, '') : raw;
            doc.serverView = doc.unresolved.server;
          } else {
            doc.state = 'trash';
            doc.trashFile = false;
            doc.tokens = doc.unresolved.server;
            await this.orphanClients(doc);
          }
          doc.broken = null;
          this.log(`  resolved: doc ${doc.id} not followed to ${moved.path}; old document ${info ? 'kept (edits pending)' : 'trashed'}`);
        }
        doc.unresolved = null;
      }
    }
    for (const doc of this.docs) {
      if (doc.state !== 'live' || doc.broken || doc.id !== null) continue;
      const info = tree.docs.find((candidate) => candidate.path === doc.path);
      if (info) {
        doc.id = info.id;
        // Its history so far (e.g. links rewritten by an earlier rename) predates its tracking.
        const revisions = this.server.docs.listRevisions({ docId: info.id, limit: 500 }).revisions;
        this.checkedRevs.set(info.id, { maxId: Math.max(0, ...revisions.map((rev) => rev.id)), at: revisions.reduce((max, rev) => (rev.updatedAt > max ? rev.updatedAt : max), '') });
      } else this.violations.push(`file ${doc.path} is not a document`);
    }
  }

  /**
   * The document's expected tokens as the server holds them when its file `raw` disappears:
   * Claude's writes the server has not read yet are not part of it (tokens it added are gone,
   * tokens it deleted are still there).
   */
  private serverAdjusted(doc: MDoc, raw: string): Map<string, Place> {
    const out = new Map(doc.tokens);
    const row = doc.id === null ? undefined : this.server.docs.getDoc(doc.id);
    if (!row) return out;
    const known = tokenPlaces(row.content);
    const onDisk = new Set(tokensIn(raw));
    for (const token of onDisk) if (!known.has(token) && this.authors.get(token) === 'claude') out.delete(token);
    for (const [token, places] of known) if (!onDisk.has(token) && doc.deleted.has(token)) out.set(token, places[0]);
    return out;
  }

  /** Whether `raw` is the content the server last synced for the document (a move of it must be followed). */
  private serverKnows(id: number, raw: string): boolean {
    const row = this.server.docs.getDoc(id);
    if (!row || row.deleted_at) return false;
    const brokenHash = (this.server.docs as unknown as { brokenHashes: Map<number, string> }).brokenHashes.get(id);
    const hash = createHash('sha256').update(raw, 'utf8').digest('hex');
    if (row.file_hash === hash || brokenHash === hash) return true;
    try {
      return canonicalize(raw) === row.content && row.pending_rev === null;
    } catch {
      return false;
    }
  }

  private conflictTaint(): void {
    for (const conflicts of this.conflictSink.splice(0)) {
      for (const conflict of conflicts) {
        this.stats.conflicts++;
        const tokens = new Set(tokensIn(`${conflict.base}\n${conflict.ours}\n${conflict.theirs}`));
        for (const token of tokens) this.tainted.add(token);
        this.log(`  conflict: ${[...tokens].join(' ') || 'no tokens'}`);
      }
    }
  }

  /** Token invariants for one text: expected tokens exactly once, nothing else from the run. */
  private checkTokens(where: string, doc: MDoc, text: string): void {
    for (let n = 1; n <= this.tokenCounter; n++) {
      const token = `qx${String(n).padStart(5, '0')}q`;
      const count = countToken(text, token);
      const tainted = this.tainted.has(token);
      if (doc.tokens.has(token)) {
        if (count === 0) this.violations.push(`lost: ${token} (${this.authors.get(token)}) missing in ${where}`);
        else if (count > 1 && !tainted) this.violations.push(`duplicated: ${token} ${count}× in ${where}`);
      } else if (count > 0 && !tainted) {
        this.violations.push(`${doc.deleted.has(token) ? 'resurrected' : 'unexpected'}: ${token} (${this.authors.get(token)}) in ${where}`);
      }
    }
  }

  private async checkpoint(label: string, viewPhase: boolean): Promise<void> {
    await this.quiesce();
    this.conflictTaint();
    await this.resolve();
    this.stats.checkpoints++;
    this.log(`${label}`);
    const tree = await this.tree();
    for (const doc of this.docs) {
      if (doc.unresolved) continue;
      if (doc.state === 'trash' || doc.state === 'missing') {
        if (doc.id === null) continue;
        const md = (await this.api<MarkdownResponse>('GET', `/api/docs/${doc.id}/markdown`)).body.markdown;
        const count = this.violations.length;
        this.checkTokens(`${doc.state} doc ${doc.id} (${doc.path})`, { ...doc, tokens: doc.serverView ?? doc.tokens }, md);
        if (this.violations.length > count) this.historyNote(doc.id);
        if (doc.state === 'missing' && !tree.docs.some((info) => info.id === doc.id && info.error)) this.violations.push(`doc ${doc.id} ${doc.path}: expected listed with an error`);
        continue;
      }
      if (doc.broken || doc.id === null) continue;
      await this.checkLiveDoc(doc, tree);
    }
    await this.checkHistory();
    if (this.violations.length) throw this.failure();
    if (viewPhase) await this.viewPhase();
  }

  private async checkLiveDoc(doc: MDoc, tree: TreeResponse): Promise<void> {
    const where = `doc ${doc.id} ${doc.path}`;
    const raw = this.readFile(doc.path);
    if (raw === null) {
      this.violations.push(`${where}: file missing`);
      return;
    }
    const info = tree.docs.find((candidate) => candidate.id === doc.id);
    if (!info || info.path !== doc.path) {
      this.violations.push(`${where}: server has ${info ? info.path : 'no such document'}`);
      return;
    }
    if (info.error) this.violations.push(`${where}: unavailable (${info.error})`);
    let canonical: string;
    try {
      canonical = canonicalize(raw);
    } catch (error) {
      this.violations.push(`${where}: file does not parse (${String(error)})`);
      return;
    }
    const count = this.violations.length;
    this.checkTokens(where, doc, canonical);
    if (this.violations.length > count) this.historyNote(doc.id!);
    const places = tokenPlaces(canonical);
    for (const [token, place] of doc.tokens) {
      if (place === 'para' || this.tainted.has(token)) continue;
      const found = places.get(token) ?? [];
      if (found.length && !found.every((at) => at === place)) this.violations.push(`structure: ${token} expected in a ${place}, found in ${found.join(', ')} (${where})`);
    }
    const served = (await this.api<MarkdownResponse>('GET', `/api/docs/${doc.id}/markdown`)).body.markdown;
    if (served !== canonical) this.violations.push(`${where}: GET markdown differs from the file\n--- file\n${canonical}--- server\n${served}`);
    const head = this.server.docs.headRevision(doc.id!);
    if (head?.content !== canonical) this.violations.push(`${where}: head revision ${head?.id} (${head?.author} ${head?.kind}) differs from the file\n--- file\n${canonical}--- head\n${head?.content}`);
    for (const client of this.online().filter((candidate) => candidate.docId === doc.id)) {
      let md = yDocToMarkdown(client.ydoc);
      const deadline = Date.now() + 2000;
      while (md !== canonical && Date.now() < deadline) {
        await sleep(20);
        md = yDocToMarkdown(client.ydoc);
      }
      if (md !== canonical) this.violations.push(`${where}: client c${client.cid} differs from the file\n--- file\n${canonical}--- client\n${md}`);
    }
  }

  /** Adds the document's history (author, kind, tokens) to the violations, for diagnosis. */
  private historyNote(id: number): void {
    const revisions = this.server.docs.listRevisions({ docId: id, limit: 500 }).revisions;
    const lines = revisions.reverse().map((rev) => `    rev ${rev.id} ${rev.author} ${rev.kind}${rev.conflicts ? ` (${rev.conflicts} conflicts)` : ''}: ${tokensIn(this.server.docs.getRevision(rev.id)?.content ?? '').join(' ')}`);
    this.violations.push(`history of doc ${id}:\n${lines.join('\n')}`);
  }

  /** No `user` revision without a user action on the document (or a rename, which relinks others). */
  private async checkHistory(): Promise<void> {
    const ids = new Set(this.docs.map((doc) => doc.id).filter((id): id is number => id !== null));
    for (const id of ids) {
      const revisions = this.server.docs.listRevisions({ docId: id, limit: 500 }).revisions;
      const last = this.checkedRevs.get(id) ?? { maxId: 0, at: '' };
      const fresh = revisions.filter((rev) => rev.id > last.maxId || rev.updatedAt > last.at);
      const userRevs = fresh.filter((rev) => rev.author === 'user');
      if (userRevs.length && !this.userActs.get(id) && !this.globalUserActs) {
        this.violations.push(`doc ${id}: user revision(s) ${userRevs.map((rev) => `${rev.id} ${rev.kind}`).join(', ')} without a user action`);
      }
      this.checkedRevs.set(id, { maxId: Math.max(last.maxId, ...revisions.map((rev) => rev.id)), at: revisions.reduce((max, rev) => (rev.updatedAt > max ? rev.updatedAt : max), last.at) });
    }
    this.userActs.clear();
    this.globalUserActs = 0;
  }

  /** Opening and viewing never writes: files and revision counts stay as they are. */
  private async viewPhase(): Promise<void> {
    const docs = this.readyDocs().filter((doc) => this.readFile(doc.path) !== null);
    const before = new Map(docs.map((doc) => [doc.id!, { mtime: fs.statSync(this.abs(doc.path)).mtimeMs, raw: this.readFile(doc.path), revs: this.server.docs.listRevisions({ docId: doc.id!, limit: 500 }).revisions.length }]));
    const viewers: Client[] = [];
    for (const doc of docs.slice(0, 4)) {
      const viewer: Client = { cid: ++this.clientCounter, docId: doc.id!, ydoc: new Y.Doc(), provider: null, socket: null, offlineAdds: new Map(), offlineDirty: false };
      if (await this.attach(viewer)) viewers.push(viewer);
      await this.api('GET', `/api/docs/${doc.id}/markdown`);
    }
    const closed = docs.find((doc) => !this.clients.some((client) => client.docId === doc.id) && !viewers.some((viewer) => viewer.docId === doc.id));
    if (closed) {
      const quote = [...closed.tokens.keys()].find((token) => countToken(this.readFile(closed.path) ?? '', token) === 1);
      if (quote) await this.api('POST', '/api/claude/ask', { path: closed.path, quote, body: 'view phase' }, true);
    }
    await this.api('GET', '/api/claude/inbox', undefined, true);
    for (const viewer of viewers) this.dropProvider(viewer);
    await this.quiesce();
    for (const doc of docs) {
      const was = before.get(doc.id!)!;
      const raw = this.readFile(doc.path);
      const revs = this.server.docs.listRevisions({ docId: doc.id!, limit: 500 }).revisions.length;
      if (raw !== was.raw || fs.statSync(this.abs(doc.path)).mtimeMs !== was.mtime) this.violations.push(`view phase: ${doc.path} was written`);
      if (revs !== was.revs) this.violations.push(`view phase: doc ${doc.id} got ${revs - was.revs} revision(s)`);
    }
    this.log(`  view phase: ${viewers.length} viewer(s)${closed ? `, ask on ${closed.path}` : ''}`);
    if (this.violations.length) throw this.failure();
  }

  // ------------------------------------------------------------ end of run

  private async finish(): Promise<void> {
    await this.quiesce();
    await this.resolve();
    for (const doc of this.docs) {
      if (doc.state === 'live' && doc.broken && !doc.unresolved) this.log(`final: ${this.claudeRestore(doc)}`);
      if (doc.state === 'missing' && doc.lastGood !== null) {
        this.writeFile(doc.path, doc.lastGood);
        doc.serverView = null;
        doc.state = 'live';
        doc.lastGood = null;
        this.log(`final: claude writes ${doc.path} back`);
      }
    }
    await this.quiesce();
    await this.resolve();
    for (const doc of this.docs) if (doc.state === 'live' && doc.broken) this.log(`final: ${this.claudeRestore(doc)}`);
    for (const client of this.clients) {
      if (client.provider) continue;
      const doc = this.docById(client.docId);
      if (!doc || doc.state !== 'live') continue;
      const outcome = await this.reconnect(client, 2500);
      if (outcome) this.log(`final: reconnect c${client.cid} doc ${client.docId}: ${outcome}`);
      else this.violations.push(`final: c${client.cid} cannot reconnect to doc ${client.docId}`);
    }
    await this.checkpoint('final checkpoint', true);
    this.log(`final: ${await this.restart(true)}`);
    await this.checkpoint('after final restart', false);
  }
}
