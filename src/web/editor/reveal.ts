import type { Editor } from '@tiptap/core';
import { headings } from '../../shared/anchors.ts';
import { flashKey } from './extensions/flash.ts';

function blockElement(editor: Editor, pos: number): HTMLElement | null {
  const { view } = editor;
  const direct = view.nodeDOM(pos);
  if (direct instanceof HTMLElement) return direct;
  try {
    const { node } = view.domAtPos(pos);
    const element = node instanceof HTMLElement ? node : node.parentElement;
    return element?.closest<HTMLElement>('.doc-content > *') ?? element ?? null;
  } catch {
    return null;
  }
}

let flashTimer: number | null = null;

function flash(editor: Editor, pos: number) {
  editor.view.dispatch(editor.state.tr.setMeta(flashKey, { pos }));
  if (flashTimer !== null) window.clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => {
    flashTimer = null;
    if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(flashKey, { clear: true }));
  }, 1700);
}

function scrollTo(element: HTMLElement, container: HTMLElement | null) {
  if (container) {
    const top = element.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - 24;
    container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  } else {
    element.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

export function revealHeading(editor: Editor, slug: string, container: HTMLElement | null): boolean {
  const wanted = slug.toLowerCase();
  const heading = headings(editor.state.doc).find((item) => item.slug === wanted || item.slug === slug);
  if (!heading) return false;
  const element = blockElement(editor, heading.pos);
  if (!element) return false;
  scrollTo(element, container);
  flash(editor, heading.pos);
  return true;
}

export function revealPos(editor: Editor, pos: number, container: HTMLElement | null): void {
  const $pos = editor.state.doc.resolve(Math.min(pos, editor.state.doc.content.size));
  const blockPos = $pos.depth > 0 ? $pos.before(1) : pos;
  const element = blockElement(editor, blockPos);
  if (element) scrollTo(element, container);
  flash(editor, blockPos);
}
