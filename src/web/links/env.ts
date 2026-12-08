import type { DocInfo } from '../../shared/api.ts';
import { headingSlug } from '../../shared/anchors.ts';
import { docUrl, encodePath, navigate } from '../lib/router.ts';
import { type LinkContext, type LinkTarget, parseWikiLink, resolveHref, resolveWikiTarget } from './paths.ts';

/**
 * Mutable environment the editor plugins read (the editor is created once per document,
 * the tree and callbacks change while it lives). Updated in place by the editor pane.
 */
export interface LinkEnv extends LinkContext {
  docs: DocInfo[];
  currentDocId: number;
  openLinkDialog: () => void;
  notify: (text: string) => void;
  /** Starts a question to Claude: anchored to `range`, or about the whole document (null). */
  askClaude: (range: { from: number; to: number } | null) => void;
}

/** Link target of a rendered link element (`a[href]` or a wiki-link chip), or null. */
export function targetOfElement(element: Element, env: LinkContext): LinkTarget | null {
  const wiki = element.closest<HTMLElement>('[data-raw-inline="wikilink"]');
  if (wiki) return wikiTarget(wiki.dataset.source ?? '', env);
  const anchor = element.closest<HTMLAnchorElement>('a[href]');
  if (anchor) return resolveHref(anchor.getAttribute('href') ?? '', env);
  return null;
}

export function wikiTarget(source: string, env: LinkContext): LinkTarget | null {
  const link = parseWikiLink(source);
  if (!link) return null;
  const doc = resolveWikiTarget(link, env);
  if (!doc) return { kind: 'broken', path: link.target, reason: 'missing' };
  const slug = link.heading ? headingSlug(link.heading) : null;
  if (doc.path === env.currentPath && slug) return { kind: 'anchor', slug };
  return { kind: 'doc', doc, slug };
}

export function followTarget(target: LinkTarget, env: LinkEnv): void {
  switch (target.kind) {
    case 'external':
      window.open(target.url, '_blank', 'noopener,noreferrer');
      break;
    case 'doc':
      navigate(docUrl(target.doc.path, target.slug));
      break;
    case 'anchor':
      navigate(docUrl(env.currentPath, target.slug));
      break;
    case 'file':
      window.open('/files/' + encodePath(target.path), '_blank', 'noopener');
      break;
    case 'broken':
      env.notify(target.reason === 'outside' ? 'Der Link zeigt aus dem Dokumentenordner hinaus.' : `Ziel nicht gefunden: ${target.path}`);
      break;
  }
}
