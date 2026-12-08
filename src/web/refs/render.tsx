import { type ReactNode, useEffect, useLayoutEffect, useSyncExternalStore, type RefObject } from 'react';
import { type InlineHit, type InlineSegment, jsonSegments, scanSegments } from '../../shared/refs.ts';
import type { JSONContent } from '../../shared/markdown.ts';
import { useApp } from '../state/app.tsx';
import { ensureReadonlyHover } from './readonlyHover.tsx';
import { refStore } from './store.ts';
import './refs.css';

/**
 * Shared helpers for every renderer of read-only text (thread messages, diffs, hover
 * cards, activity): which candidates are references, and how to mark them.
 */

/** Hits that resolve in the project index, seen from the document at `basePath`. */
export function resolvableHits(segments: InlineSegment[], basePath: string): Array<InlineHit & { file?: string }> {
  const out: Array<InlineHit & { file?: string }> = [];
  for (const hit of scanSegments(segments)) {
    if (hit.kind === 'id') {
      if (refStore.isDefined(hit.value)) out.push(hit);
    } else {
      const doc = refStore.resolveFile(hit.value, basePath);
      if (doc) out.push({ ...hit, file: doc.path });
    }
  }
  return out;
}

function markAttributes(hit: InlineHit & { file?: string }, basePath: string): Record<string, string> {
  if (hit.file) {
    const attrs: Record<string, string> = { class: 'ref-mark ref-file', 'data-ref-file': hit.file, 'data-ref-base': basePath };
    if (hit.fragment) attrs['data-ref-fragment'] = hit.fragment;
    return attrs;
  }
  return { class: 'ref-mark', 'data-ref-id': hit.value, 'data-ref-base': basePath };
}

/** Keeps the project index in sync with the tree and re-renders when the defined identifiers change. */
export function useRefIndex(): number {
  const { tree } = useApp();
  useEffect(() => {
    if (tree) refStore.syncTree(tree.docs);
  }, [tree]);
  useEffect(() => ensureReadonlyHover(), []);
  return useSyncExternalStore(refStore.subscribe, refStore.getDefsVersion);
}

// ---------- React (JSON / plain text) ----------

/** Reference hits per child index of a textblock in ProseMirror JSON, or null if it has none. */
export function refPieces(node: JSONContent, basePath: string): Map<number, Array<InlineHit & { file?: string }>> | null {
  const content = node.content;
  if (!content?.length || !content.some((child) => child.type === 'text')) return null;
  const hits = resolvableHits(jsonSegments(node), basePath);
  if (!hits.length) return null;
  const map = new Map<number, Array<InlineHit & { file?: string }>>();
  for (const hit of hits) {
    const list = map.get(hit.segment);
    if (list) list.push(hit);
    else map.set(hit.segment, [hit]);
  }
  return map;
}

function attributesToProps(attrs: Record<string, string>): Record<string, string> {
  const { class: className, ...rest } = attrs;
  return { className, ...rest };
}

/** Text with reference spans for the given hits (offsets within `text`). */
export function renderRefText(text: string, hits: Array<InlineHit & { file?: string }>, basePath: string, key: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let at = 0;
  hits.forEach((hit, index) => {
    if (hit.from < at) return;
    if (hit.from > at) parts.push(text.slice(at, hit.from));
    parts.push(
      <span key={`${key}.r${index}`} {...attributesToProps(markAttributes(hit, basePath))}>
        {text.slice(hit.from, hit.to)}
      </span>,
    );
    at = hit.to;
  });
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

/** Plain text (no Markdown) with references marked. */
export function RefText({ text, basePath }: { text: string; basePath: string | null }) {
  useRefIndex();
  const base = basePath ?? '';
  const hits = resolvableHits([{ kind: 'text', text }], base);
  return <>{renderRefText(text, hits, base, 't')}</>;
}

// ---------- DOM (serialized ProseMirror content) ----------

function markTextNode(node: Text, basePath: string, skipId: string | null) {
  const text = node.data;
  const hits = resolvableHits([{ kind: 'text', text }], basePath).filter((hit) => hit.kind !== 'id' || hit.value !== skipId);
  if (!hits.length) return;
  const fragment = document.createDocumentFragment();
  let at = 0;
  for (const hit of hits) {
    if (hit.from < at) continue;
    if (hit.from > at) fragment.append(text.slice(at, hit.from));
    const span = document.createElement('span');
    for (const [name, value] of Object.entries(markAttributes(hit, basePath))) span.setAttribute(name, value);
    span.textContent = text.slice(hit.from, hit.to);
    fragment.append(span);
    at = hit.to;
  }
  if (at < text.length) fragment.append(text.slice(at));
  node.replaceWith(fragment);
}

function markElement(element: Element, basePath: string, skipId: string | null) {
  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      markTextNode(child as Text, basePath, skipId);
      continue;
    }
    if (!(child instanceof HTMLElement)) continue;
    if (child.matches('pre, a, .ref-mark, [data-raw-inline], [data-raw-block], del, .diff-del')) continue;
    if (child.tagName === 'CODE') {
      const text = child.textContent ?? '';
      const [hit] = resolvableHits([{ kind: 'code', text }], basePath);
      if (hit && hit.value !== skipId && !child.querySelector('.ref-mark')) {
        const span = document.createElement('span');
        for (const [name, value] of Object.entries(markAttributes(hit, basePath))) span.setAttribute(name, value);
        span.append(...Array.from(child.childNodes));
        child.append(span);
      }
      continue;
    }
    markElement(child, basePath, skipId);
  }
}

/** Wraps references in rendered (read-only) content into marks; idempotent. `skipId` is left unmarked (the definition being shown). */
export function markDomRefs(root: HTMLElement, basePath: string, skipId: string | null = null): void {
  markElement(root, basePath, skipId);
}

/** Marks references in the element after every render (and when the defined identifiers change). */
export function useRefMarks(ref: RefObject<HTMLElement | null>, basePath: string): void {
  const version = useRefIndex();
  useLayoutEffect(() => {
    if (ref.current) markDomRefs(ref.current, basePath);
  });
  void version;
}
