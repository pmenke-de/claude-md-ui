// Structural rewrite of link targets and image sources in a ProseMirror JSON document.
import type { JSONContent } from './markdown.ts';

/** Returns the new href/src, or null to leave it unchanged. */
export type HrefRewriter = (href: string) => string | null;

/**
 * Applies `rewrite` to every `link` mark href (also the `linkHref` of inline atoms) and
 * `image` src. Returns a new document (the input is not modified) and the number of changed
 * targets. The sources of raw nodes (wiki links, reference links, HTML) are not touched.
 */
export function rewriteLinks(doc: JSONContent, rewrite: HrefRewriter): { doc: JSONContent; changed: number } {
  let changed = 0;
  const visit = (node: JSONContent): JSONContent => {
    let next = node;
    if (node.type === 'image' && typeof node.attrs?.src === 'string') {
      const src = rewrite(node.attrs.src);
      if (src !== null && src !== node.attrs.src) {
        next = { ...next, attrs: { ...node.attrs, src } };
        changed++;
      }
    }
    // A link around an inline atom (linked image, raw inline) is kept in its `linkHref` attribute.
    if ((node.type === 'image' || node.type === 'rawInline') && typeof next.attrs?.linkHref === 'string') {
      const linkHref = rewrite(next.attrs.linkHref);
      if (linkHref !== null && linkHref !== next.attrs.linkHref) {
        next = { ...next, attrs: { ...next.attrs, linkHref } };
        changed++;
      }
    }
    if (node.marks?.some((mark) => mark.type === 'link')) {
      let markChanged = false;
      const marks = node.marks.map((mark) => {
        const href = mark.attrs?.href;
        if (mark.type !== 'link' || typeof href !== 'string') return mark;
        const target = rewrite(href);
        if (target === null || target === href) return mark;
        markChanged = true;
        return { ...mark, attrs: { ...mark.attrs, href: target } };
      });
      if (markChanged) {
        next = { ...next, marks };
        changed++;
      }
    }
    if (node.content) next = { ...next, content: node.content.map(visit) };
    return next;
  };
  return { doc: visit(doc), changed };
}

export interface RelativeHref {
  /** Path part as written (may be percent-encoded). */
  path: string;
  /** `?query` and/or `#fragment`, as written ('' if none). */
  suffix: string;
}

/**
 * Splits a relative link target into path and suffix. Null for targets that are not relative
 * file paths: empty, anchors only, URLs with a scheme (`https:`, `mailto:` …), absolute paths.
 */
export function splitRelativeHref(href: string): RelativeHref | null {
  const value = href.trim();
  if (!value || value.startsWith('#') || value.startsWith('?') || value.startsWith('/') || value.startsWith('\\')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  const cut = value.search(/[?#]/);
  const path = cut === -1 ? value : value.slice(0, cut);
  if (!path) return null;
  return { path, suffix: cut === -1 ? '' : value.slice(cut) };
}

export function decodeHrefPath(path: string): string {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}
