import { Node as PmNode } from '@tiptap/pm/model';
import { describe, expect, it } from 'vitest';
import { getEditorSchema } from '../../src/shared/extensions.ts';
import {
  canonicalize,
  type JSONContent,
  MARKDOWN_LIMITS,
  MarkdownLimitError,
  parseMarkdown,
  serializeMarkdown,
} from '../../src/shared/markdown.ts';
import { rewriteLinks } from '../../src/shared/relink.ts';
import { applyMarkdownToYDoc, markdownToYDoc, yDocToMarkdown } from '../../src/shared/ydoc.ts';
import { roundTripProblems } from '../helpers/roundtrip.ts';

/** Marks on inline atoms that the parser produced (must be none: Yjs drops them). */
function atomMarks(node: JSONContent, out: string[] = []): string[] {
  if ((node.type === 'image' || node.type === 'rawInline') && node.marks?.length) out.push(JSON.stringify(node));
  for (const child of node.content ?? []) atomMarks(child, out);
  return out;
}

const viaYjs = (md: string) => yDocToMarkdown(markdownToYDoc(md));

describe('marks around inline atoms', () => {
  const cases = [
    '[![CI](https://x/badge.svg)](https://x/actions) [![npm](https://y.svg)](https://npm)\n',
    '**see [[Other]]**\n',
    '[text ![a](b.png) more](http://x)\n',
    '~~![a](b)~~\n',
    '[a[^1]](u)\n\n[^1]: n\n',
    '**a <br> b**\n',
    '**![a](b.png)**\n',
    '| a |\n|---|\n| [![i](p.png)](u) |\n',
    '[a [[b]] c](u)\n',
    '[![a][i]](u)\n\n[i]: p.png\n',
    '# [![a](b)](u "T")\n',
    '> [!note] **Title [[X]]**\n> body\n',
    '- [ ] *task with ![i](i.png) image*\n',
  ];

  it.each(cases)('keep their marks through the Yjs round trip: %j', (md) => {
    expect(atomMarks(parseMarkdown(md))).toEqual([]);
    expect(canonicalize(md)).toBe(md);
    expect(viaYjs(md)).toBe(md);
    expect(roundTripProblems(md)).toEqual([]);
  });

  it('store a link around an image as image attributes', () => {
    const image = parseMarkdown('[![CI](b.svg "B")](https://ci "Run")\n').content?.[0].content?.[0];
    expect(image).toEqual({
      type: 'image',
      attrs: { src: 'b.svg', alt: 'CI', title: 'B', linkHref: 'https://ci', linkTitle: 'Run' },
    });
  });

  it('store emphasis around an atom as a formatting attribute', () => {
    const raw = parseMarkdown('***~~[[X]]~~***\n').content?.[0].content?.[0];
    expect(raw?.attrs).toMatchObject({ kind: 'wikilink', source: '[[X]]', formatting: 'bold italic strike' });
  });

  it('write a link spanning text and linked images as one link', () => {
    const link = { type: 'link', attrs: { href: 'u', title: null } };
    const md = serializeMarkdown({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'see ', marks: [link] },
            { type: 'image', attrs: { src: 'a.png', alt: 'a', title: null, linkHref: 'u', linkTitle: null } },
            { type: 'text', text: ' there', marks: [link] },
          ],
        },
      ],
    });
    expect(md).toBe('[see ![a](a.png) there](u)\n');
  });

  it('collapse emphasis nested in the same emphasis', () => {
    expect(canonicalize('*a *b* c*\n')).toBe('*a b c*\n');
    expect(canonicalize('****x****\n')).toBe('**x**\n');
  });

  it('are valid for the editor schema', () => {
    const doc = parseMarkdown('[![CI](b.svg)](u) **x [[W]] <kbd>K</kbd>**\n');
    expect(() => PmNode.fromJSON(getEditorSchema(), doc).check()).not.toThrow();
  });
});

describe('input limits', () => {
  it('refuse deeply nested block quotes and lists quickly', () => {
    const started = performance.now();
    expect(() => parseMarkdown(`${'>'.repeat(1500)} x\n`)).toThrow(MarkdownLimitError);
    expect(() => parseMarkdown(`${'- '.repeat(2000)}x\n`)).toThrow(MarkdownLimitError);
    const list = Array.from({ length: 600 }, (_, level) => `${' '.repeat(2 * level)}- x`).join('\n');
    expect(() => parseMarkdown(`${list}\n`)).toThrow(/nesting too deep/);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('refuse oversized documents', () => {
    expect(() => canonicalize('a'.repeat(MARKDOWN_LIMITS.maxLength + 1))).toThrow(/too large/);
  });

  it('refuse a huge paragraph dense with markup, but not long prose or data URLs', () => {
    expect(() => parseMarkdown(`${'w *x* [a](b) R&D a_b. '.repeat(20000)}\n`)).toThrow(/paragraph too long/);
    expect(() => parseMarkdown(`${'Plain words, nothing else. '.repeat(10000)}\n`)).not.toThrow();
    expect(() => parseMarkdown(`![i](data:image/png;base64,${'QUJD'.repeat(100000)})\n`)).not.toThrow();
  });

  it('accept normal nesting and indented code in fences', () => {
    expect(() => parseMarkdown(`${'>'.repeat(40)} x\n`)).not.toThrow();
    expect(() => parseMarkdown(`\`\`\`\n${' '.repeat(400)}x\n${'>'.repeat(200)}\n\`\`\`\n`)).not.toThrow();
  });
});

describe('serialisation cache', () => {
  it('gives the same output for repeated and partially changed documents', () => {
    const md = [
      '# Title',
      '- a',
      '- b',
      '* c',
      '1. one',
      '1) two',
      'Text with a * b and [x] and <https://x.org>',
      '| a |\n|---|\n| b_c |',
    ].join('\n\n') + '\n';
    const doc = parseMarkdown(md);
    const first = serializeMarkdown(doc);
    expect(serializeMarkdown(doc)).toBe(first);
    const ydoc = markdownToYDoc(first);
    expect(yDocToMarkdown(ydoc)).toBe(first);
    const edited = first.replace('- b', '- b2');
    applyMarkdownToYDoc(ydoc, edited);
    expect(yDocToMarkdown(ydoc)).toBe(canonicalize(edited));
    // Removing the list between two others changes the bullets of the lists after it.
    const removed = first.replace('- a\n- b\n\n', '');
    applyMarkdownToYDoc(ydoc, removed);
    expect(yDocToMarkdown(ydoc)).toBe(canonicalize(removed));
    expect(canonicalize(canonicalize(removed))).toBe(canonicalize(removed));
  });
});

describe('link rewriting', () => {
  it('rewrites the link around an image', () => {
    const doc = parseMarkdown('[![i](a.png)](old.md) and [[[W]]](old.md)\n');
    const result = rewriteLinks(doc, (href) => (href === 'old.md' ? 'new.md' : null));
    expect(result.changed).toBe(2);
    expect(serializeMarkdown(result.doc)).toBe('[![i](a.png)](new.md) and [[[W]]](new.md)\n');
  });
});

describe('serialising content beyond the input limits', () => {
  it('still works (with conservative escaping) so editor content is never stuck', () => {
    let doc: JSONContent = { type: 'paragraph', content: [{ type: 'text', text: 'a_b * c' }] };
    for (let level = 0; level < 60; level++) doc = { type: 'blockquote', content: [doc] };
    const md = serializeMarkdown({ type: 'doc', content: [doc] });
    expect(md).toBe(`${'> '.repeat(60)}a_b \\* c\n`);
  });
});
