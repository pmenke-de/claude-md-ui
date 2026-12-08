import type { DocInfo } from '../../shared/api.ts';
import { basename, docLabel } from '../links/paths.ts';

export interface FolderNode {
  name: string;
  /** Root-relative path; '' for the root. */
  path: string;
  folders: FolderNode[];
  docs: DocInfo[];
}

const collator = new Intl.Collator('de', { numeric: true, sensitivity: 'base' });

export function buildTree(docs: DocInfo[], dirs: string[]): FolderNode {
  const root: FolderNode = { name: '', path: '', folders: [], docs: [] };
  const folders = new Map<string, FolderNode>([['', root]]);
  const ensure = (path: string): FolderNode => {
    const existing = folders.get(path);
    if (existing) return existing;
    const index = path.lastIndexOf('/');
    const parent = ensure(index === -1 ? '' : path.slice(0, index));
    const node: FolderNode = { name: path.slice(index + 1), path, folders: [], docs: [] };
    parent.folders.push(node);
    folders.set(path, node);
    return node;
  };
  for (const dir of dirs) if (dir) ensure(dir);
  for (const doc of docs) {
    const index = doc.path.lastIndexOf('/');
    ensure(index === -1 ? '' : doc.path.slice(0, index)).docs.push(doc);
  }
  const sort = (node: FolderNode) => {
    node.folders.sort((a, b) => collator.compare(a.name, b.name));
    node.docs.sort((a, b) => collator.compare(basename(a.path), basename(b.path)));
    node.folders.forEach(sort);
  };
  sort(root);
  return root;
}

export function docMatches(doc: DocInfo, filter: string): boolean {
  const q = filter.toLowerCase();
  return docLabel(doc).toLowerCase().includes(q) || doc.path.toLowerCase().includes(q);
}

/** Copy of the tree with only matching documents and the folders containing them. */
export function filterTree(node: FolderNode, filter: string): FolderNode | null {
  const folders = node.folders.map((child) => filterTree(child, filter)).filter((child): child is FolderNode => child !== null);
  const docs = node.docs.filter((doc) => docMatches(doc, filter));
  if (!folders.length && !docs.length && node.path !== '') return null;
  return { ...node, folders, docs };
}

export function ancestors(path: string): string[] {
  const parts = path.split('/');
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
}

export function ensureMd(name: string): string {
  return /\.md$/i.test(name) ? name : name + '.md';
}
