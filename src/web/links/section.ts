import type { Node as PmNode } from '@tiptap/pm/model';
import { type HeadingInfo, headings } from '../../shared/anchors.ts';

export interface Section {
  blocks: PmNode[];
  heading: HeadingInfo | null;
  /** The slug was given but no heading has it. */
  missing: boolean;
  truncated: boolean;
}

/**
 * Top-level blocks of the section under the heading `slug` (up to the next heading of the
 * same or a higher level), or the start of the document when `slug` is null or unknown.
 */
export function cutSection(doc: PmNode, slug: string | null, maxBlocks = 8): Section {
  const all = headings(doc);
  const heading = slug ? (all.find((item) => item.slug === slug || item.slug === slug.toLowerCase()) ?? null) : null;
  const children: Array<{ node: PmNode; pos: number }> = [];
  doc.forEach((node, offset) => children.push({ node, pos: offset }));
  let start = 0;
  if (heading) {
    start = children.findIndex((child) => heading.pos >= child.pos && heading.pos < child.pos + child.node.nodeSize);
    if (start < 0) start = 0;
  } else {
    while (start < children.length && children[start].node.type.name === 'rawBlock' && children[start].node.attrs.kind === 'frontmatter') start++;
  }
  const blocks: PmNode[] = [];
  let truncated = false;
  for (let i = start; i < children.length; i++) {
    const { node } = children[i];
    if (heading && i > start && node.type.name === 'heading' && Number(node.attrs.level) <= heading.level) break;
    if (blocks.length >= maxBlocks) {
      truncated = true;
      break;
    }
    blocks.push(node);
  }
  return { blocks, heading, missing: Boolean(slug) && !heading, truncated };
}
