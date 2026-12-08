import { docUrl, navigate } from '../lib/router.ts';
import type { LinkTarget } from '../links/paths.ts';
import { goToDefinition } from './navigate.ts';
import { refStore } from './store.ts';

/** Elements marking an identifier reference or a file-name mention. */
export const REF_SELECTOR = '[data-ref-id], [data-ref-file]';

export type RefHoverTarget = { kind: 'ref'; id: string; basePath: string } | { kind: 'link'; target: LinkTarget; href: string };

/** What a reference element points to: an identifier, or a document for a file-name mention. */
export function refTargetOfElement(element: Element): RefHoverTarget | null {
  const mark = element.closest<HTMLElement>(REF_SELECTOR);
  if (!mark) return null;
  const basePath = mark.dataset.refBase ?? '';
  if (mark.dataset.refId) return { kind: 'ref', id: mark.dataset.refId, basePath };
  const doc = mark.dataset.refFile ? refStore.docByPath(mark.dataset.refFile) : null;
  if (!doc) return null;
  return { kind: 'link', target: { kind: 'doc', doc, slug: mark.dataset.refFragment ?? null }, href: mark.textContent ?? doc.path };
}

export function followRefTarget(target: RefHoverTarget): void {
  if (target.kind === 'link') {
    if (target.target.kind === 'doc') navigate(docUrl(target.target.doc.path, target.target.slug));
    return;
  }
  const [preferred] = refStore.definitions(target.id, target.basePath);
  if (preferred) goToDefinition(preferred);
}

export function followRefElement(element: Element): void {
  const target = refTargetOfElement(element);
  if (target) followRefTarget(target);
}
