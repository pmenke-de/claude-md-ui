import { describe, expect, it } from 'vitest';
import type { Anchor, Thread } from '../../src/shared/api.ts';
import { orderThreads, previewText, relativeTime, reportText, truncate } from '../../src/web/threads/format.ts';

const anchor: Anchor = { relStart: null, relEnd: null, quote: 'x', prefix: '', suffix: '', headingPath: [] };

function thread(id: number, anchored: boolean): Thread {
  return { id, docId: 1, path: 'a.md', status: 'open', anchor: anchored ? anchor : null, createdBy: 'user', createdAt: '', resolvedAt: null, messages: [] };
}

describe('orderThreads', () => {
  it('puts whole-document threads first, then anchored by position, then unresolved/orphaned', () => {
    const ranges = new Map([
      [2, { from: 50, to: 60 }],
      [3, { from: 10, to: 20 }],
      [4, null],
    ]);
    const ordered = orderThreads([thread(4, true), thread(2, true), thread(5, true), thread(1, false), thread(3, true)], ranges);
    expect(ordered.map((t) => t.id)).toEqual([1, 3, 2, 4, 5]);
  });
});

describe('relativeTime', () => {
  const now = new Date('2026-12-07T15:00:00');
  it('formats recent times', () => {
    expect(relativeTime(new Date('2026-12-07T14:59:40').toISOString(), now)).toBe('gerade eben');
    expect(relativeTime(new Date('2026-12-07T14:55:00').toISOString(), now)).toBe('vor 5 Min.');
    expect(relativeTime(new Date('2026-12-07T12:00:00').toISOString(), now)).toBe('vor 3 Std.');
    expect(relativeTime(new Date('2026-12-06T09:30:00').toISOString(), now)).toBe('gestern, 09:30');
  });
});

describe('texts', () => {
  it('confirms what was reported', () => {
    expect(reportText(2, 1)).toBe('2 Nachrichten, 1 geändertes Dokument gemeldet');
    expect(reportText(1, 0)).toBe('1 Nachricht gemeldet');
    expect(reportText(0, 3)).toBe('3 geänderte Dokumente gemeldet');
  });
  it('truncates and previews Markdown', () => {
    expect(truncate('a  b\nc', 10)).toBe('a b c');
    expect(truncate('abcdefghij', 5)).toBe('abcd…');
    expect(previewText('Siehe **fett** und [Link](x.md) `code`')).toBe('Siehe fett und Link code');
  });
});
