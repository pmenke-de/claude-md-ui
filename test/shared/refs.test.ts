import { describe, expect, it } from 'vitest';
import { parseMarkdown } from '../../src/shared/markdown.ts';
import {
  DefinitionIndex,
  isIdentifier,
  nodeAtPath,
  resolveFileMention,
  scanDocument,
  scanSegments,
  scanText,
  toPmNode,
} from '../../src/shared/refs.ts';

const ids = (text: string) => scanText(text).filter((hit) => hit.kind === 'id').map((hit) => hit.value);

describe('identifier tokens', () => {
  it('accepts the documented forms', () => {
    for (const id of ['E5', 'A11', 'D14', 'DEV-2222', 'P2a', 'F3.1', 'ABCDE1']) expect(isIdentifier(id)).toBe(true);
    for (const id of ['e5', 'E', 'ABCDEF1', 'E5ab', 'E-', '5E']) expect(isIdentifier(id)).toBe(false);
  });

  it('finds tokens only as whole words', () => {
    expect(ids('siehe E5/E6 und A9.')).toEqual(['E5', 'E6', 'A9']);
    expect(ids('E5, E6 sowie E1–E3 und E1-E3')).toEqual(['E5', 'E6', 'E1', 'E3', 'E1', 'E3']);
    expect(ids('aE5 E5xy 9E5 A9er E5_1 Foo-E5 ABCDEF1')).toEqual([]);
    expect(ids('das A4-Format, Ticket DEV-2222, Schritt P2a, Punkt F3.1')).toEqual(['DEV-2222', 'P2a', 'F3.1']);
    expect(ids('(E5) „A9“ E5: E5.')).toEqual(['E5', 'A9', 'E5', 'E5']);
  });

  it('ignores URLs', () => {
    expect(ids('https://example.org/E5/A9?x=B2 und www.foo.de/E7 aber E8')).toEqual(['E8']);
  });

  it('ignores tokens in paths, scheme-less URLs, file names and parameters', () => {
    for (const text of [
      'example.com/E5',
      'src/E5.ts',
      '~/E5/x',
      'E5/x',
      'E5.ts',
      'a\\E5',
      'mail@E5',
      'tag #E5',
      'id=E5',
      'a&E5',
      'what?E5',
      '50%E5',
      'key:E5',
      'see .E5',
      'docs/E5-notes',
      'run E5/build/out',
      'path/to/x E5.cfg',
    ]) {
      expect(ids(text), text).toEqual([]);
    }
  });

  it('keeps tokens in sentences, brackets and quotes and between slashes of identifiers', () => {
    expect(ids('E5/E6')).toEqual(['E5', 'E6']);
    expect(ids('(E5/E6)')).toEqual(['E5', 'E6']);
    expect(ids('(E5) E5, E5. E5: „E5“ E5;')).toEqual(['E5', 'E5', 'E5', 'E5', 'E5', 'E5']);
    expect(ids('Ende von E5.\nNeu')).toEqual(['E5']);
    expect(ids('E1–E3/E5 und F3.1')).toEqual(['E1', 'E3', 'E5', 'F3.1']);
    expect(ids('siehe src/x.ts und E5')).toEqual(['E5']);
  });

  it('treats inline code as a reference only when it is the token itself', () => {
    const hits = scanSegments([
      { kind: 'code', text: 'E5' },
      { kind: 'text', text: ' und ' },
      { kind: 'code', text: 'A4-Format' },
      { kind: 'text', text: ' und ' },
      { kind: 'link', text: 'E7' },
    ]);
    expect(hits.map((hit) => [hit.segment, hit.value])).toEqual([[0, 'E5']]);
  });

  it('finds file names with fragments in text and code', () => {
    const hits = scanSegments([
      { kind: 'text', text: 'Siehe docs/05-technik.md#e5 und ' },
      { kind: 'code', text: '07-offene-punkte.md' },
    ]);
    expect(hits.map((hit) => [hit.kind, hit.value, hit.fragment])).toEqual([
      ['file', 'docs/05-technik.md', 'e5'],
      ['file', '07-offene-punkte.md', null],
    ]);
    expect(ids('ADR-12.md')).toEqual([]);
  });
});

const decisions = [
  '# Entscheidungen',
  '',
  '## E1 Erste Entscheidung',
  '',
  'Text zu E1 mit Verweis auf A9.',
  '',
  '### Detail',
  '',
  'Noch zu E1.',
  '',
  '## E2: Zweite — mit Bezug auf E1',
  '',
  'Body.',
  '',
  '## Anhang',
  '',
  '| ID | Annahme | Status |',
  '|---|---|---|',
  '| A9 | Supervisor-API liefert Daten | offen |',
  '| **A10** | Zweite Annahme | geprüft |',
  '| [A11](x.md) | verlinkt, keine Definition | – |',
  '| A12 x | kein reines Token | – |',
  '',
  '- **P2** – Parameter zwei',
  '- **P3:** Parameter drei, siehe P2',
  '- **E1** ist nur betont',
  '',
  '**D5.** Absatzdefinition',
  '',
  '```',
  'E1 im Code',
  '```',
  '',
  'Inline `E2` und `E2-Variante`, Link [E1](#e1-erste-entscheidung), Datei `05-technik.md`.',
].join('\n');

describe('scanDocument', () => {
  const scan = scanDocument(parseMarkdown(decisions));

  it('extracts heading, table row, list item and paragraph definitions', () => {
    expect(scan.definitions.map((def) => [def.id, def.kind, def.title])).toEqual([
      ['E1', 'heading', 'Erste Entscheidung'],
      ['E2', 'heading', 'Zweite — mit Bezug auf E1'],
      ['A9', 'row', 'Supervisor-API liefert Daten'],
      ['A10', 'row', 'Zweite Annahme'],
      ['P2', 'item', 'Parameter zwei'],
      ['P3', 'item', 'Parameter drei, siehe P2'],
      ['D5', 'paragraph', 'Absatzdefinition'],
    ]);
    const e1 = scan.definitions[0];
    expect(e1.slug).toBe('e1-erste-entscheidung');
    expect(e1.level).toBe(2);
    // The section runs over the H3 up to the next H2.
    expect([e1.block, e1.sectionEnd]).toEqual([1, 5]);
    const a9 = scan.definitions[2];
    expect(a9.labels).toEqual(['ID', 'Annahme', 'Status']);
    expect(a9.row).toBe(1);
    const doc = toPmNode(parseMarkdown(decisions));
    expect(nodeAtPath(doc, a9.path)?.node.type.name).toBe('tableRow');
    expect(nodeAtPath(doc, a9.path)?.pos).toBe(a9.pos);
    expect(nodeAtPath(doc, scan.definitions[4].path)?.node.type.name).toBe('listItem');
  });

  it('collects candidates outside code and links, skipping defining positions', () => {
    const idMentions = scan.mentions.filter((mention) => mention.kind === 'id').map((mention) => mention.value);
    expect(idMentions).toEqual(['E1', 'A9', 'E1', 'E1', 'A12', 'P2', 'E1', 'E2']);
    const doc = toPmNode(parseMarkdown(decisions));
    for (const mention of scan.mentions.filter((item) => item.kind === 'id')) {
      expect(doc.textBetween(mention.from, mention.to)).toBe(mention.value);
    }
    expect(scan.mentions.find((mention) => mention.kind === 'file')?.value).toBe('05-technik.md');
    const link = scan.mentions.find((mention) => mention.kind === 'link');
    expect(link?.value).toBe('x.md');
    expect(scan.mentions.filter((mention) => mention.kind === 'link').map((mention) => mention.value)).toEqual(['x.md', '#e1-erste-entscheidung']);
    expect(scan.mentions.find((mention) => mention.value === 'A9')?.context).toBe('Text zu E1 mit Verweis auf A9.');
  });
});

describe('DefinitionIndex', () => {
  const docs = [
    { path: 'b.md', scan: scanDocument(parseMarkdown('| ID | Text |\n|---|---|\n| E5 | Zeile |\n')) },
    { path: 'a.md', scan: scanDocument(parseMarkdown('## E5 Kopf\n\ntext\n')) },
    { path: 'c.md', scan: scanDocument(parseMarkdown('- **E5:** Punkt\n')) },
  ];
  const index = new DefinitionIndex(docs);

  it('prefers the current document, then headings, then the path', () => {
    expect(index.lookup('E5', 'x.md').map((ref) => ref.path)).toEqual(['a.md', 'b.md', 'c.md']);
    expect(index.lookup('E5', 'c.md').map((ref) => ref.path)).toEqual(['c.md', 'a.md', 'b.md']);
    expect(index.has('E6')).toBe(false);
  });
});

describe('resolveFileMention', () => {
  const paths = new Set(['05-technik.md', '07-offene-punkte.md', 'sub/notes.md', 'other/notes.md', 'sub/deep/x.md']);
  it('resolves relative, root, prefixed and bare names', () => {
    expect(resolveFileMention('05-technik.md', 'sub/notes.md', paths)).toBe('05-technik.md');
    expect(resolveFileMention('docs/05-technik.md', '07-offene-punkte.md', paths)).toBe('05-technik.md');
    expect(resolveFileMention('notes.md', 'sub/deep/x.md', paths)).toBe('sub/notes.md');
    expect(resolveFileMention('notes.md', 'other/y.md', paths)).toBe('other/notes.md');
    expect(resolveFileMention('../notes.md', 'sub/deep/x.md', paths)).toBe('sub/notes.md');
    expect(resolveFileMention('missing.md', '05-technik.md', paths)).toBeNull();
  });

  it('ignores case on request (case-insensitive file systems)', () => {
    expect(resolveFileMention('Sub/Notes.md', '05-technik.md', paths)).toBeNull();
    expect(resolveFileMention('Sub/Notes.md', '05-technik.md', paths, { caseInsensitive: true })).toBe('sub/notes.md');
    expect(resolveFileMention('05-TECHNIK.md', 'sub/notes.md', paths, { caseInsensitive: true })).toBe('05-technik.md');
    expect(resolveFileMention('DEEP/X.md', 'other/y.md', paths, { caseInsensitive: true })).toBe('sub/deep/x.md');
  });
});

describe('links around inline atoms', () => {
  it('reports a linked image and a link spanning text and image as one link each', () => {
    const scan = scanDocument(parseMarkdown('[![CI](b.svg)](other.md)\n\n[see ![i](p.png) here](target.md#x)\n'));
    const links = scan.mentions.filter((mention) => mention.kind === 'link');
    expect(links.map((mention) => mention.value)).toEqual(['other.md', 'target.md#x']);
  });
});
