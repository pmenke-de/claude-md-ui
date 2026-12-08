import { type MouseEvent, useSyncExternalStore } from 'react';

/**
 * Minimal history-based routing. URLs: `/d/<path>#<heading-slug>` (document),
 * `/activity`, `/search?q=`. `navigate` pushes a history entry; components read the
 * current location through {@link useLocation}.
 */

const NAVIGATE_EVENT = 'cmu:navigate';

export interface AppLocation {
  pathname: string;
  search: string;
  hash: string;
  /** Changes on every navigation, also when only the hash is set to the same value again. */
  key: number;
}

let key = 0;
let current = read();

function read(): AppLocation {
  return { pathname: window.location.pathname, search: window.location.search, hash: window.location.hash, key: key++ };
}

function update() {
  current = read();
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
}

window.addEventListener('popstate', update);

export function navigate(url: string, options: { replace?: boolean } = {}): void {
  if (options.replace) window.history.replaceState(null, '', url);
  else window.history.pushState(null, '', url);
  update();
}

export function useLocation(): AppLocation {
  return useSyncExternalStore(
    (onChange) => {
      window.addEventListener(NAVIGATE_EVENT, onChange);
      return () => window.removeEventListener(NAVIGATE_EVENT, onChange);
    },
    () => current,
  );
}

export function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export function docUrl(path: string, slug?: string | null): string {
  return '/d/' + encodePath(path) + (slug ? '#' + encodeURIComponent(slug) : '');
}

/** Document path from a `/d/...` pathname, or null. */
export function docPathFromPathname(pathname: string): string | null {
  if (!pathname.startsWith('/d/')) return null;
  try {
    return pathname.slice(3).split('/').map(decodeURIComponent).join('/');
  } catch {
    return null;
  }
}

export function slugFromHash(hash: string): string | null {
  if (!hash || hash === '#') return null;
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return hash.slice(1);
  }
}

/** Click handler helper for <a> elements that should navigate inside the app. */
export function handleLinkClick(event: MouseEvent<HTMLAnchorElement>): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  navigate(event.currentTarget.getAttribute('href') ?? '/');
}
