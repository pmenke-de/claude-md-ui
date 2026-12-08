import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { UiEvent } from '../../shared/api.ts';

export type EventStreamState = 'connecting' | 'open';

type Listener = (event: UiEvent) => void;

const listeners = new Set<Listener>();
const reconnectListeners = new Set<() => void>();
const stateListeners = new Set<() => void>();
let source: EventSource | null = null;
let state: EventStreamState = 'connecting';
let hadError = false;

function setState(next: EventStreamState) {
  if (state === next) return;
  state = next;
  for (const listener of stateListeners) listener();
}

/**
 * The single SSE connection to `/api/events`. Each message's data is one {@link UiEvent}.
 * EventSource reconnects by itself; after a reconnect, reconnect listeners run so that
 * state missed in between can be re-fetched.
 */
function ensureSource() {
  if (source) return;
  const current = new EventSource('/api/events');
  source = current;
  current.onopen = () => {
    setState('open');
    if (hadError) {
      hadError = false;
      for (const listener of reconnectListeners) listener();
    }
  };
  current.onerror = () => {
    hadError = true;
    setState('connecting');
    // The browser retries network errors itself; after an HTTP error (e.g. a proxy answering while the
    // server is down) the connection stays closed, so it is re-created here.
    if (current.readyState === EventSource.CLOSED) {
      current.close();
      source = null;
      window.setTimeout(ensureSource, 2000);
    }
  };
  current.onmessage = (message) => {
    let event: UiEvent;
    try {
      event = JSON.parse(message.data as string) as UiEvent;
    } catch {
      return;
    }
    for (const listener of listeners) listener(event);
  };
}

export function subscribeEvents(listener: Listener): () => void {
  ensureSource();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function onEventsReconnect(listener: () => void): () => void {
  reconnectListeners.add(listener);
  return () => reconnectListeners.delete(listener);
}

/** Calls `handler` for every UI event (latest handler, stable subscription). */
export function useUiEvents(handler: Listener): void {
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => subscribeEvents((event) => ref.current(event)), []);
}

export function useEventStreamState(): EventStreamState {
  return useSyncExternalStore(
    (onChange) => {
      stateListeners.add(onChange);
      return () => stateListeners.delete(onChange);
    },
    () => state,
  );
}
