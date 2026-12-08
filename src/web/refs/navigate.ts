import type { Node as PmNode } from '@tiptap/pm/model';
import { type RefDefinition, scanDocument } from '../../shared/refs.ts';
import { announceJump } from '../editor/scrollHold.ts';
import { docPathFromPathname, docUrl, navigate } from '../lib/router.ts';
import type { ResolvedDefinition } from './store.ts';

/** A place to show once the target document's editor is ready. */
export type RefReveal =
  | { docId: number; kind: 'definition'; id: string; definitionKind: RefDefinition['kind']; pos: number }
  | { docId: number; kind: 'pos'; pos: number; text: string };

let pending: RefReveal | null = null;
const listeners = new Set<() => void>();

export function takeRefReveal(docId: number): RefReveal | null {
  if (!pending || pending.docId !== docId) return null;
  const request = pending;
  pending = null;
  return request;
}

export function onRefReveal(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function request(reveal: RefReveal, path: string) {
  pending = reveal;
  announceJump(reveal.docId);
  if (docPathFromPathname(window.location.pathname) !== path || window.location.search) navigate(docUrl(path));
  for (const listener of listeners) listener();
}

/** Opens the document of a definition and shows it (headings through the URL hash). */
export function goToDefinition(ref: ResolvedDefinition): void {
  const { definition } = ref;
  if (definition.kind === 'heading' && definition.slug) {
    navigate(docUrl(ref.path, definition.slug));
    return;
  }
  request({ docId: ref.docId, kind: 'definition', id: definition.id, definitionKind: definition.kind, pos: definition.pos }, ref.path);
}

/** Opens a document and shows the block at `pos` (a referencing place). */
export function goToPlace(docId: number, path: string, pos: number, text: string): void {
  request({ docId, kind: 'pos', pos, text }, path);
}

/** The definition of `id` in `doc` closest to `near` (same kind preferred); documents change after indexing. */
export function findDefinition(doc: PmNode, id: string, kind: RefDefinition['kind'], near: number): RefDefinition | null {
  const candidates = scanDocument(doc).definitions.filter((def) => def.id === id);
  const sameKind = candidates.filter((def) => def.kind === kind);
  const pool = sameKind.length ? sameKind : candidates;
  pool.sort((a, b) => Math.abs(a.pos - near) - Math.abs(b.pos - near));
  return pool[0] ?? null;
}

/** Position of the node to reveal in the (possibly changed) live document, or null. */
export function locateReveal(doc: PmNode, reveal: RefReveal): number | null {
  if (reveal.kind === 'pos') return Math.min(reveal.pos, doc.content.size);
  return findDefinition(doc, reveal.id, reveal.definitionKind, reveal.pos)?.pos ?? null;
}
