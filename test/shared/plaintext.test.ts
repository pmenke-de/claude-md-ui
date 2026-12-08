import { describe, expect, it } from 'vitest';
import { plainLine, searchTerms, snippetAround, termMatches } from '../../src/shared/plaintext.ts';
import { parseMarkdown } from '../../src/shared/markdown.ts';
import { rewriteLinks, splitRelativeHref } from '../../src/shared/relink.ts';

describe('plainLine', () => {
  it('strips block and inline syntax but keeps the words', () => {
    expect(plainLine('## Ziele ##')).toBe('Ziele');
    expect(plainLine('  - [x] **Prio** _hoch_ und `code`')).toBe('Prio hoch und code');
    expect(plainLine('> [!note] Hinweis mit [Link](a.md#x "T") und ![Bild](i.png)')).toBe('Hinweis mit Link und Bild');
    expect(plainLine('| a \\| b | [[Seite|Alias]] | `x|y` |')).toBe('a | b · Alias · x|y');
    expect(plainLine('|---|:---:|')).toBe('');
    expect(plainLine('snake\\_case and \\*not bold\\*')).toBe('snake_case and *not bold*');
    expect(plainLine('1. <b>fett</b> <https://example.com>')).toBe('fett https://example.com');
    expect(plainLine('---')).toBe('');
  });
});

describe('term matching', () => {
  it('matches word prefixes case- and accent-insensitively', () => {
    const text = 'Die Priorität und PRIORITÄT, nicht Apriorität';
    expect(termMatches(text, searchTerms('prioritat'))).toEqual([
      [4, 13],
      [18, 27],
    ]);
    expect(termMatches('Größe', searchTerms('GRÖ'))).toEqual([[0, 3]]);
  });

  it('cuts long text around the first match', () => {
    const text = `${'wort '.repeat(60)}Treffer ${'rest '.repeat(60)}`.trim();
    const { snippet, matches } = snippetAround(text, termMatches(text, ['treffer']), 80);
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet.length).toBeLessThanOrEqual(82);
    expect(matches.map(([a, b]) => snippet.slice(a, b))).toEqual(['Treffer']);
  });
});

describe('rewriteLinks', () => {
  it('rewrites link marks and image sources structurally', () => {
    const doc = parseMarkdown('[a](x.md#h "T") ![i](p.png) [web](https://x.org) [[wiki]]\n');
    const { doc: next, changed } = rewriteLinks(doc, (href) => (splitRelativeHref(href) ? `sub/${href}` : null));
    expect(changed).toBe(2);
    expect(JSON.stringify(next)).toContain('"href":"sub/x.md#h"');
    expect(JSON.stringify(next)).toContain('"src":"sub/p.png"');
    expect(JSON.stringify(next)).toContain('"title":"T"');
    expect(JSON.stringify(doc)).not.toContain('sub/');
  });

  it('only splits relative file targets', () => {
    expect(splitRelativeHref('../a.md?x=1#y')).toEqual({ path: '../a.md', suffix: '?x=1#y' });
    for (const href of ['#top', 'https://x.org/a.md', 'mailto:a@b.c', '/abs.md', '', '//host/a.md']) expect(splitRelativeHref(href), href).toBeNull();
  });
});
