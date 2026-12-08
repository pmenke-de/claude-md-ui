import { describe, expect, it } from 'vitest';
import { EditorState } from '@tiptap/pm/state';
import type { Node as PmNode } from '@tiptap/pm/model';
import { serializeMarkdown } from '../../src/shared/markdown.ts';
import { markdownToPmNode } from '../../src/shared/ydoc.ts';
import { alignChildren } from '../../src/web/history/childRows.ts';
import { claudeHunks, computeChangeMarks } from '../../src/web/history/changeMarks.ts';
import { applyRejections, claudeRejections, isCurrent, rejectionFor, rejectionLabel, resolveRejections } from '../../src/web/history/rejectChanges.ts';

const doc = (md: string) => markdownToPmNode(md);
const md = (node: PmNode) => serializeMarkdown(node.toJSON());

const table = (rows: string[][]) => ['| Name | Wert | Notiz |', '|---|---|---|', ...rows.map((row) => `| ${row.join(' | ')} |`)].join('\n') + '\n';
const baseRows = [
  ['A1', '10', 'eins'],
  ['A2', '20', 'zwei'],
  ['A3', '30', 'drei'],
  ['A4', '40', 'vier'],
  ['A5', '50', 'fünf'],
];

/** Applies every Claude rejection and returns the resulting Markdown. */
function rejectAll(base: PmNode, current: PmNode): string {
  const state = EditorState.create({ doc: current });
  const { rejections } = claudeRejections(computeChangeMarks(base, null, current));
  const tr = state.tr;
  expect(applyRejections(state, tr, rejections)).toBe(rejections.length);
  return md(tr.doc);
}

describe('change marks in tables', () => {
  const base = doc(`# T\n\n${table(baseRows)}`);

  it('marks only the changed row and its changed cell', () => {
    const rows = baseRows.map((row) => [...row]);
    rows[2][1] = '31';
    const current = doc(`# T\n\n${table(rows)}`);
    const marks = computeChangeMarks(base, null, current);
    expect(marks.blocks).toHaveLength(1);
    const [mark] = marks.blocks;
    expect(mark).toMatchObject({ unit: 'row', kind: 'changed', cells: [1] });
    expect(current.nodeAt(mark.pos)?.type.name).toBe('tableRow');
    expect(current.nodeAt(mark.pos)?.textContent).toContain('31');
    expect(mark.oldBlock?.textContent).toContain('30');
    expect(mark.container?.type.name).toBe('table');
    expect(rejectionLabel(mark)).toBe('Änderung zurücknehmen');
  });

  it('marks added rows, shows removed rows between rows, and treats a reorder as removed + added', () => {
    const rows = [baseRows[0], baseRows[2], baseRows[1], baseRows[4], ['A6', '60', 'sechs']];
    const current = doc(`# T\n\n${table(rows)}`);
    const marks = computeChangeMarks(base, null, current);
    // One of the swapped rows is matched; the other moved (removed at its old place, added at the new one).
    const moved = marks.blocks[0].node.firstChild?.textContent;
    expect(['A2', 'A3']).toContain(moved);
    expect(marks.blocks.map((block) => `${block.kind}:${block.node.firstChild?.textContent}`)).toEqual([`added:${moved}`, 'added:A6']);
    expect(marks.removed.flatMap((marker) => marker.blocks.map((row) => `${marker.unit}:${row.firstChild?.textContent}`)).sort()).toEqual([`row:${moved}`, 'row:A4']);
    expect(rejectionLabel(marks.blocks[1])).toBe('Zeile entfernen');
    expect(rejectionLabel(marks.removed[0])).toBe('Wieder einfügen');
    expect(rejectAll(base, current)).toBe(md(base));
  });

  it('pairs an edited key cell positionally and an edited row by its first cell', () => {
    const rows = baseRows.map((row) => [...row]);
    rows[1][0] = 'A2x';
    rows.splice(3, 1);
    rows[3][2] = 'FÜNF';
    const current = doc(`# T\n\n${table(rows)}`);
    const marks = computeChangeMarks(base, null, current);
    expect(marks.blocks.map((block) => [block.kind, block.cells])).toEqual([
      ['changed', [0]],
      ['changed', [2]],
    ]);
    expect(marks.removed).toHaveLength(1);
    expect(claudeHunks(marks)).toHaveLength(2);
    expect(rejectAll(base, current)).toBe(md(base));
  });

  it('falls back to the whole table for header and column changes', () => {
    const header = doc(`# T\n\n${table(baseRows).replace('| Name |', '| Name neu |')}`);
    expect(computeChangeMarks(base, null, header).blocks.map((block) => block.unit)).toEqual(['block']);
    const column = doc(`# T\n\n| Name | Wert |\n|---|---|\n| A1 | 10 |\n`);
    expect(computeChangeMarks(base, null, column).blocks.map((block) => block.unit)).toEqual(['block']);
  });

  it('attributes rows to the user at row granularity', () => {
    const claudeRows = baseRows.map((row) => [...row]);
    claudeRows[0][1] = '11';
    const claude = doc(`# T\n\n${table(claudeRows)}`);
    const userRows = claudeRows.map((row) => [...row]);
    userRows[3][1] = '44';
    const current = doc(`# T\n\n${table(userRows)}`);
    const marks = computeChangeMarks(base, claude, current);
    expect(marks.blocks.map((block) => [block.node.firstChild?.textContent, block.by])).toEqual([
      ['A1', 'claude'],
      ['A4', 'user'],
    ]);
    expect(claudeHunks(marks)).toHaveLength(1);
  });
});

describe('change marks in lists and quotes', () => {
  const items = Array.from({ length: 8 }, (_, i) => `- Punkt ${i}`);
  const listMd = (lines: string[]) => `# L\n\n${lines.join('\n')}\n\nEnde\n`;

  it('marks changed items one by one', () => {
    const changed = [...items];
    changed[1] = '- Punkt 1 geändert';
    changed[6] = '- Punkt 6 geändert';
    const base = doc(listMd(items));
    const current = doc(listMd(changed));
    const marks = computeChangeMarks(base, null, current);
    expect(marks.blocks.map((block) => [block.unit, block.kind, block.node.textContent])).toEqual([
      ['item', 'changed', 'Punkt 1 geändert'],
      ['item', 'changed', 'Punkt 6 geändert'],
    ]);
    expect(claudeHunks(marks)).toHaveLength(2);
    expect(rejectAll(base, current)).toBe(md(base));
  });

  it('labels a ticked task and recurses into nested lists', () => {
    const base = doc('- [ ] eins\n- [ ] zwei\n- [ ] drei\n\n- oben\n  - innen a\n  - innen b\n- unten\n');
    const current = doc('- [ ] eins\n- [x] zwei\n- [ ] drei\n\n- oben\n  - innen a\n  - innen b neu\n  - innen c\n- unten\n');
    const marks = computeChangeMarks(base, null, current);
    expect(marks.blocks.map((block) => [block.kind, block.unit, block.task ?? null, block.node.textContent])).toEqual([
      ['changed', 'item', 'checked', 'zwei'],
      ['changed', 'item', null, 'innen b neu'],
      ['added', 'item', null, 'innen c'],
    ]);
    expect(rejectionLabel(marks.blocks[2])).toBe('Punkt entfernen');
    expect(rejectAll(base, current)).toBe(md(base));
  });

  it('removed items are markers between items; re-inserting restores them', () => {
    const base = doc(listMd(items));
    const current = doc(listMd(items.filter((_item, index) => index !== 3 && index !== 4)));
    const marks = computeChangeMarks(base, null, current);
    expect(marks.blocks).toHaveLength(0);
    expect(marks.removed).toHaveLength(1);
    expect(marks.removed[0]).toMatchObject({ unit: 'item' });
    expect(marks.removed[0].blocks.map((item) => item.textContent)).toEqual(['Punkt 3', 'Punkt 4']);
    expect(marks.removed[0].before?.textContent).toBe('Punkt 2');
    expect(rejectAll(base, current)).toBe(md(base));
  });

  it('compares the blocks of a blockquote (callout)', () => {
    const base = doc('> [!NOTE]\n> Erster Absatz.\n>\n> Zweiter Absatz.\n>\n> Dritter Absatz.\n');
    const current = doc('> [!NOTE]\n> Erster Absatz.\n>\n> Zweiter Absatz, geändert.\n>\n> Dritter Absatz.\n');
    const marks = computeChangeMarks(base, null, current);
    expect(marks.blocks.map((block) => [block.unit, block.node.textContent])).toEqual([['block', 'Zweiter Absatz, geändert.']]);
    expect(current.resolve(marks.blocks[0].pos).parent.type.name).toBe('blockquote');
    expect(rejectAll(base, current)).toBe(md(base));
  });
});

describe('rejections against a concurrently changed document', () => {
  const base = doc(`# T\n\nIntro\n\n${table(baseRows)}\nSchluss\n`);
  const rows = baseRows.map((row) => [...row]);
  rows[2][1] = '31';
  rows.splice(4, 1);
  const current = doc(`# T\n\nIntro\n\n${table(rows)}\nSchluss\n`);
  const marks = computeChangeMarks(base, null, current);
  /** The same document after a remote insertion above the table (marks not yet recomputed). */
  const moved = doc(`# T\n\nIntro\n\nEin neuer Absatz von woanders.\n\n${table(rows)}\nSchluss\n`);

  it('detects stale targets and skips them', () => {
    const restore = rejectionFor(marks.blocks[0]);
    const insert = rejectionFor(marks.removed[0]);
    expect(isCurrent(current, restore)).toBe(true);
    expect(isCurrent(moved, restore)).toBe(false);
    expect(isCurrent(moved, insert)).toBe(false);
    const state = EditorState.create({ doc: moved });
    expect(applyRejections(state, state.tr, [restore, insert])).toBe(0);
  });

  it('re-resolves by content after recomputing and applies at the right place', () => {
    let recomputed = 0;
    const resolved = resolveRejections(moved, [rejectionFor(marks.blocks[0]), rejectionFor(marks.removed[0])], () => {
      recomputed++;
      return computeChangeMarks(base, null, moved);
    });
    expect(recomputed).toBe(1);
    expect(resolved).not.toBeNull();
    const state = EditorState.create({ doc: moved });
    const tr = state.tr;
    expect(applyRejections(state, tr, resolved!)).toBe(2);
    expect(md(tr.doc)).toBe(md(doc(`# T\n\nIntro\n\nEin neuer Absatz von woanders.\n\n${table(baseRows)}\nSchluss\n`)));
  });

  it('aborts when the target itself changed meanwhile', () => {
    const edited = doc(`# T\n\nIntro\n\nNeu.\n\n${table(rows).replace('| 31 |', '| 32 |')}\nSchluss\n`);
    expect(resolveRejections(edited, [rejectionFor(marks.blocks[0])], () => computeChangeMarks(base, null, edited))).toBeNull();
  });

  it('checks the neighbours of an insertion even when the position still fits', () => {
    // A remote edit replaced the row after the removal point with one of the same size.
    const swapped = doc(`# T\n\nIntro\n\n${table(rows).replace('| A4 | 40 | vier |', '| B4 | 40 | vier |')}\nSchluss\n`);
    const insert = rejectionFor(marks.removed[0]);
    expect(swapped.content.size).toBe(current.content.size);
    expect(isCurrent(swapped, insert)).toBe(false);
  });
});

describe('alignChildren', () => {
  it('returns null for different list types', () => {
    expect(alignChildren(doc('- a\n').firstChild!, doc('1. a\n').firstChild!)).toBeNull();
  });
});

describe('performance of finer marks', () => {
  const rowCount = 300;
  const bigTable = (change: (rows: string[][]) => void) => {
    const rows = Array.from({ length: rowCount }, (_, i) => [`K${i}`, `${i * 3}`, `Annahme ${i} lorem ipsum dolor`]);
    change(rows);
    return table(rows);
  };
  const bigList = (change: (items: string[]) => void) => {
    const items = Array.from({ length: rowCount }, (_, i) => `- Punkt ${i} mit etwas Text, damit es realistisch ist`);
    change(items);
    return items.join('\n') + '\n';
  };

  it('stays fast on a 300-row table and a 300-item list', () => {
    const old = `# Groß\n\n${bigTable(() => {})}\n${bigList(() => {})}`;
    const next = `# Groß\n\n${bigTable((rows) => {
      rows[10][1] = 'x';
      rows.splice(150, 1);
      rows[290][2] = 'neu';
    })}\n${bigList((items) => {
      items[5] += ' geändert';
      items.splice(200, 0, '- eingefügt');
      items[280] = '- [x] erledigt';
    })}`;
    const base = doc(old);
    const current = doc(next);
    computeChangeMarks(base, base, current);
    const started = performance.now();
    const marks = computeChangeMarks(base, base, current);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(150);
    expect(marks.blocks.filter((block) => block.unit === 'row')).toHaveLength(2);
    expect(marks.removed.filter((marker) => marker.unit === 'row')).toHaveLength(1);
    expect(marks.blocks.filter((block) => block.unit === 'item').length).toBeGreaterThanOrEqual(3);
  });
});
