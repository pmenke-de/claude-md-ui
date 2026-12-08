import type { DocInfo } from '../../shared/api.ts';

export function dirname(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? '' : path.slice(0, index);
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function stripMd(name: string): string {
  return name.replace(/\.md$/i, '');
}

/** Normalises `a/./b/../c` → `a/c`; null if the path climbs above the root. */
export function normalizePath(path: string): string | null {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join('/');
}

export function joinPath(dir: string, relative: string): string | null {
  if (relative.startsWith('/')) return normalizePath(relative);
  return normalizePath(dir ? dir + '/' + relative : relative);
}

/** Relative path from the directory of `fromPath` to `toPath` (both root-relative). */
export function relativePath(fromPath: string, toPath: string): string {
  const from = dirname(fromPath).split('/').filter(Boolean);
  const to = toPath.split('/');
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) common++;
  const ups = from.length - common;
  return [...Array<string>(ups).fill('..'), ...to.slice(common)].join('/');
}

/** Encodes a path for a Markdown link destination (spaces, parentheses, `#`, `?`). */
export function encodeLinkPath(path: string): string {
  return path
    .split('/')
    .map((part) => encodeURIComponent(part).replace(/%2E/gi, '.').replace(/%2D/gi, '-'))
    .join('/');
}

export function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export type LinkTarget =
  | { kind: 'external'; url: string }
  /** Another document or a heading in it (slug null = top of the document). */
  | { kind: 'doc'; doc: DocInfo; slug: string | null }
  /** A heading in the current document. */
  | { kind: 'anchor'; slug: string }
  /** A non-Markdown file below the docs root, served at /files/. */
  | { kind: 'file'; path: string }
  /** Relative target that does not resolve to an existing document. */
  | { kind: 'broken'; path: string; reason: 'missing' | 'outside' };

export interface LinkContext {
  currentPath: string;
  docsByPath: Map<string, DocInfo>;
}

let caseInsensitivePaths = false;

/** Set from `ProjectInfo.caseInsensitive`: the docs folder is on a case-insensitive file system. */
export function setCaseInsensitivePaths(value: boolean): void {
  caseInsensitivePaths = value;
}

export function pathsCaseInsensitive(): boolean {
  return caseInsensitivePaths;
}

const lowerIndex = new WeakMap<Map<string, DocInfo>, Map<string, DocInfo>>();

function lookup(path: string, docsByPath: Map<string, DocInfo>): DocInfo | undefined {
  const exact = docsByPath.get(path);
  if (exact || !caseInsensitivePaths) return exact;
  let lower = lowerIndex.get(docsByPath);
  if (!lower) {
    lower = new Map([...docsByPath].map(([key, doc]) => [key.toLowerCase(), doc]));
    lowerIndex.set(docsByPath, lower);
  }
  return lower.get(path.toLowerCase());
}

function findDoc(path: string, docsByPath: Map<string, DocInfo>): DocInfo | undefined {
  return lookup(path, docsByPath) ?? (path.toLowerCase().endsWith('.md') ? undefined : lookup(path + '.md', docsByPath));
}

/** Resolves a link `href` as written in the document. */
export function resolveHref(href: string, context: LinkContext): LinkTarget {
  if (SCHEME.test(href) || href.startsWith('//')) return { kind: 'external', url: href };
  const hashIndex = href.indexOf('#');
  const rawPath = hashIndex === -1 ? href : href.slice(0, hashIndex);
  const slug = hashIndex === -1 ? null : safeDecode(href.slice(hashIndex + 1)) || null;
  const pathPart = rawPath.split('?')[0];
  if (!pathPart) return slug ? { kind: 'anchor', slug } : { kind: 'broken', path: href, reason: 'missing' };
  const resolved = joinPath(dirname(context.currentPath), safeDecode(pathPart));
  if (resolved === null) return { kind: 'broken', path: pathPart, reason: 'outside' };
  const doc = findDoc(resolved, context.docsByPath);
  if (doc) return doc.path === context.currentPath && slug ? { kind: 'anchor', slug } : { kind: 'doc', doc, slug };
  if (/\.[a-z0-9]+$/i.test(resolved) && !/\.md$/i.test(resolved)) return { kind: 'file', path: resolved };
  return { kind: 'broken', path: resolved, reason: 'missing' };
}

export interface WikiLink {
  target: string;
  heading: string | null;
  alias: string | null;
  embed: boolean;
}

export function parseWikiLink(source: string): WikiLink | null {
  const match = /^(!?)\[\[([^[\]|#]*)(?:#([^[\]|]*))?(?:\|([^[\]]*))?\]\]$/.exec(source.trim());
  if (!match) return null;
  return { embed: match[1] === '!', target: match[2].trim(), heading: match[3]?.trim() || null, alias: match[4]?.trim() || null };
}

/** Resolves an Obsidian wiki link by file name (shortest path wins), like Obsidian does. */
export function resolveWikiTarget(link: WikiLink, context: LinkContext): DocInfo | null {
  if (!link.target) return context.docsByPath.get(context.currentPath) ?? null;
  const wanted = stripMd(link.target).toLowerCase();
  const candidates = [...context.docsByPath.values()].filter((doc) => {
    const withoutExt = stripMd(doc.path).toLowerCase();
    return withoutExt === wanted || withoutExt.endsWith('/' + wanted);
  });
  candidates.sort((a, b) => a.path.length - b.path.length);
  return candidates[0] ?? null;
}

/** `href` to put into a Markdown link from the current document to a target. */
export function hrefFor(currentPath: string, targetPath: string, slug: string | null): string {
  if (targetPath === currentPath) return slug ? '#' + slug : encodeLinkPath(basename(targetPath));
  return encodeLinkPath(relativePath(currentPath, targetPath)) + (slug ? '#' + slug : '');
}

export function docLabel(doc: DocInfo): string {
  return doc.title || stripMd(basename(doc.path));
}
