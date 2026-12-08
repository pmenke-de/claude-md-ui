import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import type { Anchor, RelPosJson } from '../../shared/api.ts';
import { findQuote, headingPath, quoteAt } from '../../shared/anchors.ts';

interface Binding {
  ydoc: Y.Doc;
  type: Y.XmlFragment;
  mapping: Parameters<typeof absolutePositionToRelativePosition>[2];
}

/** The collaboration binding of an editor state, or null while it is not initialised. */
function binding(state: EditorState): Binding | null {
  const sync = ySyncPluginKey.getState(state);
  const mapping = sync?.binding?.mapping;
  if (!sync || !mapping || mapping.size === 0) return null;
  return { ydoc: sync.doc, type: sync.type, mapping };
}

function toRelative(b: Binding, pos: number): RelPosJson | null {
  try {
    return Y.relativePositionToJSON(absolutePositionToRelativePosition(pos, b.type, b.mapping)) as RelPosJson;
  } catch {
    return null;
  }
}

function toAbsolute(b: Binding, json: RelPosJson | null): number | null {
  if (!json) return null;
  try {
    return relativePositionToAbsolutePosition(b.ydoc, b.type, Y.createRelativePositionFromJSON(json), b.mapping);
  } catch {
    return null;
  }
}

/** Builds an anchor for the range `from`–`to`: Yjs relative positions plus a text quote with context. */
export function createAnchor(state: EditorState, from: number, to: number): Anchor | null {
  const context = quoteAt(state.doc, from, to);
  if (!context.quote) return null;
  const b = binding(state);
  return {
    relStart: b ? toRelative(b, from) : null,
    relEnd: b ? toRelative(b, to) : null,
    ...context,
    headingPath: headingPath(state.doc, from),
  };
}

export type AnchorResolution =
  | { kind: 'exact'; from: number; to: number }
  /** Found through the text quote; the stored relative positions are missing or stale. */
  | { kind: 'quote'; from: number; to: number }
  | { kind: 'orphaned' }
  /** The collaboration binding is not ready; try again later. */
  | { kind: 'unknown' };

function validRange(doc: PmNode, from: number | null, to: number | null): from is number {
  return from !== null && to !== null && from >= 0 && to <= doc.content.size && to > from && doc.textBetween(from, to, ' ', ' ').trim() !== '';
}

/** Current range of an anchor: Yjs relative positions first, the text quote as fallback. */
export function resolveAnchor(state: EditorState, anchor: Anchor): AnchorResolution {
  const b = binding(state);
  if (anchor.relStart && anchor.relEnd) {
    if (!b) return { kind: 'unknown' };
    const from = toAbsolute(b, anchor.relStart);
    const to = toAbsolute(b, anchor.relEnd);
    if (validRange(state.doc, from, to)) return { kind: 'exact', from, to: to! };
  }
  const match = findQuote(state.doc, { quote: anchor.quote, prefix: anchor.prefix, suffix: anchor.suffix });
  if (match && match.to > match.from) return { kind: 'quote', from: match.from, to: match.to };
  return { kind: 'orphaned' };
}

/**
 * A fresh anchor for a range found through the quote fallback, or null if the relative
 * positions cannot be computed reliably yet (they must map back to the same range).
 */
export function reanchor(state: EditorState, from: number, to: number): Anchor | null {
  const b = binding(state);
  if (!b) return null;
  const anchor = createAnchor(state, from, to);
  if (!anchor?.relStart || !anchor.relEnd) return null;
  if (toAbsolute(b, anchor.relStart) !== from || toAbsolute(b, anchor.relEnd) !== to) return null;
  return anchor;
}
