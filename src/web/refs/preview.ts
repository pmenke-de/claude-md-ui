import { DOMSerializer, Fragment, type Node as PmNode } from '@tiptap/pm/model';
import { getEditorSchema } from '../../shared/extensions.ts';
import { nodeAtPath, type RefDefinition } from '../../shared/refs.ts';
import { resolveImageSrc } from '../editor/extensions/nodeViews.ts';
import { findDefinition } from './navigate.ts';
import { markDomRefs } from './render.tsx';

/** Blocks of a heading definition's section shown in a preview. */
export const PREVIEW_BLOCKS = 12;

export interface DefinitionPreview {
  element: HTMLElement;
  /** The section continues beyond the preview. */
  truncated: boolean;
  definition: RefDefinition;
}

let serializer: DOMSerializer | null = null;

function serialize(content: Fragment): Node {
  serializer ??= DOMSerializer.fromSchema(getEditorSchema());
  return serializer.serializeFragment(content);
}

/** Read-only rendering of a definition: section body, table row as key/value list, or the item/paragraph. */
export function buildDefinitionPreview(doc: PmNode, wanted: RefDefinition, docPath: string): DefinitionPreview | null {
  const definition = findDefinition(doc, wanted.id, wanted.kind, wanted.pos);
  if (!definition) return null;
  const container = document.createElement('div');
  let truncated = false;
  if (definition.kind === 'heading') {
    const end = definition.sectionEnd ?? definition.block + 1;
    const last = Math.min(end, definition.block + 1 + PREVIEW_BLOCKS);
    truncated = end > last;
    const blocks: PmNode[] = [];
    for (let i = definition.block + 1; i < last; i++) blocks.push(doc.child(i));
    if (blocks.length) container.append(serialize(Fragment.fromArray(blocks)));
    else {
      const empty = document.createElement('p');
      empty.className = 'ref-preview-empty';
      empty.textContent = 'Der Abschnitt hat keinen Text.';
      container.append(empty);
    }
  } else if (definition.kind === 'row') {
    const row = nodeAtPath(doc, definition.path)?.node;
    if (!row) return null;
    const list = document.createElement('dl');
    list.className = 'ref-kv';
    row.forEach((cell, _offset, index) => {
      if (index === 0) return;
      const term = document.createElement('dt');
      term.textContent = definition.labels?.[index] || `Spalte ${index + 1}`;
      const value = document.createElement('dd');
      if (cell.textContent.trim()) value.append(serialize(cell.content));
      else value.textContent = '–';
      list.append(term, value);
    });
    container.append(list);
  } else {
    const node = nodeAtPath(doc, definition.path)?.node;
    if (!node) return null;
    container.append(serialize(definition.kind === 'item' ? node.content : Fragment.from(node)));
  }
  for (const image of container.querySelectorAll('img')) image.src = resolveImageSrc(image.getAttribute('src') ?? '', docPath);
  for (const input of container.querySelectorAll('input')) input.disabled = true;
  markDomRefs(container, docPath, definition.id);
  return { element: container, truncated, definition };
}
