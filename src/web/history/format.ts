import type { Author, RevisionInfo } from '../../shared/api.ts';

const KIND_LABEL: Record<string, string> = {
  create: 'Erstellt',
  edit: 'Bearbeitet',
  rename: 'Umbenannt',
  delete: 'Gelöscht',
  restore: 'Wiederhergestellt',
  baseline: 'Ausgangsstand',
  revert: 'Zurückgesetzt',
};

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind;
}

/** The state of a file when the app first saw it: nobody's change. */
export function isBaseline(revision: Pick<RevisionInfo, 'kind'>): boolean {
  return (revision.kind as string) === 'baseline';
}

export function authorLabel(author: Author): string {
  return author === 'claude' ? 'Claude' : 'Du';
}

const dayFormat = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'short' });
const dayYearFormat = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'short', year: 'numeric' });
const timeFormat = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });
const fullFormat = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const groupFormat = new Intl.DateTimeFormat('de-DE', { weekday: 'long', day: 'numeric', month: 'long' });
const groupYearFormat = new Intl.DateTimeFormat('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

const DAY = 24 * 60 * 60 * 1000;

/** Calendar days between `date` and `now` (0 = today, 1 = yesterday). */
export function daysAgo(date: Date, now: Date = new Date()): number {
  return Math.round((startOfDay(now) - startOfDay(date)) / DAY);
}

/** "gerade eben", "vor 5 Min.", "vor 2 Std.", "gestern, 14:32", "3. Dez., 09:10". */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const seconds = Math.round((now.getTime() - date.getTime()) / 1000);
  if (seconds < 45) return 'gerade eben';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `vor ${minutes} Min.`;
  const days = daysAgo(date, now);
  if (days === 0) return `vor ${Math.round(minutes / 60)} Std.`;
  if (days === 1) return `gestern, ${timeFormat.format(date)}`;
  const day = date.getFullYear() === now.getFullYear() ? dayFormat.format(date) : dayYearFormat.format(date);
  return `${day}, ${timeFormat.format(date)}`;
}

/** Short point in time for running text: "14:32", "gestern, 14:32", "3. Dez., 14:32". */
export function shortTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const days = daysAgo(date, now);
  if (days === 0) return timeFormat.format(date);
  if (days === 1) return `gestern, ${timeFormat.format(date)}`;
  const day = date.getFullYear() === now.getFullYear() ? dayFormat.format(date) : dayYearFormat.format(date);
  return `${day}, ${timeFormat.format(date)}`;
}

export function absoluteTime(iso: string): string {
  return fullFormat.format(new Date(iso));
}

export function timeOfDay(iso: string): string {
  return timeFormat.format(new Date(iso));
}

/** Heading for a group of activity entries of one calendar day. */
export function dayLabel(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const days = daysAgo(date, now);
  if (days === 0) return 'Heute';
  if (days === 1) return 'Gestern';
  return (date.getFullYear() === now.getFullYear() ? groupFormat : groupYearFormat).format(date);
}

/** Local calendar day key, for grouping. */
export function dayKey(iso: string): string {
  const date = new Date(iso);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Character ranges of `text` matching any of the words (case- and accent-insensitive). */
export function matchRanges(text: string, query: string): [number, number][] {
  const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const words = query
    .split(/\s+/)
    .map((word) => fold(word.replace(/["*^():]/g, '')))
    .filter((word) => word.length > 0);
  if (!words.length) return [];
  // Folding can change the length of a character; map folded offsets back per character.
  let folded = '';
  const origin: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const part = fold(text[i]);
    for (let k = 0; k < part.length; k++) origin.push(i);
    folded += part;
  }
  origin.push(text.length);
  const ranges: [number, number][] = [];
  for (const word of words) {
    for (let at = folded.indexOf(word); at !== -1; at = folded.indexOf(word, at + word.length)) {
      ranges.push([origin[at], origin[at + word.length - 1] + 1]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}
