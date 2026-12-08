import { useCallback, useEffect, useState } from 'react';
import type { RevisionInfo } from '../../shared/api.ts';
import { announceJump } from '../editor/scrollHold.ts';
import { api } from '../lib/api.ts';
import { onEventsReconnect, subscribeEvents, useUiEvents } from '../lib/events.ts';
import { docUrl } from '../lib/router.ts';
import { shortTime } from './format.ts';

// ---------- revision content cache ----------

const contentCache = new Map<number, Promise<string>>();
let cacheSubscribed = false;

function ensureCacheSubscription() {
  if (cacheSubscribed) return;
  cacheSubscribed = true;
  // Open user revisions grow while the user types (coalescing); drop them when they change.
  subscribeEvents((event) => {
    if (event.type === 'revision') contentCache.delete(event.revision.id);
  });
  onEventsReconnect(() => contentCache.clear());
}

/** Canonical Markdown after a revision, cached per revision id. */
export function revisionMarkdown(docId: number, revId: number): Promise<string> {
  ensureCacheSubscription();
  let promise = contentCache.get(revId);
  if (!promise) {
    promise = api.markdown(docId, revId).then((response) => response.markdown);
    promise.catch(() => contentCache.delete(revId));
    contentCache.set(revId, promise);
  }
  return promise;
}

// ---------- label of a revision kind ----------

const timeCache = new Map<number, Promise<string | null>>();

/** Timestamp of a revision (cached); null if it cannot be loaded. */
function revisionTime(revId: number): Promise<string | null> {
  let promise = timeCache.get(revId);
  if (!promise) {
    promise = api.revision(revId).then(
      (detail) => detail.updatedAt,
      () => null,
    );
    timeCache.set(revId, promise);
  }
  return promise;
}

/** "Stand vom <time> wiederhergestellt" for a `revert` revision; `known` avoids a request when the target is listed. */
export function useRevertText(revision: RevisionInfo, known?: RevisionInfo[]): string | null {
  const target = revision.kind === 'revert' ? revision.revertedTo : undefined;
  const listed = target === undefined ? undefined : known?.find((item) => item.id === target)?.updatedAt;
  const [loaded, setLoaded] = useState<string | null>(null);
  useEffect(() => {
    setLoaded(null);
    if (target === undefined || listed) return;
    let cancelled = false;
    void revisionTime(target).then((time) => {
      if (!cancelled) setLoaded(time);
    });
    return () => {
      cancelled = true;
    };
  }, [target, listed]);
  if (revision.kind !== 'revert') return null;
  const time = listed ?? loaded;
  if (!time) return 'Früheren Stand wiederhergestellt';
  const text = shortTime(time);
  const when = text.startsWith('gestern') ? `von ${text}` : /^\d\d:\d\d$/.test(text) ? `von heute, ${text}` : `vom ${text}`;
  return `Stand ${when} wiederhergestellt`;
}

// ---------- revision list of one document ----------

export interface DocRevisionsState {
  revisions: RevisionInfo[];
  loading: boolean;
  error: boolean;
  hasMore: boolean;
  loadMore: () => void;
}

function upsert(list: RevisionInfo[], revision: RevisionInfo): RevisionInfo[] {
  const index = list.findIndex((item) => item.id === revision.id);
  if (index !== -1) return list.map((item, i) => (i === index ? revision : item));
  return [revision, ...list].sort((a, b) => b.id - a.id);
}

/** Revisions of a document, newest first; kept current through `revision` events. */
export function useDocRevisions(docId: number | null, pageSize = 100): DocRevisionsState {
  const [revisions, setRevisions] = useState<RevisionInfo[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    setRevisions([]);
    setNextBefore(null);
    setError(false);
    if (docId === null) return;
    let cancelled = false;
    setLoading(true);
    api.docRevisions(docId, null, pageSize).then(
      (response) => {
        if (cancelled) return;
        setRevisions(response.revisions);
        setNextBefore(response.nextBefore);
        setLoading(false);
      },
      () => {
        if (cancelled) return;
        setError(true);
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [docId, pageSize, generation]);

  useEffect(() => onEventsReconnect(() => setGeneration((value) => value + 1)), []);

  useUiEvents((event) => {
    if (event.type === 'revision' && event.revision.docId === docId) setRevisions((list) => upsert(list, event.revision));
  });

  const loadMore = useCallback(() => {
    if (docId === null || nextBefore === null) return;
    setLoading(true);
    api.docRevisions(docId, nextBefore, pageSize).then(
      (response) => {
        setRevisions((list) => [...list, ...response.revisions.filter((item) => !list.some((existing) => existing.id === item.id))]);
        setNextBefore(response.nextBefore);
        setLoading(false);
      },
      () => setLoading(false),
    );
  }, [docId, nextBefore, pageSize]);

  return { revisions, loading, error, hasMore: nextBefore !== null, loadMore };
}

// ---------- reveal requests (open a document and show a place) ----------

/** What to show once the document is open: blocks with these texts, or a search hit. */
export type RevealRequest =
  | { docId: number; kind: 'texts'; texts: string[]; fallbackText?: string | null }
  | { docId: number; kind: 'search'; query: string; line: number };

let pendingReveal: RevealRequest | null = null;
const revealListeners = new Set<() => void>();

export function requestReveal(request: RevealRequest): void {
  pendingReveal = request;
  announceJump(request.docId);
  for (const listener of revealListeners) listener();
}

/** Returns and clears the pending request for `docId`. */
export function takeReveal(docId: number): RevealRequest | null {
  if (!pendingReveal || pendingReveal.docId !== docId) return null;
  const request = pendingReveal;
  pendingReveal = null;
  return request;
}

export function onRevealRequest(listener: () => void): () => void {
  revealListeners.add(listener);
  return () => revealListeners.delete(listener);
}

// ---------- URLs ----------

/**
 * URL that opens a thread: `/d/<path>?thread=<id>` (project-level threads: `/?thread=<id>`).
 * The document view (Threads tab) focuses the thread.
 */
export function threadUrl(path: string | null, threadId: number): string {
  return path ? `${docUrl(path)}?thread=${threadId}` : `/?thread=${threadId}`;
}

/** Diff view of a revision inside the document view: `/d/<path>?rev=<id>[&compare=current]`. */
export function revisionUrl(path: string, revId: number, compare: 'previous' | 'current' = 'previous'): string {
  return `${docUrl(path)}?rev=${revId}${compare === 'current' ? '&compare=current' : ''}`;
}
