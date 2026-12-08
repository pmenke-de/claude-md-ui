import { useMemo, useSyncExternalStore } from 'react';
import type { Anchor, Thread } from '../../shared/api.ts';
import { api } from '../lib/api.ts';
import { onEventsReconnect, subscribeEvents } from '../lib/events.ts';
import { loadSetting, saveSetting } from '../lib/storage.ts';

/** Minimal observable value for module-level UI state shared across components and editor plugins. */
export class Store<T> {
  private value: T;
  private readonly listeners = new Set<() => void>();
  constructor(initial: T) {
    this.value = initial;
  }
  get = (): T => this.value;
  set(next: T | ((previous: T) => T)): void {
    const value = typeof next === 'function' ? (next as (previous: T) => T)(this.value) : next;
    if (Object.is(value, this.value)) return;
    this.value = value;
    for (const listener of this.listeners) listener();
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
}

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get);
}

// ---------- threads (all of them; a local project has few) ----------

export interface ThreadsSnapshot {
  loaded: boolean;
  byId: ReadonlyMap<number, Thread>;
}

export const threadsStore = new Store<ThreadsSnapshot>({ loaded: false, byId: new Map() });
const threadListeners = new Set<(thread: Thread, previous: Thread | undefined) => void>();
let started = false;

async function reload(): Promise<void> {
  try {
    const { threads } = await api.threads();
    threadsStore.set({ loaded: true, byId: new Map(threads.map((thread) => [thread.id, thread])) });
  } catch {
    // The app shows the server as unreachable; the next reconnect reloads.
  }
}

/** Loads all threads once and keeps them current through the UI event stream. */
export function startThreads(): void {
  if (started) return;
  started = true;
  subscribeEvents((event) => {
    if (event.type === 'thread') upsertThread(event.thread);
    else if (event.type === 'thread-deleted') {
      threadsStore.set((previous) => {
        if (!previous.byId.has(event.threadId)) return previous;
        const byId = new Map(previous.byId);
        byId.delete(event.threadId);
        return { ...previous, byId };
      });
    }
  });
  onEventsReconnect(() => void reload());
  void reload();
}

export function upsertThread(thread: Thread): void {
  const previous = threadsStore.get().byId.get(thread.id);
  threadsStore.set((snapshot) => {
    const byId = new Map(snapshot.byId);
    byId.set(thread.id, thread);
    return { ...snapshot, byId };
  });
  for (const listener of threadListeners) listener(thread, previous);
}

/** Called for every thread update (from the event stream or an API response) with the previous version. */
export function onThreadUpdate(listener: (thread: Thread, previous: Thread | undefined) => void): () => void {
  threadListeners.add(listener);
  return () => threadListeners.delete(listener);
}

export function useThreads(): ThreadsSnapshot {
  startThreads();
  return useStore(threadsStore);
}

export const unreadCount = (thread: Thread) => thread.messages.filter((message) => message.unread).length;
export const collectedCount = (thread: Thread) => thread.messages.filter((message) => message.collected).length;

/**
 * Open, or resolved with unread Claude messages (a reply that resolved the thread): such a
 * thread is listed and counted as open until the user has read it.
 */
export const needsAttention = (thread: Thread) => thread.status === 'open' || thread.messages.some((message) => message.unread);

/** Threads needing attention per document id (`null` = project threads). */
export function attentionCounts(threads: Iterable<Thread>): Map<number | null, number> {
  const counts = new Map<number | null, number>();
  for (const thread of threads) if (needsAttention(thread)) counts.set(thread.docId, (counts.get(thread.docId) ?? 0) + 1);
  return counts;
}

/**
 * Resolved threads whose unread replies the user has just read: still listed under "Offen"
 * so a thread does not vanish while it is being read. Lingering ends when the user turns to
 * something else (another thread, the document text), clicks the thread's "erledigt" chip,
 * or the list is shown anew (other scope, filter or document, or the Threads tab closed).
 */
export const lingeringStore = new Store<ReadonlySet<number>>(new Set());

export function addLingering(threadId: number): void {
  lingeringStore.set((previous) => (previous.has(threadId) ? previous : new Set(previous).add(threadId)));
}

/** Ends lingering for all threads except `keepId`; returns the ids that were released. */
export function releaseLingering(keepId: number | null = null): number[] {
  const released = [...lingeringStore.get()].filter((id) => id !== keepId);
  if (released.length) lingeringStore.set((previous) => new Set([...previous].filter((id) => id === keepId)));
  return released;
}

/** Ends lingering for one thread. */
export function dismissLingering(threadId: number): void {
  lingeringStore.set((previous) => (previous.has(threadId) ? new Set([...previous].filter((id) => id !== threadId)) : previous));
}

/** Ends lingering; with `keepFocused` except for the focused thread (it was just opened, e.g. from a toast). */
export function clearLingering(keepFocused = false): void {
  const activeId = keepFocused ? panelStore.get().activeId : null;
  lingeringStore.set((previous) => {
    if (!previous.size) return previous;
    return activeId !== null && previous.has(activeId) ? new Set([activeId]) : new Set();
  });
}

/** {@link attentionCounts} of all threads, recomputed when threads change. */
export function useAttentionCounts(): { loaded: boolean; counts: Map<number | null, number> } {
  const { loaded, byId } = useThreads();
  return useMemo(() => ({ loaded, counts: attentionCounts(byId.values()) }), [loaded, byId]);
}

// ---------- requests to the Threads tab ----------

/** Request to open the "new message about the whole document" composer (slash menu). */
export const composeRequestStore = new Store<{ docId: number } | null>(null);

/** Consumed (reset to null) by the Threads tab once it shows the composer. */
export function requestDocComposer(docId: number): void {
  composeRequestStore.set({ docId });
}

// ---------- panel state ----------

export type ThreadScope = 'doc' | 'project' | 'all';
export type ThreadFilter = 'open' | 'resolved' | 'all';

export interface PanelState {
  scope: ThreadScope;
  filter: ThreadFilter;
  /** The focused thread (stronger highlight, expanded in the sidebar). */
  activeId: number | null;
  /** Increases whenever a thread is focused, so the sidebar scrolls to it again. */
  focusSeq: number;
}

export const panelStore = new Store<PanelState>({
  scope: loadSetting<ThreadScope>('threads.scope', 'doc'),
  filter: loadSetting<ThreadFilter>('threads.filter', 'open'),
  activeId: null,
  focusSeq: 0,
});

export function setScope(scope: ThreadScope): void {
  saveSetting('threads.scope', scope);
  panelStore.set((state) => ({ ...state, scope }));
}

export function setFilter(filter: ThreadFilter): void {
  saveSetting('threads.filter', filter);
  panelStore.set((state) => ({ ...state, filter }));
}

export function setActiveThread(id: number | null): void {
  panelStore.set((state) => ({ ...state, activeId: id, focusSeq: state.focusSeq + 1 }));
}

// ---------- requests to the editor (handled by ThreadsEffects) ----------

/** Scroll the editor to a thread's text and flash it. */
export const revealStore = new Store<{ threadId: number; seq: number } | null>(null);

export function revealThread(threadId: number): void {
  revealStore.set((previous) => ({ threadId, seq: (previous?.seq ?? 0) + 1 }));
}

// ---------- anchors resolved in the open document (published by the highlight plugin) ----------

export interface ResolvedRange {
  from: number;
  to: number;
}

export interface ResolvedAnchors {
  docId: number | null;
  /** Range per anchored thread; null = orphaned. Threads not yet resolved are missing. */
  ranges: ReadonlyMap<number, ResolvedRange | null>;
}

export const resolvedStore = new Store<ResolvedAnchors>({ docId: null, ranges: new Map() });

// ---------- a new anchored thread being written, per document ----------

export const pendingStore = new Store<ReadonlyMap<number, Anchor>>(new Map());

export function setPendingAnchor(docId: number, anchor: Anchor | null): void {
  pendingStore.set((previous) => {
    const next = new Map(previous);
    if (anchor) next.set(docId, anchor);
    else next.delete(docId);
    return next;
  });
}

// ---------- drafts (localStorage, survive reloads and document switches) ----------

const DRAFT_PREFIX = 'cmu.draft.';

export function loadDraft(key: string): string {
  try {
    return localStorage.getItem(DRAFT_PREFIX + key) ?? '';
  } catch {
    return '';
  }
}

export function saveDraft(key: string, text: string): void {
  try {
    if (text.trim()) localStorage.setItem(DRAFT_PREFIX + key, text);
    else localStorage.removeItem(DRAFT_PREFIX + key);
  } catch {
    // Drafts are a convenience only.
  }
}
