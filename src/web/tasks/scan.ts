import type { Node as PmNode } from '@tiptap/pm/model';
import type { JSONContent } from '../../shared/markdown.ts';

/** An unchecked task-list item of a document. */
export interface OpenTask {
  /** Position of the `taskItem` node in the document. */
  pos: number;
  /** Plain text of the item's first block (for matching and search). */
  text: string;
  /** The first block of the item (a paragraph) as ProseMirror JSON, for rendering with formatting. */
  content: JSONContent | null;
  /** Texts of the top-level headings above the item, outermost first. */
  headingPath: string[];
  /** Nesting depth among task items (0 = not inside another task item). */
  depth: number;
}

/** All unchecked task items of `doc` in document order (also tasks in mixed lists and nested ones). */
export function scanOpenTasks(doc: PmNode): OpenTask[] {
  const tasks: OpenTask[] = [];
  const path: Array<{ level: number; text: string }> = [];
  doc.forEach((block, offset) => {
    if (block.type.name === 'heading') {
      const level = Number(block.attrs.level) || 1;
      while (path.length && path[path.length - 1].level >= level) path.pop();
      path.push({ level, text: block.textContent.trim() });
      return;
    }
    const headingPath = path.map((item) => item.text);
    const visit = (node: PmNode, pos: number, depth: number) => {
      node.forEach((child, childOffset) => {
        const childPos = pos + 1 + childOffset;
        if (child.type.name === 'taskItem') {
          if (!child.attrs.checked) {
            const first = child.firstChild;
            tasks.push({
              pos: childPos,
              text: first?.isTextblock ? first.textContent : '',
              content: first?.isTextblock ? (first.toJSON() as JSONContent) : null,
              headingPath,
              depth,
            });
          }
          visit(child, childPos, depth + 1);
        } else if (!child.isTextblock && !child.isLeaf) visit(child, childPos, depth);
      });
    };
    if (!block.isTextblock && !block.isLeaf) visit(block, offset, 0);
  });
  return tasks;
}

/** Child-index path from the document root to the node at `pos` (for addressing it in the Y.Doc). */
export function indexPath(doc: PmNode, pos: number): number[] {
  const $pos = doc.resolve(pos);
  const path: number[] = [];
  for (let depth = 0; depth <= $pos.depth; depth++) path.push($pos.index(depth));
  return path;
}
