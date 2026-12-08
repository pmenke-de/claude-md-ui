import { describe, expect, it } from 'vitest';
import {
  findQuote,
  findQuoteCandidates,
  headingPath,
  headings,
  headingSlug,
  quoteAt,
  quoteSpan,
} from '../../src/shared/anchors.ts';
import { markdownToPmNode } from '../../src/shared/ydoc.ts';

const doc = markdownToPmNode(
  [
    '# Project',
    '',
    'Intro with **bold** text and a repeated phrase.',
    '',
    '## Details',
    '',
    'Another repeated phrase here, see [[Page]].',
    '',
    '### Deep',
    '',
    'Deep text.',
    '',
    '## Details',
    '',
    'Duplicate heading.',
    '',
  ].join('\n'),
);

describe('anchors', () => {
  it('finds a quote across marks and returns document positions', () => {
    const match = findQuote(doc, { quote: 'with bold text' });
    expect(match).not.toBeNull();
    expect(doc.textBetween(match!.from, match!.to)).toBe('with bold text');
    expect(match!.ambiguous).toBe(false);
  });

  it('uses prefix and suffix to disambiguate', () => {
    expect(findQuoteCandidates(doc, { quote: 'repeated phrase' })).toHaveLength(2);
    expect(findQuote(doc, { quote: 'repeated phrase' })!.ambiguous).toBe(true);
    const second = findQuote(doc, { quote: 'repeated phrase', prefix: 'Another ', suffix: ' here' });
    expect(second!.ambiguous).toBe(false);
    expect(headingPath(doc, second!.from)).toEqual(['Project', 'Details']);
  });

  it('normalises whitespace and returns null for missing quotes', () => {
    expect(findQuote(doc, { quote: 'Intro   with\n**' })).toBeNull();
    expect(findQuote(doc, { quote: 'Intro  with' })).not.toBeNull();
    expect(findQuote(doc, { quote: 'not in the document' })).toBeNull();
  });

  it('includes raw inline source in quotes', () => {
    const match = findQuote(doc, { quote: 'see [[Page]]' });
    expect(match).not.toBeNull();
  });

  it('builds quote context for a selection', () => {
    const match = findQuote(doc, { quote: 'Deep text' })!;
    const context = quoteAt(doc, match.from, match.to, 10);
    expect(context.quote).toBe('Deep text');
    expect(context.prefix).toBe('');
    expect(context.suffix).toBe('.');
  });

  it('limits the quote context to the enclosing blocks', () => {
    const plan = markdownToPmNode('# Plan\n\nDer Standardport ist 520 laut Handbuch.\n\n## Offene Punkte\n\nLizenzfrage.\n\nLizenzfrage.\n');
    const inner = findQuote(plan, { quote: '520' })!;
    expect(quoteSpan(plan, inner.from, inner.to)).toEqual({ quote: '520', prefix: 'Der Standardport ist ', suffix: ' laut Handbuch.', cutBefore: false, cutAfter: false });
    expect(quoteSpan(plan, inner.from, inner.to, 5)).toMatchObject({ prefix: ' ist ', suffix: ' laut', cutBefore: true, cutAfter: true });
    const spanning = findQuote(plan, { quote: 'Handbuch. Offene' })!;
    expect(quoteAt(plan, spanning.from, spanning.to)).toEqual({ quote: 'Handbuch. Offene', prefix: 'Der Standardport ist 520 laut ', suffix: ' Punkte' });
    const [first, second] = findQuoteCandidates(plan, { quote: 'Lizenzfrage.' }).sort((a, b) => a.from - b.from);
    expect(quoteAt(plan, second.from, second.to)).toEqual({ quote: 'Lizenzfrage.', prefix: '', suffix: '' });
    expect(first.from).toBeLessThan(second.from);
  });

  it('computes heading paths', () => {
    const deep = findQuote(doc, { quote: 'Deep text' })!;
    expect(headingPath(doc, deep.from)).toEqual(['Project', 'Details', 'Deep']);
    const duplicate = findQuote(doc, { quote: 'Duplicate heading' })!;
    expect(headingPath(doc, duplicate.from)).toEqual(['Project', 'Details']);
  });

  it('generates GitHub-compatible slugs with duplicate suffixes', () => {
    expect(headings(doc).map((heading) => heading.slug)).toEqual(['project', 'details', 'deep', 'details-1']);
    expect(headingSlug('Ärger mit „Quotes“ & Co. (2026)')).toBe('ärger-mit-quotes--co-2026');
  });
});
