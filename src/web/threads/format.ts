import type { Thread } from '../../shared/api.ts';
import type { ResolvedRange } from './store.ts';

const TIME = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });
const DATE = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'short' });
const DATE_YEAR = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'short', year: 'numeric' });
const FULL = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' });

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Short German relative time: "gerade eben", "vor 5 Min.", "vor 2 Std.", "gestern, 14:03", "3. Dez., 14:03". */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const seconds = (now.getTime() - date.getTime()) / 1000;
  if (seconds < 45) return 'gerade eben';
  if (seconds < 3600) return `vor ${Math.max(1, Math.round(seconds / 60))} Min.`;
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (days === 0) return `vor ${Math.round(seconds / 3600)} Std.`;
  if (days === 1) return `gestern, ${TIME.format(date)}`;
  const day = date.getFullYear() === now.getFullYear() ? DATE.format(date) : DATE_YEAR.format(date);
  return `${day}, ${TIME.format(date)}`;
}

export function absoluteTime(iso: string): string {
  return FULL.format(new Date(iso));
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Display order for the threads of one document: unanchored ("whole document") threads
 * first by creation, then anchored threads by their position in the text, then threads whose
 * anchor is not (yet) resolved or orphaned, by creation.
 */
export function orderThreads(threads: readonly Thread[], ranges: ReadonlyMap<number, ResolvedRange | null>): Thread[] {
  const group = (thread: Thread) => {
    if (!thread.anchor) return 0;
    return ranges.get(thread.id) ? 1 : 2;
  };
  return [...threads].sort((a, b) => {
    const ga = group(a);
    const gb = group(b);
    if (ga !== gb) return ga - gb;
    if (ga === 1) {
      const ra = ranges.get(a.id)!;
      const rb = ranges.get(b.id)!;
      if (ra.from !== rb.from) return ra.from - rb.from;
      if (ra.to !== rb.to) return ra.to - rb.to;
    }
    return a.id - b.id;
  });
}

/** Text of the confirmation after reporting to Claude. */
export function reportText(messages: number, changedDocs: number): string {
  const parts: string[] = [];
  if (messages) parts.push(plural(messages, 'Nachricht', 'Nachrichten'));
  if (changedDocs) parts.push(plural(changedDocs, 'geändertes Dokument', 'geänderte Dokumente'));
  return parts.length ? `${parts.join(', ')} gemeldet` : 'Änderungen gemeldet';
}

/** Shortens text for one-line previews (whitespace collapsed). */
export function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1).trimEnd() + '…' : flat;
}

/** Plain-text preview of a Markdown message body. */
export function previewText(markdown: string, max = 140): string {
  const text = markdown
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~#>]+/g, '');
  return truncate(text, max);
}
