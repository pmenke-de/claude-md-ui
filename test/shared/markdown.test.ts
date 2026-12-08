import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalize, parseMarkdown, parseMarkdownWithLines, serializeMarkdown } from '../../src/shared/markdown.ts';
import { roundTripProblems } from '../helpers/roundtrip.ts';

const fixtureDir = join(import.meta.dirname, '../fixtures');
const fixtures = readdirSync(fixtureDir).filter((name) => name.endsWith('.md'));

describe('fixtures', () => {
  it.each(fixtures)('%s round-trips without loss and idempotently', (name) => {
    expect(roundTripProblems(readFileSync(join(fixtureDir, name), 'utf8'))).toEqual([]);
  });

  it('keeps a canonical document byte-identical', () => {
    const md = readFileSync(join(fixtureDir, 'canonical.md'), 'utf8');
    expect(canonicalize(md)).toBe(md);
  });
});

/** Canonical form of `md` must be `md` itself. */
const stable = (md: string) => expect(canonicalize(md)).toBe(md);

describe('escaping', () => {
  it('does not escape underscores, stars or brackets in prose', () => {
    stable('db.table_x, snake_case_name and CONSTANT_VALUE in a * b with [x] and R&D\n');
  });

  it('keeps escapes that carry meaning', () => {
    stable('\\*not emphasis\\* and \\_not\\_ either\n');
    stable('\\# not a heading\n');
    stable('\\- not a list\n');
    expect(canonicalize('&amp;lt; stays entity text\n')).toBe('\\&lt; stays entity text\n');
  });

  it('keeps special characters and quotes as written', () => {
    stable('„Zitat“ ‚einfach‘ äöüß – … 2 < 3 > 1 | pipe\n');
  });

  it('keeps bare URLs and e-mail addresses bare', () => {
    stable('see https://example.com/a_b_c and someone@example.com\n');
  });

  it('keeps paragraphs that only look like markup', () => {
    for (const md of ['2 * 3 * 4\n', 'price: 5 *\n', 'a [b] (c)\n', '~approx 5~ min\n']) {
      expect(parseMarkdown(canonicalize(md))).toEqual(parseMarkdown(md));
    }
  });
});

describe('opaque content', () => {
  it('keeps front matter byte-identical', () => {
    const front = '---\ntitle: "x"\nlist: [a, b]\nnested:\n  key: value # comment\n---\n';
    expect(canonicalize(`${front}\n# Title\n`).startsWith(front)).toBe(true);
    expect(parseMarkdown(front).content?.[0]).toMatchObject({ type: 'rawBlock', attrs: { kind: 'frontmatter' } });
  });

  it('keeps html blocks and inline html verbatim', () => {
    stable('<div class="x">\n  raw <b>html</b>   spacing\n</div>\n');
    stable('<!-- comment\nover lines -->\n');
    stable('Press <kbd>Ctrl</kbd>+<kbd>C</kbd>.\n');
  });

  it('keeps footnotes, definitions and reference links', () => {
    stable('Text[^1] and [ref][r].\n\n[^1]: Note *with* emphasis.\n    continued\n\n[r]: https://example.com "T"\n');
  });

  it('keeps wiki links, embeds and callouts', () => {
    stable('[[Page]], [[Page#Head|alias]], ![[img.png]]\n');
    stable('> [!note] Title\n> Body with [[Link]]. Second line.\n');
    expect(canonicalize('> [!note] Title\n> Body\n> wrapped\n')).toBe('> [!note] Title\n> Body wrapped\n');
    expect(canonicalize('> [!tip]\n> Body\nlazy\n')).toBe('> [!tip]\n> Body lazy\n');
    stable('> [!warning]- Folded\n> Body.\n');
    expect(parseMarkdown('[[Page|alias]]\n').content?.[0].content?.[0]).toMatchObject({
      type: 'rawInline',
      attrs: { kind: 'wikilink', source: '[[Page|alias]]' },
    });
  });

  it('keeps unescaped wiki-link pipes inside table cells', () => {
    stable('| A | B |\n|---|---|\n| [[Page|alias]] | [[Other\\|x]] |\n');
  });

  it('keeps raw blocks inside lists', () => {
    stable('- item\n\n  <div>\n  raw\n  </div>\n\n- next\n');
  });
});

describe('structures', () => {
  it('handles tables with inline formatting, alignment and escaped pipes', () => {
    stable('| L | C | R |\n|:---|:---:|---:|\n| **b** *i* | `a\\|b` | [l](x.md "t") |\n| esc \\| pipe | ~~s~~ | |\n');
  });

  it('handles nested lists mixing bullets, numbers and tasks', () => {
    stable('- a\n  1. one\n  2. two\n     - [ ] open\n     - [x] done\n- [ ] task in bullet list\n\n3. three\n4. [x] four\n');
  });

  it('handles code fences containing backticks and Markdown', () => {
    stable('````md\n```js\nx\n```\n# not heading\n````\n');
    stable('```kotlin title="x"\nval a = 1\n```\n');
  });

  it('handles hard breaks, titles and images', () => {
    stable('line\\\nnext\n');
    expect(canonicalize('line  \nnext\n')).toBe('line\\\nnext\n');
    stable('[t](https://x.org "Title") ![alt](a/b.png "T")\n');
  });

  it('keeps loose lists loose and tight lists tight', () => {
    stable('- a\n- b\n');
    stable('- a\n\n- b\n');
  });

  it('reports source lines of top-level blocks', () => {
    expect(parseMarkdownWithLines('# A\n\ntext\nmore\n\n- x\n').blockLines).toEqual([1, 3, 6]);
  });
});

describe('editor output', () => {
  it('drops empty paragraphs and writes marks around whitespace correctly', () => {
    const md = serializeMarkdown({
      type: 'doc',
      content: [
        { type: 'paragraph' },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'a ' },
            { type: 'text', text: 'bold ', marks: [{ type: 'bold' }] },
            { type: 'text', text: 'end' },
          ],
        },
        { type: 'paragraph' },
      ],
    });
    expect(md).toBe('a **bold** end\n');
  });

  it('nests links and formatting by run length', () => {
    const link = { type: 'link', attrs: { href: 'x.md' } };
    const md = serializeMarkdown({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'bold', marks: [link, { type: 'bold' }] },
            { type: 'text', text: ' rest', marks: [link] },
            { type: 'text', text: ' and ' },
            { type: 'text', text: 'code', marks: [link, { type: 'code' }] },
          ],
        },
      ],
    });
    expect(md).toBe('[**bold** rest](x.md) and [`code`](x.md)\n');
  });

  it('writes table cells with several paragraphs and hard breaks as <br>', () => {
    const cell = (content: object[]) => ({ type: 'tableCell', content });
    const md = serializeMarkdown({
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            { type: 'tableRow', content: [{ type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'H' }] }] }] },
            {
              type: 'tableRow',
              content: [
                cell([
                  { type: 'paragraph', content: [{ type: 'text', text: 'a' }, { type: 'hardBreak' }, { type: 'text', text: 'b' }] },
                  { type: 'paragraph', content: [{ type: 'text', text: 'c' }] },
                ]),
              ],
            },
          ],
        },
      ],
    });
    expect(md).toBe('| H |\n|---|\n| a<br>b<br>c |\n');
  });

  it('serialises an empty document as an empty string', () => {
    expect(serializeMarkdown({ type: 'doc', content: [{ type: 'paragraph' }] })).toBe('');
    expect(canonicalize('')).toBe('');
  });
});

describe('soft line breaks', () => {
  const canon = (md: string) => canonicalize(md);
  it('joins wrapped lines with a single space', () => {
    expect(canon('one \ntwo\n   three\n')).toBe('one two three\n');
    expect(canon('Setext\nheading\n===\n')).toBe('# Setext heading\n');
  });
  it('joins around inline code, links and emphasis', () => {
    expect(canon('a\n`code\nspan` b\n*em*\nc [link\ntext](x.md)\n**bold\ntext**\n')).toBe('a `code span` b *em* c [link text](x.md) **bold text**\n');
  });
  it('joins inside list items and blockquotes, including lazy continuation', () => {
    expect(canon('- item\n  wrapped\nlazy\n')).toBe('- item wrapped lazy\n');
    expect(canon('> quote\n> wrapped\nlazy\n')).toBe('> quote wrapped lazy\n');
  });
  it('needs no escapes for joined lines that looked like block starts', () => {
    expect(canon('a\n2) b\n')).toBe('a 2) b\n');
    expect(canon('a\n\\- b\n')).toBe('a - b\n');
    expect(canon('a\n\\# b\n')).toBe('a # b\n');
    expect(canon('a\n\\> b\n')).toBe('a > b\n');
  });
  it('keeps hard breaks and code blocks', () => {
    expect(canon('a\\\nb\n')).toBe('a\\\nb\n');
    expect(canon('a  \nb\n')).toBe('a\\\nb\n');
    expect(canon('```\na\nb\n```\n')).toBe('```\na\nb\n```\n');
    expect(canon('<div>\na\nb\n</div>\n')).toBe('<div>\na\nb\n</div>\n');
  });
  it('produces no text node with a newline', () => {
    const doc = parseMarkdown('a\nb *c\nd*\n');
    expect(JSON.stringify(doc)).not.toContain('\\n');
  });
});

describe('edge whitespace', () => {
  const para = (text: string, type = 'paragraph', attrs?: Record<string, unknown>) => ({ type: 'doc', content: [{ type, ...(attrs ? { attrs } : {}), content: [{ type: 'text', text }] }] });

  it('does not write entities for spaces at the edges of headings and paragraphs', () => {
    expect(serializeMarkdown(para(' Text ', 'heading', { level: 2 }) as never)).toBe('## Text\n');
    expect(serializeMarkdown(para('a  ') as never)).toBe('a\n');
    expect(serializeMarkdown(para(' a b ') as never)).toBe('a b\n');
  });

  it('trims across emptied text nodes and keeps inner and code spaces', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 1 },
          content: [
            { type: 'text', text: ' ' },
            { type: 'text', text: ' a  b', marks: [{ type: 'bold' }] },
            { type: 'text', text: ' x ', marks: [{ type: 'code' }] },
            { type: 'text', text: ' ' },
          ],
        },
      ],
    };
    expect(serializeMarkdown(doc as never)).toBe('# **a  b**`  x  `\n');
  });

  it('is idempotent for entity-spaced input', () => {
    const md = '| a | b |\n|---|---|\n| &#x20;c | d&#x20; |\n';
    const once = canonicalize(md);
    expect(once).not.toContain('&#x20;');
    expect(canonicalize(once)).toBe(once);
    const heading = canonicalize('## &#x20;Text&#x20;\n');
    expect(heading).toBe('## Text\n');
    expect(canonicalize(heading)).toBe(heading);
  });
});
