import { describe, expect, it } from 'vitest';
import { markdownToPmNode } from '../../src/shared/ydoc.ts';
import type { Node as PmNode } from '@tiptap/pm/model';
import { blockRows, foldRows, hunkStarts } from '../../src/web/history/blockRows.ts';
import { claudeHunks, computeChangeMarks } from '../../src/web/history/changeMarks.ts';
import { inlineDiff, tokenize } from '../../src/web/history/inlineDiff.ts';
import { dayLabel, matchRanges, relativeTime } from '../../src/web/history/format.ts';

const blocks = (md: string) => {
  const list: PmNode[] = [];
  markdownToPmNode(md).forEach((child) => list.push(child));
  return list;
};
const rows = (a: string, b: string) => blockRows(blocks(a), blocks(b), (x, y) => x.eq(y));
const kinds = (a: string, b: string) => rows(a, b).map((row) => row.kind);

describe('blockRows', () => {
  it('pairs a changed block with its old version and keeps the order', () => {
    const result = rows('A\n\nB\n\nC\n', 'A\n\nB2\n\nC\n');
    expect(result).toEqual([
      { kind: 'same', oldIndex: 0, newIndex: 0 },
      { kind: 'changed', oldIndex: 1, newIndex: 1 },
      { kind: 'same', oldIndex: 2, newIndex: 2 },
    ]);
  });

  it('reports added and removed blocks with positions', () => {
    expect(kinds('A\n\nB\n\nC\n', 'A\n\nC\n')).toEqual(['same', 'removed', 'same']);
    expect(rows('A\n\nB\n\nC\n', 'A\n\nC\n')[1]).toEqual({ kind: 'removed', oldIndex: 1, before: 1 });
    expect(kinds('A\n\nC\n', 'A\n\nB\n\nC\n')).toEqual(['same', 'added', 'same']);
    expect(kinds('A\n', 'A\n\nB\n')).toEqual(['same', 'added']);
    expect(rows('A\n\nB\n', 'A\n')[1]).toEqual({ kind: 'removed', oldIndex: 1, before: 1 });
  });

  it('aligns several gaps in the middle', () => {
    const result = rows('A\n\nB\n\nC\n\nD\n\nE\n', 'A\n\nX\n\nC\n\nE\n\nF\n');
    expect(result.map((row) => row.kind)).toEqual(['same', 'changed', 'same', 'removed', 'same', 'added']);
    expect(result[1]).toMatchObject({ oldIndex: 1, newIndex: 1 });
    expect(result[3]).toMatchObject({ oldIndex: 3, before: 3 });
    expect(result[4]).toMatchObject({ oldIndex: 4, newIndex: 3 });
  });

  it('folds long unchanged runs and finds hunks', () => {
    const old = Array.from({ length: 10 }, (_, i) => `P${i}`).join('\n\n') + '\n';
    const next = old.replace('P5', 'P5x');
    const result = rows(old, next);
    expect(hunkStarts(result)).toEqual([5]);
    const items = foldRows(result, 1);
    expect(items.map((item) => (item.type === 'fold' ? `fold${item.rows.length}` : item.row.kind))).toEqual(['fold4', 'same', 'changed', 'same', 'fold3']);
  });
});

describe('computeChangeMarks', () => {
  it('marks Claude changes and separates later user edits', () => {
    const base = markdownToPmNode('# T\n\nOne\n\nTwo\n\nThree\n');
    const claude = markdownToPmNode('# T\n\nOne changed\n\nThree\n');
    const current = markdownToPmNode('# T\n\nOne changed\n\nThree\n\nMine\n');
    const marks = computeChangeMarks(base, claude, current);
    expect(marks.blocks.map((block) => [block.kind, block.by])).toEqual([
      ['changed', 'claude'],
      ['added', 'user'],
    ]);
    expect(marks.removed).toHaveLength(1);
    expect(marks.removed[0].by).toBe('claude');
    expect(marks.removed[0].blocks[0].textContent).toBe('Two');
    expect(marks.blocks[0].oldBlock?.textContent).toBe('One');
    expect(current.nodeAt(marks.blocks[0].pos)?.textContent).toBe('One changed');
    // changed "One" and the removal of "Two" are one hunk; "Mine" is the user's own.
    expect(claudeHunks(marks)).toHaveLength(1);
    expect(marks.hunks).toHaveLength(2);
  });

  it('finds nothing for equal documents and ignores a trailing empty paragraph', () => {
    const md = '# T\n\n- a\n- b\n';
    const current = markdownToPmNode(md);
    const withTrailing = current.type.create(null, [...blocks(md), current.type.schema.nodes.paragraph.create()]);
    expect(computeChangeMarks(markdownToPmNode(md), null, withTrailing).hunks).toEqual([]);
  });

  it('stays fast on a long document', () => {
    const parts: string[] = [];
    for (let i = 0; i < 300; i++) parts.push(`## Abschnitt ${i}`, `Absatz ${i} lorem ipsum dolor sit amet.`, `- eins ${i}\n- zwei ${i}`);
    const old = parts.join('\n\n') + '\n';
    const next = old.replace('Absatz 150 lorem', 'Absatz 150 geändert lorem').replace('## Abschnitt 20\n', '## Abschnitt 20 neu\n');
    const base = markdownToPmNode(old);
    const current = markdownToPmNode(next);
    const started = performance.now();
    const marks = computeChangeMarks(base, base, current);
    expect(performance.now() - started).toBeLessThan(200);
    expect(marks.blocks).toHaveLength(2);
  });
});

describe('inlineDiff', () => {
  it('produces merge operations and ranges', () => {
    const diff = inlineDiff('the port is 520 per manual', 'the port is 521 per manual');
    expect(diff.merged).toEqual([
      { type: 'insert', at: 12, text: '520' },
      { type: 'mark', from: 12, to: 15 },
    ]);
    expect(diff.removedRanges).toEqual([[12, 15]]);
    expect(diff.addedRanges).toEqual([[12, 15]]);
    expect(diff.ratio).toBeGreaterThan(0);
    expect(diff.ratio).toBeLessThan(0.3);
    expect(inlineDiff('abc', 'abc').ratio).toBe(0);
  });
});

describe('format', () => {
  it('finds query words case- and accent-insensitively', () => {
    expect(matchRanges('Größe und Grosse', 'grosse')).toEqual([[10, 16]]);
    expect(matchRanges('Wartezeit der Anrufe', 'anruf wartezeit')).toEqual([
      [0, 9],
      [14, 19],
    ]);
  });

  it('formats relative times and day labels', () => {
    const now = new Date(2026, 11, 7, 15, 0);
    expect(relativeTime(new Date(2026, 11, 7, 14, 58).toISOString(), now)).toBe('vor 2 Min.');
    expect(relativeTime(new Date(2026, 11, 6, 9, 5).toISOString(), now)).toBe('gestern, 09:05');
    expect(dayLabel(new Date(2026, 11, 7, 1).toISOString(), now)).toBe('Heute');
  });
});

describe('inlineDiff coalescing', () => {
  it('replaces whole numbers instead of interleaving digits', () => {
    const diff = inlineDiff('boost 1.5 x', 'boost 2.0 x');
    expect(diff.merged).toEqual([
      { type: 'insert', at: 6, text: '1.5' },
      { type: 'mark', from: 6, to: 9 },
    ]);
  });
});

describe('inlineDiff at token granularity', () => {
  const replaced = (a: string, b: string) => {
    const diff = inlineDiff(a, b);
    return { removed: diff.removedRanges.map(([f, t]) => a.slice(f, t)), added: diff.addedRanges.map(([f, t]) => b.slice(f, t)) };
  };

  it('keeps numbers with separators atomic', () => {
    expect(tokenize('2.50 und 1,234.5 sowie 12\u00a0345')).toEqual(['2.50', ' ', 'und', ' ', '1,234.5', ' ', 'sowie', ' ', '12\u00a0345']);
    expect(replaced('Wert 2.0 ok', 'Wert 2.50 ok')).toEqual({ removed: ['2.0'], added: ['2.50'] });
    expect(replaced('Limit 265 s', 'Limit 488 s')).toEqual({ removed: ['265'], added: ['488'] });
    expect(replaced('Preis 1.234,5 EUR', 'Preis 1.234,6 EUR')).toEqual({ removed: ['1.234,5'], added: ['1.234,6'] });
  });

  it('keeps identifiers and words atomic', () => {
    expect(replaced('see foo.barBaz now', 'see foo.barQux now')).toEqual({ removed: ['foo.barBaz'], added: ['foo.barQux'] });
    expect(replaced('use snake_case here', 'use snake_cased here')).toEqual({ removed: ['snake_case'], added: ['snake_cased'] });
    expect(replaced('ein Haus', 'ein Hauses')).toEqual({ removed: ['Haus'], added: ['Hauses'] });
  });

  it('puts the removal before the addition, nothing interleaved', () => {
    expect(inlineDiff('boost 265 x', 'boost 488 x').merged).toEqual([
      { type: 'insert', at: 6, text: '265' },
      { type: 'mark', from: 6, to: 9 },
    ]);
    const diff = inlineDiff('alt neu', 'alt');
    expect(diff.addedRanges).toEqual([]);
    expect(diff.removedRanges).toEqual([[3, 7]]);
  });
});
