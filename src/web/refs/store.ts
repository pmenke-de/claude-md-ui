import type { Node as PmNode } from '@tiptap/pm/model';
import type { DocInfo } from '../../shared/api.ts';
import { type DefinitionRef, DefinitionIndex, type DocScan, resolveFileMention, scanDocument } from '../../shared/refs.ts';
import { loadParsedDoc } from '../links/docCache.ts';
import { pathsCaseInsensitive } from '../links/paths.ts';
import { type OpenTask, scanOpenTasks } from '../tasks/scan.ts';

export interface IndexedEntry {
  docId: number;
  path: string;
  scan: DocScan;
}

/** Unchecked task items of one document (see {@link RefStore.openTasks}). */
export interface DocTasks {
  docId: number;
  path: string;
  tasks: OpenTask[];
}

export interface ResolvedDefinition extends DefinitionRef {
  docId: number;
}

interface LiveEntry {
  path: string;
  scan: DocScan;
  getDoc: () => PmNode;
}

export interface RefStats {
  /** Time from the first tree sync until every document was scanned, ms. */
  firstBuildMs: number | null;
  docsScanned: number;
  /** Sum and maximum of single scan slices (idle callbacks), ms. */
  scanMs: number;
  maxSliceMs: number;
  lastLiveScanMs: number;
}

type IdleDeadline = { timeRemaining: () => number };
const requestIdle: (callback: (deadline: IdleDeadline) => void) => void =
  typeof window !== 'undefined' && 'requestIdleCallback' in window
    ? (callback) => window.requestIdleCallback(callback, { timeout: 400 })
    : (callback) => setTimeout(() => callback({ timeRemaining: () => 8 }), 16);

const FETCH_CONCURRENCY = 4;
const EMIT_INTERVAL = 150;

/**
 * Project-wide index of identifier definitions and reference candidates. Built lazily from
 * all documents (fetched and parsed through the document cache, scanned in idle time),
 * refreshed per document when its `updatedAt` changes; the open document is fed from the
 * live editor state instead.
 */
class RefStore {
  private docs: DocInfo[] = [];
  private docsById = new Map<number, DocInfo>();
  private paths = new Set<string>();
  private entries = new Map<number, IndexedEntry & { version: string; tasks: OpenTask[] }>();
  private liveTasks = new WeakMap<PmNode, OpenTask[]>();
  private live = new Map<number, LiveEntry>();
  private listeners = new Set<() => void>();
  private treeKey = '';
  private fetchQueue: DocInfo[] = [];
  private inFlight = 0;
  private scanQueue: Array<{ info: DocInfo; doc: PmNode }> = [];
  private scanScheduled = false;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private buildStarted: number | null = null;
  private derived: { version: number; index: DefinitionIndex; entries: IndexedEntry[]; definedKey: string } | null = null;
  /** Changes on every update. */
  version = 0;
  /** Changes only when the set of defined identifiers or the document list changes. */
  defsVersion = 0;
  stats: RefStats = { firstBuildMs: null, docsScanned: 0, scanMs: 0, maxSliceMs: 0, lastLiveScanMs: 0 };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;
  getDefsVersion = (): number => this.defsVersion;

  /** Feeds the current tree; schedules (re)scans of new and changed documents. Cheap when nothing changed. */
  syncTree(docs: DocInfo[]): void {
    const key = docs.map((doc) => `${doc.id}@${doc.updatedAt}@${doc.path}`).join('\n');
    if (key === this.treeKey) return;
    this.treeKey = key;
    this.docs = docs;
    this.docsById = new Map(docs.map((doc) => [doc.id, doc]));
    this.paths = new Set(docs.map((doc) => doc.path));
    for (const [id, entry] of this.entries) {
      const info = this.docsById.get(id);
      if (!info) this.entries.delete(id);
      else entry.path = info.path;
    }
    for (const [id, entry] of this.live) {
      const info = this.docsById.get(id);
      if (info) entry.path = info.path;
    }
    const queued = new Set(this.fetchQueue.map((doc) => doc.id));
    for (const info of docs) {
      const entry = this.entries.get(info.id);
      if (entry?.version === info.updatedAt || queued.has(info.id)) continue;
      this.fetchQueue.push(info);
    }
    if (this.buildStarted === null && this.fetchQueue.length) this.buildStarted = performance.now();
    this.changed(true);
    this.pump();
  }

  private pump(): void {
    while (this.inFlight < FETCH_CONCURRENCY && this.fetchQueue.length) {
      const info = this.fetchQueue.shift()!;
      const current = this.docsById.get(info.id);
      if (!current || current.updatedAt !== info.updatedAt) continue;
      this.inFlight++;
      loadParsedDoc(info)
        .then(
          (parsed) => {
            this.scanQueue.push({ info, doc: parsed.doc });
            this.scheduleScan();
          },
          () => {
            // Unreadable documents simply contribute nothing.
            this.entries.set(info.id, { docId: info.id, path: info.path, version: info.updatedAt, scan: { definitions: [], mentions: [] }, tasks: [] });
          },
        )
        .finally(() => {
          this.inFlight--;
          this.pump();
          this.checkBuildDone();
        });
    }
  }

  private scheduleScan(): void {
    if (this.scanScheduled) return;
    this.scanScheduled = true;
    requestIdle((deadline) => {
      this.scanScheduled = false;
      const sliceStart = performance.now();
      let any = false;
      while (this.scanQueue.length && (!any || deadline.timeRemaining() > 4)) {
        const { info, doc } = this.scanQueue.shift()!;
        any = true;
        const current = this.docsById.get(info.id);
        if (!current || current.updatedAt !== info.updatedAt) continue;
        this.entries.set(info.id, { docId: info.id, path: current.path, version: info.updatedAt, scan: scanDocument(doc), tasks: scanOpenTasks(doc) });
        this.stats.docsScanned++;
      }
      const slice = performance.now() - sliceStart;
      this.stats.scanMs += slice;
      this.stats.maxSliceMs = Math.max(this.stats.maxSliceMs, slice);
      if (this.scanQueue.length) this.scheduleScan();
      this.changed(false);
      this.checkBuildDone();
    });
  }

  private checkBuildDone(): void {
    if (this.buildStarted === null || this.inFlight || this.fetchQueue.length || this.scanQueue.length || this.scanScheduled) return;
    if (this.stats.firstBuildMs === null) this.stats.firstBuildMs = Math.round(performance.now() - this.buildStarted);
    this.buildStarted = null;
    this.changed(true);
  }

  /** Index of the open document from the editor (replaces the server version while set). */
  setLive(docId: number, path: string, scan: DocScan, getDoc: () => PmNode): void {
    this.live.set(docId, { path, scan, getDoc });
    this.changed(false);
  }

  clearLive(docId: number): void {
    if (this.live.delete(docId)) this.changed(false);
  }

  /** Live ProseMirror document of an open document, if any. */
  liveDoc(docId: number): PmNode | null {
    return this.live.get(docId)?.getDoc() ?? null;
  }

  private changed(immediate: boolean): void {
    if (immediate) {
      if (this.emitTimer !== null) clearTimeout(this.emitTimer);
      this.emitTimer = null;
      this.emit();
      return;
    }
    if (this.emitTimer !== null) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emit();
    }, EMIT_INTERVAL);
  }

  private emit(): void {
    const before = this.derived?.definedKey;
    this.version++;
    const after = this.compute().definedKey;
    if (before !== after) this.defsVersion++;
    for (const listener of this.listeners) listener();
  }

  private compute() {
    if (this.derived && this.derived.version === this.version) return this.derived;
    const entries: IndexedEntry[] = [];
    for (const info of this.docs) {
      const live = this.live.get(info.id);
      if (live) entries.push({ docId: info.id, path: info.path, scan: live.scan });
      else {
        const entry = this.entries.get(info.id);
        if (entry) entries.push({ docId: entry.docId, path: info.path, scan: entry.scan });
      }
    }
    const index = new DefinitionIndex(entries);
    const definedKey = [...index.byId.keys()].sort().join(' ') + '\n' + [...this.paths].join('\n');
    this.derived = { version: this.version, index, entries, definedKey };
    return this.derived;
  }

  /**
   * Unchecked task items per document, in tree order (documents without open tasks left out);
   * the open document's come from the live editor state.
   */
  openTasks(): DocTasks[] {
    const out: DocTasks[] = [];
    for (const info of this.docs) {
      const live = this.live.get(info.id);
      let tasks: OpenTask[] | undefined;
      if (live) {
        const doc = live.getDoc();
        tasks = this.liveTasks.get(doc);
        if (!tasks) {
          tasks = scanOpenTasks(doc);
          this.liveTasks.set(doc, tasks);
        }
      } else tasks = this.entries.get(info.id)?.tasks;
      if (tasks?.length) out.push({ docId: info.id, path: info.path, tasks });
    }
    return out;
  }

  /** Indexed documents (live scans for open documents). */
  allEntries(): IndexedEntry[] {
    return this.compute().entries;
  }

  entry(docId: number): IndexedEntry | null {
    return this.compute().entries.find((entry) => entry.docId === docId) ?? null;
  }

  isDefined(id: string): boolean {
    return this.compute().index.has(id);
  }

  /** Definitions of `id`, preferred first (see {@link DefinitionIndex.lookup}). */
  definitions(id: string, currentPath: string | null): ResolvedDefinition[] {
    const byPath = new Map(this.docs.map((doc) => [doc.path, doc.id]));
    return this.compute()
      .index.lookup(id, currentPath)
      .flatMap((ref) => {
        const docId = byPath.get(ref.path);
        return docId === undefined ? [] : [{ ...ref, docId }];
      });
  }

  doc(docId: number): DocInfo | null {
    return this.docsById.get(docId) ?? null;
  }

  docByPath(path: string): DocInfo | null {
    return this.docs.find((doc) => doc.path === path) ?? null;
  }

  /** Document a file-name mention resolves to, seen from `fromPath`. */
  resolveFile(mention: string, fromPath: string): DocInfo | null {
    const path = resolveFileMention(mention, fromPath, this.paths, { caseInsensitive: pathsCaseInsensitive() });
    return path === null ? null : this.docByPath(path);
  }

  /** True while documents are still being fetched or scanned. */
  get building(): boolean {
    return this.inFlight > 0 || this.fetchQueue.length > 0 || this.scanQueue.length > 0;
  }
}

export const refStore = new RefStore();

if (import.meta.env.DEV && typeof window !== 'undefined') (window as unknown as { __cmuRefs?: RefStore }).__cmuRefs = refStore;
