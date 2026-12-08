import { type Editor, Extension } from '@tiptap/core';
import type { Mark, Node as PmNode } from '@tiptap/pm/model';
import { type EditorState, NodeSelection, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { AddMarkStep, RemoveMarkStep } from '@tiptap/pm/transform';
import { ATOM_FORMATTING } from '../../shared/extensions.ts';

/**
 * Inline atoms (images, raw inlines) carry link and emphasis as attributes (`linkHref`,
 * `linkTitle`, `formatting`), not as marks: the Yjs binding keeps marks only on text, and the
 * serialiser reads the attributes. Editor commands work with marks, so this module turns
 * every mark step that covers an atom into the matching attribute change and keeps marks
 * off atoms, which makes bold/italic/strike/link over a selection with an image behave like
 * the file will.
 */

export type AtomFormat = (typeof ATOM_FORMATTING)[number];
export type FormatName = AtomFormat | 'code' | 'link';

const ATOM_TYPES = new Set(['image', 'rawInline']);

export function isInlineAtom(node: PmNode): boolean {
  return ATOM_TYPES.has(node.type.name);
}

const isAtomFormat = (name: string): name is AtomFormat => (ATOM_FORMATTING as readonly string[]).includes(name);

/** `formatting` attribute with `name` switched on or off; canonical order, null when empty. */
export function withFormatting(formatting: unknown, name: string, on: boolean): string | null {
  const current = new Set(typeof formatting === 'string' ? formatting.split(' ').filter(Boolean) : []);
  if (on) current.add(name);
  else current.delete(name);
  const names = ATOM_FORMATTING.filter((item) => current.has(item));
  return names.length ? names.join(' ') : null;
}

/** Whether an atom stands in the mark `name` (link: has `linkHref`). */
export function atomHasFormat(node: PmNode, name: FormatName): boolean {
  if (name === 'link') return typeof node.attrs.linkHref === 'string';
  if (!isAtomFormat(name)) return false;
  return typeof node.attrs.formatting === 'string' && node.attrs.formatting.split(' ').includes(name);
}

/** Attributes of an atom after applying (or removing) `mark`. */
function applyMark(attrs: Record<string, unknown>, mark: Mark, add: boolean): Record<string, unknown> {
  const name = mark.type.name;
  if (name === 'link') {
    return add
      ? { ...attrs, linkHref: String(mark.attrs.href ?? ''), linkTitle: typeof mark.attrs.title === 'string' ? mark.attrs.title : (attrs.linkTitle ?? null) }
      : { ...attrs, linkHref: null, linkTitle: null };
  }
  if (isAtomFormat(name)) return { ...attrs, formatting: withFormatting(attrs.formatting, name, add) };
  return attrs;
}

interface MarkOp {
  from: number;
  to: number;
  add: boolean;
  mark: Mark;
}

/** Mark steps and touched ranges of `transactions`, mapped into the final document. */
function collect(transactions: readonly Transaction[]): { ops: MarkOp[]; touched: Array<[number, number]> } {
  const ops: MarkOp[] = [];
  const touched: Array<[number, number]> = [];
  transactions.forEach((tr, index) => {
    const later = transactions.slice(index + 1);
    const toFinal = (pos: number, assoc: number, stepIndex: number) => {
      let mapped = tr.mapping.slice(stepIndex + 1).map(pos, assoc);
      for (const next of later) mapped = next.mapping.map(mapped, assoc);
      return mapped;
    };
    tr.steps.forEach((step, stepIndex) => {
      if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
        const from = toFinal(step.from, 1, stepIndex);
        const to = toFinal(step.to, -1, stepIndex);
        if (from < to) ops.push({ from, to, add: step instanceof AddMarkStep, mark: step.mark });
        return;
      }
      step.getMap().forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        const from = toFinal(newStart, -1, stepIndex);
        const to = toFinal(newEnd, 1, stepIndex);
        if (from < to) touched.push([from, to]);
      });
    });
  });
  return { ops, touched };
}

/** Transaction that moves mark changes on atoms into their attributes, or null if nothing to do. */
export function normalizeAtomMarks(transactions: readonly Transaction[], state: EditorState): Transaction | null {
  if (!transactions.some((tr) => tr.docChanged)) return null;
  const { ops, touched } = collect(transactions);
  const doc = state.doc;
  const size = doc.content.size;
  const pending = new Map<number, { node: PmNode; attrs: Record<string, unknown> }>();
  const entry = (node: PmNode, pos: number) => {
    let item = pending.get(pos);
    if (!item) {
      item = { node, attrs: { ...node.attrs } };
      pending.set(pos, item);
    }
    return item;
  };
  for (const op of ops) {
    doc.nodesBetween(Math.max(0, op.from), Math.min(size, op.to), (node, pos) => {
      if (!isInlineAtom(node)) return true;
      if (pos >= op.from && pos + node.nodeSize <= op.to) {
        const item = entry(node, pos);
        item.attrs = applyMark(item.attrs, op.mark, op.add);
      }
      return false;
    });
  }
  const ranges = [...touched, ...ops.map((op): [number, number] => [op.from, op.to])];
  for (const [from, to] of ranges) {
    doc.nodesBetween(Math.max(0, from), Math.min(size, to), (node, pos) => {
      if (!isInlineAtom(node)) return true;
      if (node.marks.length) {
        const item = entry(node, pos);
        for (const mark of node.marks) item.attrs = applyMark(item.attrs, mark, true);
      }
      return false;
    });
  }
  let tr: Transaction | null = null;
  for (const [pos, { node, attrs }] of pending) {
    const same = Object.keys(attrs).every((key) => attrs[key] === node.attrs[key]);
    if (same && !node.marks.length) continue;
    tr ??= state.tr;
    tr.setNodeMarkup(pos, undefined, attrs, []);
  }
  return tr;
}

/** The selected inline atom (node selection), or null. */
export function selectedAtom(state: EditorState): { node: PmNode; pos: number } | null {
  const { selection } = state;
  if (selection instanceof NodeSelection && isInlineAtom(selection.node)) return { node: selection.node, pos: selection.from };
  return null;
}

/**
 * Whether `name` is active for the selection, counting atoms by their attributes: every
 * text node and atom in a non-empty selection must carry it.
 */
export function isFormatActive(editor: Editor, name: FormatName): boolean {
  const { state } = editor;
  const { selection } = state;
  if (selection.empty) return editor.isActive(name);
  const type = state.schema.marks[name];
  let seen = false;
  let all = true;
  for (const range of selection.ranges) {
    state.doc.nodesBetween(range.$from.pos, range.$to.pos, (node) => {
      if (!all) return false;
      if (node.isText) {
        seen = true;
        if (!type?.isInSet(node.marks)) all = false;
        return false;
      }
      if (isInlineAtom(node)) {
        seen = true;
        if (name === 'code' || !atomHasFormat(node, name)) all = false;
        return false;
      }
      return true;
    });
  }
  return seen && all;
}

/**
 * Removes `name` from the atoms in `[from, to)`. Needed next to `removeMark`, which only
 * creates steps for nodes that carry the mark (atoms carry attributes instead).
 */
export function clearAtomFormat(tr: Transaction, from: number, to: number, name: FormatName): void {
  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (!isInlineAtom(node)) return true;
    if (pos >= from && pos + node.nodeSize <= to && atomHasFormat(node, name)) {
      const attrs = name === 'link' ? { ...node.attrs, linkHref: null, linkTitle: null } : { ...node.attrs, formatting: withFormatting(node.attrs.formatting, name, false) };
      tr.setNodeMarkup(pos, undefined, attrs);
    }
    return false;
  });
}

/** Toolbar/shortcut toggle that also works for selections with (or of) images. */
export function toggleFormat(editor: Editor, name: AtomFormat | 'code'): boolean {
  const chain = editor.chain().focus();
  if (!isFormatActive(editor, name)) return chain.setMark(name).run();
  return chain
    .unsetMark(name)
    .command(({ tr }) => {
      for (const range of tr.selection.ranges) clearAtomFormat(tr, range.$from.pos, range.$to.pos, name);
      return true;
    })
    .run();
}

/**
 * The range of the link around `pos` in its textblock: adjacent text with a link mark of
 * `href` and atoms whose `linkHref` is `href` (a link can span text and images).
 */
export function linkRangeAt(state: EditorState, pos: number, href: string): { from: number; to: number } | null {
  const $pos = state.doc.resolve(pos);
  const parent = $pos.parent;
  if (!parent.inlineContent) return null;
  const start = $pos.start();
  const linked = (node: PmNode) =>
    node.isText ? node.marks.some((mark) => mark.type.name === 'link' && mark.attrs.href === href) : isInlineAtom(node) && node.attrs.linkHref === href;
  const children: Array<{ node: PmNode; from: number }> = [];
  parent.forEach((node, offset) => children.push({ node, from: start + offset }));
  const index = children.findIndex((child) => child.from <= pos && pos <= child.from + child.node.nodeSize && linked(child.node));
  if (index === -1) return null;
  let first = index;
  while (first > 0 && linked(children[first - 1].node)) first--;
  let last = index;
  while (last + 1 < children.length && linked(children[last + 1].node)) last++;
  return { from: children[first].from, to: children[last].from + children[last].node.nodeSize };
}

/** Href of the link at the selection: a selected atom's `linkHref`, or the link mark at the cursor/selection. */
export function currentLinkHref(editor: Editor): string {
  const atom = selectedAtom(editor.state);
  if (atom) return typeof atom.node.attrs.linkHref === 'string' ? atom.node.attrs.linkHref : '';
  return editor.isActive('link') ? String(editor.getAttributes('link').href ?? '') : '';
}

/** Keeps marks off inline atoms (see the module comment); Mod-b/i/Shift-s also toggle on atoms. */
export const AtomFormatting = Extension.create({
  name: 'cmuAtomFormatting',
  // Before StarterKit's mark shortcuts.
  priority: 1000,
  addKeyboardShortcuts() {
    return {
      'Mod-b': () => toggleFormat(this.editor, 'bold'),
      'Mod-B': () => toggleFormat(this.editor, 'bold'),
      'Mod-i': () => toggleFormat(this.editor, 'italic'),
      'Mod-I': () => toggleFormat(this.editor, 'italic'),
      'Mod-Shift-s': () => toggleFormat(this.editor, 'strike'),
    };
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('cmuAtomMarks'),
        appendTransaction: (transactions, _old, state) => normalizeAtomMarks(transactions, state),
      }),
    ];
  },
});
