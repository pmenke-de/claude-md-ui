import type { Node as PmNode } from '@tiptap/pm/model';
import { type EditorState, Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import type { Anchor } from '../../shared/api.ts';
import { reanchor, resolveAnchor } from './anchor.ts';
import { panelStore, pendingStore, type ResolvedRange, resolvedStore, threadsStore } from './store.ts';

export const threadHighlightKey = new PluginKey<DecorationSet>('threadHighlights');

/** Pseudo thread id of the range a new thread is being written for. */
const PENDING_ID = -1;

export interface ThreadHighlightOptions {
  docId: number;
  /** A highlight was clicked. */
  onClickThread: (threadId: number) => void;
  /** An anchor was found only through its quote; store fresh relative positions. */
  onReanchor: (threadId: number, anchor: Anchor) => void;
}

interface Flash {
  threadId: number;
  until: number;
}

function sameRanges(a: ReadonlyMap<number, ResolvedRange | null>, b: ReadonlyMap<number, ResolvedRange | null>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, range] of a) {
    if (!b.has(id)) return false;
    const other = b.get(id);
    if (range === null || other === null || other === undefined) {
      if (range !== other) return false;
    } else if (range.from !== other.from || range.to !== other.to) return false;
  }
  return true;
}

function buildDecorations(doc: PmNode, items: { id: number; range: ResolvedRange; className: string }[]): DecorationSet {
  // Larger ranges first, so smaller (nested) highlights render inside them and win clicks.
  const sorted = [...items].sort((a, b) => b.range.to - b.range.from - (a.range.to - a.range.from));
  return DecorationSet.create(
    doc,
    sorted.map((item) =>
      Decoration.inline(item.range.from, item.range.to, { class: item.className, 'data-thread-id': String(item.id) }, { threadId: item.id }),
    ),
  );
}

/**
 * Highlights anchored threads of the open document as inline decorations (nothing is written
 * into the document). Anchors are resolved after every document change and whenever threads,
 * the active thread or the pending anchor change; the result is published to `resolvedStore`
 * for the sidebar (order, orphaned state).
 */
export function createThreadHighlightPlugin(options: ThreadHighlightOptions): Plugin<DecorationSet> {
  const { docId } = options;
  return new Plugin<DecorationSet>({
    key: threadHighlightKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, value) {
        const next = tr.getMeta(threadHighlightKey) as DecorationSet | undefined;
        return next ?? value.map(tr.mapping, tr.doc);
      },
    },
    props: {
      decorations: (state) => threadHighlightKey.getState(state),
      handleDOMEvents: {
        click(_view, event) {
          if (event.button !== 0 || !window.getSelection()?.isCollapsed) return false;
          const target = (event.target as Element | null)?.closest?.('[data-thread-id]');
          const id = Number(target?.getAttribute('data-thread-id'));
          if (id > 0) options.onClickThread(id);
          return false;
        },
      },
    },
    view(view: EditorView) {
      let timer: number | null = null;
      let retries = 0;
      let flash: Flash | null = null;
      const reanchored = new Set<string>();
      const reanchorTimers = new Map<number, number>();

      const requestReanchor = (state: EditorState, threadId: number, anchor: Anchor, from: number, to: number) => {
        const key = `${threadId}:${JSON.stringify(anchor.relStart)}:${JSON.stringify(anchor.relEnd)}`;
        if (reanchored.has(key) || reanchorTimers.has(threadId)) return;
        const fresh = reanchor(state, from, to);
        if (!fresh) return;
        reanchored.add(key);
        reanchorTimers.set(
          threadId,
          window.setTimeout(() => {
            reanchorTimers.delete(threadId);
            if (view.isDestroyed) return;
            // Recompute against the latest document; the range may have moved meanwhile.
            const now = resolveAnchor(view.state, anchor);
            if (now.kind !== 'quote') return;
            const latest = reanchor(view.state, now.from, now.to);
            if (latest) options.onReanchor(threadId, latest);
          }, 800),
        );
      };

      const recompute = () => {
        timer = null;
        if (view.isDestroyed) return;
        const state = view.state;
        const { activeId } = panelStore.get();
        const ranges = new Map<number, ResolvedRange | null>();
        const items: { id: number; range: ResolvedRange; className: string }[] = [];
        let unknown = false;
        if (flash && flash.until < Date.now()) flash = null;

        for (const thread of threadsStore.get().byId.values()) {
          if (thread.docId !== docId || !thread.anchor) continue;
          const resolution = resolveAnchor(state, thread.anchor);
          if (resolution.kind === 'unknown') {
            unknown = true;
            continue;
          }
          if (resolution.kind === 'orphaned') {
            ranges.set(thread.id, null);
            continue;
          }
          const range = { from: resolution.from, to: resolution.to };
          ranges.set(thread.id, range);
          if (resolution.kind === 'quote') requestReanchor(state, thread.id, thread.anchor, range.from, range.to);
          const active = thread.id === activeId;
          if (thread.status !== 'open' && !active) continue;
          let className = 'thread-hl';
          if (active) className += ' is-active';
          if (thread.status !== 'open') className += ' is-resolved';
          if (thread.messages.some((message) => message.unread)) className += ' has-unread';
          if (flash?.threadId === thread.id) className += ' is-flashing';
          items.push({ id: thread.id, range, className });
        }

        const pending = pendingStore.get().get(docId);
        if (pending) {
          const resolution = resolveAnchor(state, pending);
          if (resolution.kind === 'exact' || resolution.kind === 'quote') {
            items.push({ id: PENDING_ID, range: { from: resolution.from, to: resolution.to }, className: 'thread-hl is-pending' });
          } else if (resolution.kind === 'unknown') unknown = true;
        }

        const previous = resolvedStore.get();
        if (previous.docId !== docId || !sameRanges(previous.ranges, ranges)) resolvedStore.set({ docId, ranges });
        view.dispatch(state.tr.setMeta(threadHighlightKey, buildDecorations(state.doc, items)).setMeta('addToHistory', false));

        if (unknown && retries < 50) {
          retries++;
          schedule(100);
        } else if (!unknown) retries = 0;
        if (flash) schedule(Math.max(0, flash.until - Date.now()) + 10);
      };

      const schedule = (delay = 0) => {
        if (timer !== null) window.clearTimeout(timer);
        timer = window.setTimeout(recompute, delay);
      };

      const unsubscribe = [threadsStore.subscribe(() => schedule()), panelStore.subscribe(() => schedule()), pendingStore.subscribe(() => schedule())];
      const flashListener = (event: Event) => {
        const detail = (event as CustomEvent<{ docId: number; threadId: number }>).detail;
        if (detail.docId !== docId) return;
        flash = { threadId: detail.threadId, until: Date.now() + 1600 };
        schedule();
      };
      window.addEventListener(FLASH_EVENT, flashListener);
      schedule();

      return {
        update(updated, previousState) {
          if (updated.state.doc !== previousState.doc) schedule(30);
        },
        destroy() {
          if (timer !== null) window.clearTimeout(timer);
          for (const pendingTimer of reanchorTimers.values()) window.clearTimeout(pendingTimer);
          unsubscribe.forEach((off) => off());
          window.removeEventListener(FLASH_EVENT, flashListener);
          if (resolvedStore.get().docId === docId) resolvedStore.set({ docId: null, ranges: new Map() });
        },
      };
    },
  });
}

const FLASH_EVENT = 'cmu:thread-flash';

/** Briefly emphasises a thread's highlight in the open document. */
export function flashThreadHighlight(docId: number, threadId: number): void {
  window.dispatchEvent(new CustomEvent(FLASH_EVENT, { detail: { docId, threadId } }));
}
