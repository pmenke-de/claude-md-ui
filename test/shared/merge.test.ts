import { describe, expect, it } from 'vitest';
import { parseMarkdown } from '../../src/shared/markdown.ts';
import { mergeMarkdown } from '../../src/shared/merge.ts';

const base = '# Title\n\nAlpha paragraph.\n\nBeta paragraph.\n\nGamma paragraph.\n';

describe('mergeMarkdown', () => {
  it('merges non-overlapping edits cleanly', () => {
    const ours = base.replace('Alpha paragraph.', 'Alpha paragraph, edited in the browser.');
    const theirs = base.replace('Gamma paragraph.', 'Gamma paragraph, edited by Claude.');
    const result = mergeMarkdown(base, ours, theirs);
    expect(result.conflicts).toEqual([]);
    expect(result.merged).toBe(
      '# Title\n\nAlpha paragraph, edited in the browser.\n\nBeta paragraph.\n\nGamma paragraph, edited by Claude.\n',
    );
  });

  it('keeps both sides of overlapping edits, theirs after ours, without markers', () => {
    const ours = base.replace('Beta paragraph.', 'Beta from the browser.');
    const theirs = base.replace('Beta paragraph.', 'Beta from Claude.');
    const result = mergeMarkdown(base, ours, theirs);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toMatchObject({ ours: 'Beta from the browser.', theirs: 'Beta from Claude.' });
    expect(result.merged).toBe(
      '# Title\n\nAlpha paragraph.\n\nBeta from the browser.\n\nBeta from Claude.\n\nGamma paragraph.\n',
    );
    expect(result.merged).not.toMatch(/<<<<<<<|>>>>>>>|=======/);
  });

  it('treats identical changes on both sides as no conflict', () => {
    const changed = base.replace('Beta', 'Delta');
    expect(mergeMarkdown(base, changed, changed)).toEqual({ merged: changed, conflicts: [] });
  });

  it('merges on canonical form, ignoring formatting differences', () => {
    const theirs = base.replace('# Title', 'Title\n=====').replace('Gamma paragraph.', 'Gamma *new*.');
    const result = mergeMarkdown(base, base, theirs);
    expect(result.conflicts).toEqual([]);
    expect(result.merged).toBe('# Title\n\nAlpha paragraph.\n\nBeta paragraph.\n\nGamma *new*.\n');
  });

  it('merges edits of different sentences in the same paragraph word by word', () => {
    const para = 'The default port is 520 according to the manual. Licences are still open. Contact is Sascha.';
    const doc = `# Plan\n\n${para}\n`;
    const ours = doc.replace('Licences are still open.', 'Licences were clarified.');
    const theirs = doc.replace('520', '521');
    const result = mergeMarkdown(doc, ours, theirs);
    expect(result.conflicts).toEqual([]);
    expect(result.merged).toBe('# Plan\n\nThe default port is 521 according to the manual. Licences were clarified. Contact is Sascha.\n');
  });

  it('keeps both versions when both sides edit the same words of a paragraph', () => {
    const doc = '# Plan\n\nThe default port is 520 according to the manual.\n';
    const ours = doc.replace('520', '522');
    const theirs = doc.replace('520', '521');
    const result = mergeMarkdown(doc, ours, theirs);
    expect(result.conflicts).toHaveLength(1);
    expect(result.merged).toBe(
      '# Plan\n\nThe default port is 522 according to the manual.\n\nThe default port is 521 according to the manual.\n',
    );
  });

  describe('keeps the structure around a conflict', () => {
    const table = '| a | b |\n|---|---|\n| 1 | x |\n| 2 | y |\n';
    it('as adjacent rows inside a table', () => {
      const result = mergeMarkdown(table, table.replace('| 1 | x |', '| 1 | USER |'), table.replace('| 1 | x |', '| 1 | CLAUDE |'));
      expect(result.conflicts).toHaveLength(1);
      expect(result.merged).toBe('| a | b |\n|---|---|\n| 1 | USER |\n| 1 | CLAUDE |\n| 2 | y |\n');
      const blocks = parseMarkdown(result.merged).content ?? [];
      expect(blocks.map((block) => block.type)).toEqual(['table']);
      expect(blocks[0].content).toHaveLength(4);
    });

    it('as adjacent items in a tight list', () => {
      const list = '- one\n- two\n- three\n';
      const result = mergeMarkdown(list, list.replace('two', 'two user'), list.replace('- two', '- 2 claude'));
      expect(result.merged).toBe('- one\n- two user\n- 2 claude\n- three\n');
      const lists = parseMarkdown(result.merged).content ?? [];
      expect(lists).toHaveLength(1);
      expect(lists[0]).toMatchObject({ type: 'bulletList', attrs: { spread: false } });
      expect(lists[0].content).toHaveLength(4);
    });

    it('as separate items in a loose list', () => {
      const list = '1. one\n\n2. two\n\n3. three\n';
      const result = mergeMarkdown(list, list.replace('two', 'two user'), list.replace('two', 'two claude'));
      expect(result.merged).toBe('1. one\n\n2. two user\n\n3. two claude\n\n4. three\n');
    });

    it('inside a block quote', () => {
      const quote = '> first\n>\n> second\n>\n> third\n';
      const result = mergeMarkdown(quote, quote.replace('second', 'second user'), quote.replace('second', 'second claude'));
      expect(result.merged).toBe('> first\n>\n> second user\n>\n> second claude\n>\n> third\n');
      expect(parseMarkdown(result.merged).content?.map((block) => block.type)).toEqual(['blockquote']);
    });

    it('as separate paragraphs elsewhere', () => {
      const result = mergeMarkdown('a\n\nb\n\nc\n', 'a\n\nb user\n\nc\n', 'a\n\nb claude\n\nc\n');
      expect(result.merged).toBe('a\n\nb user\n\nb claude\n\nc\n');
    });
  });
});
