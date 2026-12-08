import type { Node as PmNode } from '@tiptap/pm/model';
import { absolutePositionToRelativePosition, initProseMirrorDoc, relativePositionToAbsolutePosition } from 'y-prosemirror';
import * as Y from 'yjs';
import type { Anchor, RelPosJson } from '../shared/api.ts';
import { findQuote, findQuoteCandidates, headingPath, quoteSpan } from '../shared/anchors.ts';
import { getEditorSchema } from '../shared/extensions.ts';
import { parseMarkdownWithLines } from '../shared/markdown.ts';
import { getDocumentFragment, markdownToPmNode } from '../shared/ydoc.ts';

type Mapping = Parameters<typeof relativePositionToAbsolutePosition>[3];

/** A document as ProseMirror node, optionally backed by its Y.Doc for relative positions. */
export interface DocView {
  pm: PmNode;
  ydoc: Y.Doc | null;
  mapping: Mapping | null;
}

export function viewFromYDoc(ydoc: Y.Doc): DocView {
  const { doc, mapping } = initProseMirrorDoc(getDocumentFragment(ydoc), getEditorSchema());
  return { pm: doc, ydoc, mapping };
}

export function viewFromMarkdown(md: string): DocView {
  return { pm: markdownToPmNode(md), ydoc: null, mapping: null };
}

export function relPosJson(view: DocView, pos: number): RelPosJson | null {
  if (!view.ydoc || !view.mapping) return null;
  const rel = absolutePositionToRelativePosition(pos, getDocumentFragment(view.ydoc), view.mapping);
  return Y.relativePositionToJSON(rel) as RelPosJson;
}

function absFromRel(view: DocView, json: RelPosJson | null): number | null {
  if (!json || !view.ydoc || !view.mapping) return null;
  try {
    const rel = Y.createRelativePositionFromJSON(json);
    return relativePositionToAbsolutePosition(view.ydoc, getDocumentFragment(view.ydoc), rel, view.mapping);
  } catch {
    return null;
  }
}

/** Current range of an anchor: Yjs relative positions first, the text quote as fallback. */
export function resolveAnchor(view: DocView, anchor: Anchor): { from: number; to: number } | null {
  const from = absFromRel(view, anchor.relStart);
  const to = absFromRel(view, anchor.relEnd);
  if (from !== null && to !== null && to > from) return { from, to };
  const match = findQuote(view.pm, { quote: anchor.quote, prefix: anchor.prefix, suffix: anchor.suffix });
  return match ? { from: match.from, to: match.to } : null;
}

export interface LocatedAnchor {
  from: number;
  to: number;
  quote: string;
  prefix: string;
  suffix: string;
  cutBefore: boolean;
  cutAfter: boolean;
  headingPath: string[];
}

export function locate(view: DocView, anchor: Anchor): LocatedAnchor | null {
  const range = resolveAnchor(view, anchor);
  if (!range) return null;
  const context = quoteSpan(view.pm, range.from, range.to);
  return { ...range, ...context, headingPath: headingPath(view.pm, range.from) };
}

/**
 * 1-based line in `source` (the file as written) of the document position `pos`. The
 * position is mapped to its top-level block, whose start line comes from the parser; inside
 * the block the line containing the beginning of `quote` is preferred when it can be found.
 */
export function lineOf(source: string, pm: PmNode, pos: number, quote = ''): number | null {
  let blockIndex = -1;
  pm.forEach((node, offset, index) => {
    if (blockIndex === -1 && pos >= offset && pos < offset + node.nodeSize) blockIndex = index;
  });
  if (blockIndex === -1) return null;
  const { blockLines } = parseMarkdownWithLines(source);
  const start = blockLines[blockIndex];
  if (start === undefined) return null;
  const end = blockLines[blockIndex + 1] ?? Number.MAX_SAFE_INTEGER;
  const probe = quote.trim().split(/[*_`[\]()<>~|\\]/)[0].trim().slice(0, 24);
  if (probe.length >= 3) {
    const lines = source.split('\n');
    for (let line = start; line < end && line <= lines.length; line++) {
      if (lines[line - 1].includes(probe)) return line;
    }
  }
  return start;
}

/**
 * Context line `…prefix[quote]suffix…` for display; `…` marks text cut off. Without `cut`
 * (a stored anchor that could not be located) a full-length context counts as cut.
 */
export function contextLine(prefix: string, quote: string, suffix: string, cut?: { cutBefore: boolean; cutAfter: boolean }): string {
  const before = cut ? cut.cutBefore : prefix.length >= 40;
  const after = cut ? cut.cutAfter : suffix.length >= 40;
  return `${before ? '…' : ''}${prefix}[${quote}]${suffix}${after ? '…' : ''}`.replace(/\s+/g, ' ');
}

/** Context line of an anchor in the current document (falls back to the stored quote). */
export function anchorContext(view: DocView | null, anchor: Anchor): string {
  const located = view ? locate(view, anchor) : null;
  return located ? contextLine(located.prefix, located.quote, located.suffix, located) : contextLine(anchor.prefix, anchor.quote, anchor.suffix);
}

export interface QuoteLookup {
  status: 'found' | 'ambiguous' | 'not-found';
  from?: number;
  to?: number;
  /** Contexts of the occurrences (ambiguous) or of near matches (not found), at most 5. */
  candidates: string[];
}

/** Finds `quote` for `cmu ask`: exactly one occurrence is required. */
export function lookupQuote(pm: PmNode, quote: string): QuoteLookup {
  const matches = findQuoteCandidates(pm, { quote });
  const describe = (from: number, to: number) => {
    const context = quoteSpan(pm, from, to);
    return contextLine(context.prefix, context.quote, context.suffix, context);
  };
  if (matches.length === 1) return { status: 'found', from: matches[0].from, to: matches[0].to, candidates: [] };
  if (matches.length > 1) {
    return { status: 'ambiguous', candidates: matches.slice(0, 5).map((match) => describe(match.from, match.to)) };
  }
  const words = quote.trim().split(/\s+/);
  for (let length = words.length - 1; length >= 1; length--) {
    const near = findQuoteCandidates(pm, { quote: words.slice(0, length).join(' ') });
    if (near.length) return { status: 'not-found', candidates: near.slice(0, 5).map((match) => describe(match.from, match.to)) };
  }
  return { status: 'not-found', candidates: [] };
}
