import { createRoot } from 'react-dom/client';
import { HoverCardHost } from '../editor/HoverCard.tsx';
import { followRefTarget, REF_SELECTOR, refTargetOfElement } from './resolve.ts';

let mounted = false;

/** The editor and cards have their own hosts. */
const ignore = (element: Element) => Boolean(element.closest('.ProseMirror, .hover-card'));

/**
 * One hover host for reference marks in read-only content anywhere on the page (thread
 * messages, diffs, activity). It lives in its own React root, so it needs no app context:
 * everything comes from the reference store.
 */
export function ensureReadonlyHover(): void {
  if (mounted || typeof document === 'undefined') return;
  mounted = true;
  const container = document.createElement('div');
  container.dataset.cmuRefHover = '';
  document.body.append(container);
  createRoot(container).render(<HoverCardHost root={document} selector={REF_SELECTOR} resolve={refTargetOfElement} follow={followRefTarget} ignore={ignore} clickFollows />);
}
