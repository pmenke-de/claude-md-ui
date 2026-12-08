import { describe, expect, it } from 'vitest';
import { canonicalize, type JSONContent, parseMarkdown, serializeMarkdown } from '../../src/shared/markdown.ts';
import { markdownToYDoc, yDocToMarkdown } from '../../src/shared/ydoc.ts';
import { roundTripProblems } from '../helpers/roundtrip.ts';

/** Deterministic PRNG (mulberry32) so failures are reproducible. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Bare URLs, www. hosts and e-mail addresses are left out: GFM turns them into links
// whatever the escaping (known limitation, see docs/DECISIONS.md).
const TOKENS = [
  'word', 'snake_case', '_lead', 'trail_', '*', '**', '_', '__', '~', '~~', '`', '``', '[', ']', '[x]', '[ ]',
  '(', ')', '](x)', '![', '<', '>', '<b>', '</b>', '&', '&amp;', '&#42;', '#', '##', '1.', '2)', '-', '+', '---',
  '===', '|', '\\', '\\*', '!', 'example.com/a_b', '„q“', 'äöü', '[[wiki]]', '[^1]',
  '$x$', ':', '"', "'", '{', '}', '=',
];
const MARKS = [[], [], [], [{ type: 'bold' }], [{ type: 'italic' }], [{ type: 'strike' }], [{ type: 'code' }],
  [{ type: 'link', attrs: { href: 'u_r(l).md', title: null } }], [{ type: 'bold' }, { type: 'italic' }]];

function randomParagraph(next: () => number): JSONContent {
  const content: JSONContent[] = [];
  const count = 1 + Math.floor(next() * 8);
  for (let i = 0; i < count; i++) {
    const words = Array.from({ length: 1 + Math.floor(next() * 3) }, () => TOKENS[Math.floor(next() * TOKENS.length)]);
    const text = (i === 0 ? '' : ' ') + words.join(next() < 0.3 ? '' : ' ');
    content.push({ type: 'text', text, marks: MARKS[Math.floor(next() * MARKS.length)] });
  }
  return { type: 'paragraph', content };
}

/** Characters with the marks that apply to them; whitespace marks carry no meaning. */
function signature(block: JSONContent): string[] {
  const out: string[] = [];
  for (const node of block.content ?? []) {
    const marks = (node.marks ?? []).map((mark) => mark.type).sort().join('+');
    const text = node.type === 'rawInline' ? String(node.attrs?.source) : (node.text ?? '');
    for (const char of text) out.push(/\s/.test(char) ? ' ' : `${char}${marks ? `/${marks}` : ''}`);
  }
  return out;
}

describe('escaping of editor text', () => {
  it('preserves arbitrary text and marks through serialise → parse', () => {
    const next = random(42);
    for (let run = 0; run < 300; run++) {
      const paragraph = randomParagraph(next);
      const wrapper = [
        (p: JSONContent) => p,
        (p: JSONContent) => ({ type: 'bulletList', content: [{ type: 'listItem', content: [p] }] }),
        (p: JSONContent) => ({ type: 'heading', attrs: { level: 2 }, content: p.content }),
      ][run % 3];
      const doc = { type: 'doc', content: [wrapper(paragraph)] };
      const md = serializeMarkdown(doc);
      const parsed = parseMarkdown(md).content?.[0];
      const block = run % 3 === 1 ? parsed?.content?.[0]?.content?.[0] : parsed;
      const expected = signature(paragraph).join('').trim();
      expect({ md, text: signature(block ?? {}).join('').trim() }).toEqual({ md, text: expected });
      expect({ md, canonical: canonicalize(md), viaYjs: yDocToMarkdown(markdownToYDoc(md)) }).toEqual({ md, canonical: md, viaYjs: md });
    }
  });
});

// Inline constructs, including atoms (images, raw inline) that carry marks as attributes.
const ATOMS = [
  'word', 'snake_case', 'x', '![a](b.png)', '![alt t](p.svg "T")', '[[Wiki]]', '[[P|al]]', '<b>', '<br>',
  '<kbd>K</kbd>', '[^1]', '`code`', '`a*b`', '[r][ref]', '![i][ref]', '&amp;', '2 < 3', '\\*',
];
const TARGETS = ['u', 'a_b.md#h', 'x/y.md'];

function randomInline(next: () => number, depth: number): string {
  const pick = <T,>(items: T[]) => items[Math.floor(next() * items.length)];
  const parts: string[] = [];
  const count = 1 + Math.floor(next() * 4);
  for (let i = 0; i < count; i++) {
    const r = next();
    if (depth > 2 || r < 0.45) parts.push(pick(ATOMS));
    else if (r < 0.55) parts.push(`**${randomInline(next, depth + 1)}**`);
    else if (r < 0.65) parts.push(`*${randomInline(next, depth + 1)}*`);
    else if (r < 0.72) parts.push(`~~${randomInline(next, depth + 1)}~~`);
    else if (r < 0.85) parts.push(`[${randomInline(next, depth + 1)}](${pick(TARGETS)}${next() < 0.2 ? ' "t"' : ''})`);
    else if (r < 0.92) parts.push(`[![${pick(['CI', 'b'])}](${pick(['b.svg', 'x/y.png'])})](${pick(TARGETS)})`);
    else parts.push(depth === 0 && next() < 0.5 ? 'a\\\nb' : 'w');
  }
  return parts.join(next() < 0.7 ? ' ' : '');
}

function randomBlock(next: () => number): string {
  const text = randomInline(next, 0);
  const flat = (value: string) => value.replace(/\\\n/g, ' ').replace(/\|/g, '');
  const r = next();
  if (r < 0.4) return text;
  if (r < 0.55) return `- ${text}\n- ${randomInline(next, 0)}\n  - ${randomInline(next, 0)}`;
  if (r < 0.65) return `1. ${text}`;
  if (r < 0.8) return `| h | ${flat(randomInline(next, 0))} |\n|---|---|\n| ${flat(text)} | c |`;
  if (r < 0.9) return `> ${text}`;
  return `# ${flat(text)}`;
}

describe('random inline Markdown', () => {
  it('round-trips through canonical form and Yjs without loss', () => {
    const next = random(7);
    for (let run = 0; run < 250; run++) {
      const md = `${randomBlock(next)}\n\n${randomBlock(next)}\n\n[ref]: https://r.x\n\n[^1]: note\n`;
      expect({ md, problems: roundTripProblems(md) }).toEqual({ md, problems: [] });
    }
  });
});
