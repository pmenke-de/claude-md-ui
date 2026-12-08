import { Node as PmNode } from '@tiptap/pm/model';
import type { Nodes, Root } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { frontmatterFromMarkdown } from 'mdast-util-frontmatter';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { toString } from 'mdast-util-to-string';
import { frontmatter } from 'micromark-extension-frontmatter';
import { gfm } from 'micromark-extension-gfm';
import { getEditorSchema } from '../../src/shared/extensions.ts';
import { canonicalize, type JSONContent, parseMarkdown } from '../../src/shared/markdown.ts';
import { markdownToYDoc, yDocToMarkdown } from '../../src/shared/ydoc.ts';

/** Facts about a Markdown document that a round trip must not change. */
export interface ContentFacts {
  text: string;
  /** Link targets; a link right after a link to the same target is not listed (they merge). */
  links: string[];
  images: string[];
  code: string[];
  cells: string[];
}

function parse(md: string): Root {
  return fromMarkdown(md.replace(/\r\n?/g, '\n'), {
    extensions: [gfm(), frontmatter(['yaml', 'toml'])],
    mdastExtensions: [gfmFromMarkdown(), frontmatterFromMarkdown(['yaml', 'toml'])],
  });
}

const squash = (value: string) => value.replace(/\s+/g, ' ').trim();

export function contentFacts(md: string): ContentFacts {
  const parts: string[] = [];
  const links: string[] = [];
  const images: string[] = [];
  const code: string[] = [];
  const cells: string[] = [];
  const visit = (node: Nodes) => {
    switch (node.type) {
      case 'text':
      case 'inlineCode':
      case 'html':
      case 'yaml':
        parts.push(node.value);
        break;
      case 'code':
        parts.push(node.value);
        code.push(node.value);
        break;
      case 'image':
        parts.push(node.alt ?? '');
        images.push(node.url);
        break;
      case 'link':
        if (links[links.length - 1] !== node.url) links.push(node.url);
        break;
      case 'definition':
        links.push(node.url);
        break;
      case 'tableCell':
        cells.push(squash(toString(node)));
        break;
      case 'break':
        parts.push(' ');
        break;
      default:
        if ((node.type as string) === 'toml') parts.push(String((node as { value?: string }).value ?? ''));
    }
    if ('children' in node) {
      for (const child of node.children) visit(child as Nodes);
      if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') parts.push(' ');
    }
  };
  visit(parse(md));
  // Hard breaks inside table cells are written as <br>; short rows are padded with empty cells.
  const unbreak = (value: string) => value.replace(/\s*<br>\s*/g, ' ');
  return {
    text: unbreak(squash(parts.join(''))),
    links,
    images,
    code,
    cells: cells.map(unbreak).filter(Boolean),
  };
}

/** Returns human-readable problems; empty when `md` round-trips without loss and idempotently. */
export function roundTripProblems(md: string): string[] {
  const problems: string[] = [];
  const once = canonicalize(md);
  const twice = canonicalize(once);
  if (once !== twice) problems.push(`not idempotent:\n${firstDifference(once, twice)}`);
  const before = contentFacts(md);
  const after = contentFacts(once);
  if (before.text !== after.text) problems.push(`visible text differs:\n${firstDifference(before.text, after.text)}`);
  if (JSON.stringify(before.links) !== JSON.stringify(after.links)) {
    problems.push(`link targets differ:\n${firstDifference(before.links.join('\n'), after.links.join('\n'))}`);
  }
  if (JSON.stringify(before.images) !== JSON.stringify(after.images)) {
    problems.push(`image sources differ:\n${firstDifference(before.images.join('\n'), after.images.join('\n'))}`);
  }
  if (JSON.stringify(before.code) !== JSON.stringify(after.code)) problems.push('code block bodies differ');
  if (JSON.stringify(before.cells) !== JSON.stringify(after.cells)) {
    problems.push(`table cells differ:\n${firstDifference(before.cells.join('\n'), after.cells.join('\n'))}`);
  }
  const meaningBefore = JSON.stringify(normalizeMarks(parseMarkdown(md)));
  const meaningAfter = JSON.stringify(normalizeMarks(parseMarkdown(once)));
  if (meaningBefore !== meaningAfter) {
    problems.push(`document structure differs:\n${firstDifference(meaningBefore, meaningAfter)}`);
  }
  const ydoc = markdownToYDoc(md);
  const viaYjs = yDocToMarkdown(ydoc);
  ydoc.destroy();
  if (viaYjs !== once) problems.push(`Yjs round trip differs from canonical form:\n${firstDifference(once, viaYjs)}`);
  try {
    PmNode.fromJSON(getEditorSchema(), parseMarkdown(md)).check();
  } catch (error) {
    problems.push(`schema violation: ${(error as Error).message}`);
  }
  return problems;
}

/** Text with its leading and trailing whitespace split off into unmarked text nodes. */
function splitEdgeWhitespace(node: JSONContent): JSONContent[] {
  if (node.type !== 'text' || !node.marks?.length) return [node];
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(node.text ?? '')!;
  return [
    ...(match[1] ? [{ type: 'text', text: match[1] }] : []),
    ...(match[2] ? [{ ...node, text: match[2] }] : []),
    ...(match[3] ? [{ type: 'text', text: match[3] }] : []),
  ];
}

/**
 * Mark order and marks on whitespace at the edges of marked text carry no meaning; normalise
 * both (and merge the text nodes that become equal) so documents can be compared as JSON.
 */
function normalizeMarks(node: JSONContent): JSONContent {
  const content: JSONContent[] = [];
  for (const child of node.content?.flatMap(splitEdgeWhitespace).map(normalizeMarks) ?? []) {
    const previous = content[content.length - 1];
    if (child.type === 'text' && previous?.type === 'text' && JSON.stringify(child.marks) === JSON.stringify(previous.marks)) {
      content[content.length - 1] = { ...previous, text: (previous.text ?? '') + (child.text ?? '') };
    } else {
      content.push(child);
    }
  }
  return {
    ...node,
    marks: node.marks ? [...node.marks].sort((a, b) => a.type.localeCompare(b.type)) : undefined,
    content: node.content ? content : undefined,
  };
}

export function firstDifference(a: string, b: string): string {
  let index = 0;
  while (index < a.length && index < b.length && a[index] === b[index]) index++;
  const from = Math.max(0, index - 60);
  return `  before: ${JSON.stringify(a.slice(from, index + 60))}\n  after:  ${JSON.stringify(b.slice(from, index + 60))}`;
}
