import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { type DocScan, scanDocument } from '../../../shared/refs.ts';
import type { LinkEnv } from '../../links/env.ts';
import { locateReveal, onRefReveal, type RefReveal, takeRefReveal } from '../../refs/navigate.ts';
import { followRefElement, REF_SELECTOR } from '../../refs/resolve.ts';
import { refStore } from '../../refs/store.ts';
import { flashKey } from './flash.ts';
import { REFRESH_LINKS } from './linkPlugins.ts';

export const identifierRefsKey = new PluginKey<DecorationSet>('identifierRefs');

const SCAN_DELAY = 250;

/** Decorations for the mentions of a scan that resolve in the project index. */
function refDecorations(doc: PmNode, scan: DocScan, env: LinkEnv): DecorationSet {
  const decorations: Decoration[] = [];
  for (const mention of scan.mentions) {
    if (mention.to > doc.content.size) continue;
    if (mention.kind === 'id' && refStore.isDefined(mention.value)) {
      decorations.push(Decoration.inline(mention.from, mention.to, { class: 'ref-mark', 'data-ref-id': mention.value, 'data-ref-base': env.currentPath }));
    } else if (mention.kind === 'file') {
      const target = refStore.resolveFile(mention.value, env.currentPath);
      if (!target) continue;
      const attrs: Record<string, string> = { class: 'ref-mark ref-file', 'data-ref-file': target.path, 'data-ref-base': env.currentPath };
      if (mention.fragment) attrs['data-ref-fragment'] = mention.fragment;
      decorations.push(Decoration.inline(mention.from, mention.to, attrs));
    }
  }
  return DecorationSet.create(doc, decorations);
}

function flashNode(view: EditorView, pos: number) {
  const node = view.state.doc.nodeAt(pos);
  if (!node) return;
  const element = view.nodeDOM(pos);
  if (element instanceof HTMLElement) element.scrollIntoView({ behavior: 'smooth', block: 'center' });
  view.dispatch(view.state.tr.setMeta(flashKey, { pos }));
  window.setTimeout(() => {
    if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(flashKey, { clear: true }));
  }, 1700);
}

/**
 * Identifier references in the editor: scans the document (debounced), feeds the scan into
 * the project index as the live version of this document, marks resolvable mentions with
 * decorations (nothing is written into the document), follows them on Cmd/Ctrl+click and
 * serves reveal requests for definitions and referencing places.
 */
export function createIdentifierRefsPlugin(env: LinkEnv): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key: identifierRefsKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, value) {
        const next = tr.getMeta(identifierRefsKey) as DecorationSet | undefined;
        if (next) return next;
        return tr.docChanged ? value.map(tr.mapping, tr.doc) : value;
      },
    },
    props: {
      decorations: (state) => identifierRefsKey.getState(state),
      handleDOMEvents: {
        mousedown(view, event) {
          if (!(event.metaKey || event.ctrlKey) || event.button !== 0) return false;
          const element = event.target instanceof Element ? event.target.closest(REF_SELECTOR) : null;
          if (!element || !view.dom.contains(element)) return false;
          event.preventDefault();
          followRefElement(element);
          return true;
        },
      },
    },
    view(view) {
      const docId = env.currentDocId;
      let lastScan: DocScan | null = null;
      let decoratedWith = -1;
      let timer: number | null = null;
      let revealTimer: number | null = null;

      const redecorate = () => {
        if (view.isDestroyed || !lastScan) return;
        decoratedWith = refStore.defsVersion;
        view.dispatch(view.state.tr.setMeta(identifierRefsKey, refDecorations(view.state.doc, lastScan, env)).setMeta('addToHistory', false));
      };
      const rescan = () => {
        timer = null;
        if (view.isDestroyed) return;
        const started = performance.now();
        const doc = view.state.doc;
        lastScan = scanDocument(doc);
        refStore.stats.lastLiveScanMs = Math.round((performance.now() - started) * 10) / 10;
        refStore.setLive(docId, env.currentPath, lastScan, () => view.state.doc);
        redecorate();
      };
      const schedule = (delay = SCAN_DELAY) => {
        if (timer !== null) window.clearTimeout(timer);
        timer = window.setTimeout(rescan, delay);
      };
      const unsubscribe = refStore.subscribe(() => {
        if (refStore.defsVersion !== decoratedWith) redecorate();
      });

      const reveal = (request: RefReveal, attempt: number) => {
        revealTimer = null;
        if (view.isDestroyed) return;
        const pos = locateReveal(view.state.doc, request);
        if (pos === null) {
          // The collaboration binding may still be filling the document.
          if (attempt < 15) revealTimer = window.setTimeout(() => reveal(request, attempt + 1), 100);
          else env.notify(request.kind === 'definition' ? `Definition von ${request.id} nicht gefunden.` : 'Stelle nicht gefunden.');
          return;
        }
        if (request.kind === 'definition') {
          flashNode(view, pos);
          return;
        }
        const $pos = view.state.doc.resolve(pos);
        let depth = $pos.depth;
        while (depth > 0 && !$pos.node(depth).isTextblock) depth--;
        flashNode(view, depth > 0 ? $pos.before(depth) : pos);
      };
      const serveReveal = () => {
        revealTimer = null;
        const request = takeRefReveal(docId);
        if (request) reveal(request, 0);
      };
      const offReveal = onRefReveal(() => {
        if (revealTimer === null) revealTimer = window.setTimeout(serveReveal, 60);
      });
      revealTimer = window.setTimeout(serveReveal, 60);

      refStore.syncTree(env.docs);
      schedule(0);
      return {
        update(view, previous) {
          if (!view.state.doc.eq(previous.doc)) schedule();
        },
        destroy() {
          if (timer !== null) window.clearTimeout(timer);
          if (revealTimer !== null) window.clearTimeout(revealTimer);
          unsubscribe();
          offReveal();
          refStore.clearLive(docId);
        },
      };
    },
    appendTransaction(transactions) {
      if (transactions.some((tr) => tr.getMeta(REFRESH_LINKS))) refStore.syncTree(env.docs);
      return null;
    },
  });
}
