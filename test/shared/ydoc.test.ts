import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { Y_FRAGMENT_NAME } from '../../src/shared/extensions.ts';
import { canonicalize } from '../../src/shared/markdown.ts';
import {
  applyMarkdownToYDoc,
  getDocumentFragment,
  markdownToYDoc,
  yDocToMarkdown,
} from '../../src/shared/ydoc.ts';

const doc = [
  '# Title',
  '',
  'First paragraph stays untouched by the edit.',
  '',
  'Second paragraph will be edited.',
  '',
  '- list item',
  '- another',
  '',
  'Last paragraph stays as well.',
  '',
].join('\n');

/** The Y.XmlText inside the top-level paragraph whose text starts with `prefix`. */
function paragraphText(ydoc: Y.Doc, prefix: string): Y.XmlText {
  for (const child of getDocumentFragment(ydoc).toArray()) {
    if (child instanceof Y.XmlElement && child.nodeName === 'paragraph') {
      const text = child.get(0);
      if (text instanceof Y.XmlText && text.toString().startsWith(prefix)) return text;
    }
  }
  throw new Error(`no paragraph starting with ${prefix}`);
}

function resolve(ydoc: Y.Doc, relative: Y.RelativePosition) {
  const absolute = Y.createAbsolutePositionFromRelativePosition(relative, ydoc);
  if (!absolute) throw new Error('position not resolvable');
  return absolute;
}

describe('ydoc', () => {
  it('converts Markdown to a Y.Doc and back', () => {
    const ydoc = markdownToYDoc(doc);
    expect(ydoc.getXmlFragment(Y_FRAGMENT_NAME).length).toBeGreaterThan(0);
    expect(yDocToMarkdown(ydoc)).toBe(canonicalize(doc));
  });

  it('keeps relative positions in untouched blocks valid across an edit in the middle', () => {
    const ydoc = markdownToYDoc(doc);
    const first = paragraphText(ydoc, 'First');
    const last = paragraphText(ydoc, 'Last');
    const inFirst = Y.createRelativePositionFromTypeIndex(first, 6);
    const inLast = Y.createRelativePositionFromTypeIndex(last, 5);

    const edited = doc
      .replace('Second paragraph will be edited.', 'Second paragraph was edited by Claude.\n\nA new paragraph.')
      .replace('- another', '- another\n- third');
    expect(applyMarkdownToYDoc(ydoc, edited)).toBe(true);
    expect(yDocToMarkdown(ydoc)).toBe(canonicalize(edited));

    const a = resolve(ydoc, inFirst);
    expect(a.type).toBe(first);
    expect(first.toString().slice(a.index)).toBe('paragraph stays untouched by the edit.');
    const b = resolve(ydoc, inLast);
    expect(b.type).toBe(last);
    expect(last.toString().slice(b.index)).toBe('paragraph stays as well.');
  });

  it('patches an edited paragraph in place so positions before the change survive', () => {
    const ydoc = markdownToYDoc(doc);
    const second = paragraphText(ydoc, 'Second');
    const position = Y.createRelativePositionFromTypeIndex(second, 7);
    applyMarkdownToYDoc(ydoc, doc.replace('will be edited', 'got changed'));
    const absolute = resolve(ydoc, position);
    expect(absolute.type).toBe(second);
    expect(second.toString().slice(absolute.index)).toBe('paragraph got changed.');
  });

  it('produces no update when applying identical content', () => {
    const ydoc = markdownToYDoc(doc);
    let updates = 0;
    ydoc.on('update', () => updates++);
    expect(applyMarkdownToYDoc(ydoc, doc)).toBe(false);
    expect(applyMarkdownToYDoc(ydoc, canonicalize(doc))).toBe(false);
    expect(updates).toBe(0);
  });

  it('syncs through Yjs updates to another replica', () => {
    const source = markdownToYDoc(doc);
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(source));
    source.on('update', (update: Uint8Array) => Y.applyUpdate(replica, update));
    applyMarkdownToYDoc(source, `${doc}\nAppended.\n`);
    expect(yDocToMarkdown(replica)).toBe(canonicalize(`${doc}\nAppended.\n`));
  });

  it('replaces blocks whose type changes', () => {
    const ydoc = markdownToYDoc('para\n\n# head\n');
    applyMarkdownToYDoc(ydoc, '# para\n\nhead\n');
    expect(yDocToMarkdown(ydoc)).toBe('# para\n\nhead\n');
  });

  describe('a changed block keeps its identity when blocks before it go (concurrent edits inside it survive)', () => {
    const TABLE = '| Key | Value |\n|---|---|\n| alpha | one |\n';
    const concurrently = (start: string, edit: (md: string) => string, server: string) => {
      const ydoc = markdownToYDoc(start);
      const offline = new Y.Doc();
      Y.applyUpdate(offline, Y.encodeStateAsUpdate(ydoc));
      applyMarkdownToYDoc(offline, edit(yDocToMarkdown(offline)));
      applyMarkdownToYDoc(ydoc, server);
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(offline));
      return yDocToMarkdown(ydoc);
    };

    it('a table', () => {
      const merged = concurrently(`# T\n\nP one.\n\nP two.\n\n${TABLE}\nEnd.\n`, (md) => md.replace('| alpha |', '| alpha TOKEN |'), `# T\n\n${TABLE.replace('Key', 'Key2')}\nEnd.\n`);
      expect(merged).toBe(`# T\n\n${TABLE.replace('Key', 'Key2').replace('| alpha |', '| alpha TOKEN |')}\nEnd.\n`);
    });

    it('a paragraph', () => {
      const merged = concurrently('# T\n\nP one.\n\nP two.\n\nP three.\n', (md) => md.replace('P three.', 'P three TOKEN.'), '# T\n\nP three, changed.\n');
      expect(merged).toContain('TOKEN');
      expect(merged).not.toContain('one');
    });
  });
});
