import { describe, expect, it } from 'vitest';
import { compactDiff, diffBlocks, lineStats, unifiedDiff, wordDiff } from '../../src/shared/blockdiff.ts';
import { parseMarkdown } from '../../src/shared/markdown.ts';

describe('diffBlocks', () => {
  it('reports changed, added and removed top-level blocks', () => {
    const oldDoc = parseMarkdown('# A\n\none\n\ntwo\n\nthree\n\nfour\n');
    const newDoc = parseMarkdown('# A\n\none changed\n\ntwo\n\nnew block\n\nthree\n');
    const diff = diffBlocks(oldDoc, newDoc);
    expect(diff.changed).toEqual([1]);
    expect(diff.added).toEqual([3]);
    expect(diff.removed).toHaveLength(1);
    expect(diff.removed[0].index).toBe(5);
    expect(diff.removed[0].block.content?.[0].text).toBe('four');
  });

  it('reports nothing for equal documents', () => {
    const doc = parseMarkdown('a\n\nb\n');
    expect(diffBlocks(doc, doc)).toEqual({ changed: [], added: [], removed: [] });
  });
});

describe('text diffs', () => {
  it('creates unified diffs and line stats', () => {
    const patch = unifiedDiff('a\nb\nc\n', 'a\nB\nc\nd\n', { oldName: 'doc.md', newName: 'doc.md' });
    expect(patch).toContain('--- doc.md');
    expect(patch).toContain('-b\n+B\n');
    expect(lineStats('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual({ added: 2, removed: 1 });
  });

  it('creates word diffs', () => {
    expect(wordDiff('the quick fox', 'the slow fox')).toEqual([
      { value: 'the ', added: false, removed: false },
      { value: 'quick', added: false, removed: true },
      { value: 'slow', added: true, removed: false },
      { value: ' fox', added: false, removed: false },
    ]);
  });
});

describe('compactDiff', () => {
  const sentence = 'The default port is 520 according to the manual and all clients on the internal network use it. ';
  const long = `${sentence.repeat(3)}The licence question is still open.`;

  it('shows a changed long line as word-level regions with context', () => {
    const changed = long.replace('520', '521').replace('still open', 'settled');
    const diff = compactDiff(`# T\n\n${long}\n\nshort\n`, `# T\n\n${changed}\n\nshorter\n`, { oldName: 'x.md', newName: 'x.md' });
    const lines = diff.split('\n');
    expect(lines.slice(0, 2)).toEqual(['--- x.md', '+++ x.md']);
    const compact = lines.filter((line) => line.startsWith('~ '));
    expect(compact).toEqual([
      '~ The default port is [-520-]{+521+} according to the manual and all…',
      '~ …use it. The licence question is [-still open-]{+settled+}.',
    ]);
    expect(diff).not.toContain(`-${long}`);
    expect(lines).toContain('-short');
    expect(lines).toContain('+shorter');
  });

  it('keeps short lines as a normal unified diff', () => {
    expect(compactDiff('a\nb\n', 'a\nc\n')).toContain('-b\n+c\n');
    expect(compactDiff('same\n', 'same\n')).toBe('');
  });
});
