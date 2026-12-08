import { DOMSerializer, Fragment, type Node as PmNode } from '@tiptap/pm/model';
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { normalizeWhitespace } from '../../shared/anchors.ts';
import { unifiedDiff } from '../../shared/blockdiff.ts';
import { getEditorSchema } from '../../shared/extensions.ts';
import { markdownToPmNode } from '../../shared/ydoc.ts';
import { resolveImageSrc } from '../editor/extensions/nodeViews.ts';
import { useRefMarks } from '../refs/render.tsx';
import { type BlockRow, foldRows } from './blockRows.ts';
import { topLevelRows } from './changeMarks.ts';
import { type ChildAlignment, alignChildren } from './childRows.ts';
import { applyMerged, applyRanges, domText, inlineDiff } from './inlineDiff.ts';
import { plural } from './format.ts';
import './history.css';

let serializer: DOMSerializer | null = null;

function renderBlocks(blocks: PmNode[], docPath: string): HTMLElement {
  serializer ??= DOMSerializer.fromSchema(getEditorSchema());
  const container = document.createElement('div');
  container.append(serializer.serializeFragment(Fragment.fromArray(blocks)));
  for (const image of container.querySelectorAll('img')) image.src = resolveImageSrc(image.getAttribute('src') ?? '', docPath);
  for (const input of container.querySelectorAll('input')) input.disabled = true;
  return container;
}

function blocksOf(doc: PmNode): PmNode[] {
  const blocks: PmNode[] = [];
  doc.forEach((child) => blocks.push(child));
  return blocks;
}

/** Read-only rendering of blocks with the document typography. */
export function RichBlocks({ blocks, docPath, className }: { blocks: PmNode[]; docPath: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current?.replaceChildren(...renderBlocks(blocks, docPath).childNodes);
  }, [blocks, docPath]);
  useRefMarks(ref, docPath);
  return <div ref={ref} className={`doc-content is-preview ${className ?? ''}`} />;
}

/** Above this share of changed characters, old and new are shown one below the other. */
const MERGE_LIMIT = 0.55;

/** A changed block: old and new merged with word-level marks, or stacked when too different. */
export function ChangedBlock({ oldBlock, newBlock, docPath }: { oldBlock: PmNode; newBlock: PmNode; docPath: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = ref.current;
    if (!container) return;
    const oldDom = renderBlocks([oldBlock], docPath);
    const newDom = renderBlocks([newBlock], docPath);
    const diff = inlineDiff(domText(oldDom).text, domText(newDom).text);
    if (oldBlock.type === newBlock.type && diff.ratio <= MERGE_LIMIT) {
      applyMerged(newDom, diff.merged);
      const merged = document.createElement('div');
      merged.className = 'diff-block diff-changed doc-content is-preview';
      merged.append(...newDom.childNodes);
      container.replaceChildren(merged);
    } else {
      applyRanges(oldDom, diff.removedRanges, 'diff-del');
      applyRanges(newDom, diff.addedRanges, 'diff-ins');
      const before = document.createElement('div');
      before.className = 'diff-block diff-removed doc-content is-preview';
      before.append(...oldDom.childNodes);
      const after = document.createElement('div');
      after.className = 'diff-block diff-added doc-content is-preview';
      after.append(...newDom.childNodes);
      container.replaceChildren(before, after);
    }
  }, [oldBlock, newBlock, docPath]);
  useRefMarks(ref, docPath);
  return <div ref={ref} className="diff-changed-wrap" data-diff="changed" />;
}

/** Containers with more children than this fold their unchanged runs. */
const FOLD_CHILDREN = 10;

/**
 * Marks one changed child (row or item) in place: word marks merged into the new element,
 * or the old element (struck) above the new one when too different.
 */
function markChangedChild(newElement: HTMLElement, oldChild: PmNode, docPath: string): HTMLElement[] {
  const oldElement = renderBlocks([oldChild], docPath).firstElementChild as HTMLElement;
  const diff = inlineDiff(domText(oldElement).text, domText(newElement).text);
  if (diff.ratio <= MERGE_LIMIT) {
    applyMerged(newElement, diff.merged);
    newElement.classList.add('diff-child-changed');
    return [newElement];
  }
  applyRanges(oldElement, diff.removedRanges, 'diff-del');
  applyRanges(newElement, diff.addedRanges, 'diff-ins');
  oldElement.classList.add('diff-child-removed');
  newElement.classList.add('diff-child-added');
  return [oldElement, newElement];
}

function foldElement(doc: Document, isTable: boolean, columns: number, count: number, onOpen: () => void): HTMLElement {
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'diff-fold';
  button.textContent = plural(count, isTable ? 'unveränderte Zeile' : 'unveränderter Punkt', isTable ? 'unveränderte Zeilen' : 'unveränderte Punkte');
  button.addEventListener('click', onOpen);
  if (isTable) {
    const row = doc.createElement('tr');
    row.className = 'diff-fold-row';
    const cell = doc.createElement('td');
    cell.colSpan = columns;
    cell.append(button);
    row.append(cell);
    return row;
  }
  const item = doc.createElement('li');
  item.className = 'diff-fold-item';
  item.append(button);
  return item;
}

/**
 * A changed table or list compared row by row / item by item: unchanged children plain,
 * changed ones with word marks, added and removed ones coloured. Long containers fold
 * unchanged runs (the header row always stays).
 */
function ChangedContainer({ oldNode, newNode, alignment, docPath }: { oldNode: PmNode; newNode: PmNode; alignment: ChildAlignment; docPath: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const container = ref.current;
    if (!container) return;
    const rendered = renderBlocks([newNode], docPath);
    const isTable = newNode.type.name === 'table';
    const root = rendered.firstElementChild as HTMLElement | null;
    const parent = isTable ? root?.querySelector('tbody') : root;
    if (!root || !parent) return;
    const newElements = Array.from(parent.children) as HTMLElement[];
    const columns = newNode.firstChild?.childCount ?? 1;
    const { rows } = alignment;
    const header = isTable ? rows.findIndex((row) => row.kind === 'same' && row.newIndex === 0) : -1;
    const fold = !expanded && newNode.childCount > FOLD_CHILDREN;
    const items = fold ? foldRows(rows.filter((_row, index) => index !== header), 1) : rows.map((row) => ({ type: 'row' as const, row }));
    const out: HTMLElement[] = header >= 0 ? [newElements[0]] : [];
    for (const item of items) {
      if (item.type === 'fold') {
        out.push(foldElement(container.ownerDocument, isTable, columns, item.rows.length, () => setExpanded(true)));
        continue;
      }
      const row = item.row;
      if (row.kind === 'same') {
        out.push(newElements[row.newIndex]);
      } else if (row.kind === 'added') {
        const element = newElements[row.newIndex];
        element.classList.add('diff-child-added');
        element.dataset.diff = 'added';
        out.push(element);
      } else if (row.kind === 'removed') {
        const element = renderBlocks([alignment.oldChildren[row.oldIndex]], docPath).firstElementChild as HTMLElement;
        element.classList.add('diff-child-removed');
        element.dataset.diff = 'removed';
        out.push(element);
      } else {
        const elements = markChangedChild(newElements[row.newIndex], alignment.oldChildren[row.oldIndex], docPath);
        elements[0].dataset.diff = 'changed';
        out.push(...elements);
      }
    }
    parent.replaceChildren(...out);
    root.classList.add('diff-container');
    container.replaceChildren(root);
  }, [oldNode, newNode, alignment, docPath, expanded]);
  useRefMarks(ref, docPath);
  return <div ref={ref} className="diff-block diff-changed doc-content is-preview" data-testid="diff-container" />;
}

/** A changed blockquote: its child blocks compared one by one. */
function ChangedQuote({ alignment, docPath }: { alignment: ChildAlignment; docPath: string }) {
  return (
    <blockquote className="diff-quote">
      {alignment.rows.map((row, index) => (
        <RowView key={index} row={row} oldBlocks={alignment.oldChildren} newBlocks={alignment.newChildren} docPath={docPath} />
      ))}
    </blockquote>
  );
}

/** Changed table, list or blockquote shown child by child; other blocks as a whole. */
function ChangedAny({ oldBlock, newBlock, docPath }: { oldBlock: PmNode; newBlock: PmNode; docPath: string }) {
  const alignment = useMemo(() => alignChildren(oldBlock, newBlock), [oldBlock, newBlock]);
  if (!alignment) return <ChangedBlock oldBlock={oldBlock} newBlock={newBlock} docPath={docPath} />;
  if (alignment.unit === 'block') return <ChangedQuote alignment={alignment} docPath={docPath} />;
  return <ChangedContainer oldNode={oldBlock} newNode={newBlock} alignment={alignment} docPath={docPath} />;
}

function RowView({ row, oldBlocks, newBlocks, docPath }: { row: BlockRow; oldBlocks: PmNode[]; newBlocks: PmNode[]; docPath: string }) {
  switch (row.kind) {
    case 'same':
      return <RichBlocks blocks={[newBlocks[row.newIndex]]} docPath={docPath} className="diff-block diff-same" />;
    case 'added':
      return (
        <div data-diff="added">
          <RichBlocks blocks={[newBlocks[row.newIndex]]} docPath={docPath} className="diff-block diff-added" />
        </div>
      );
    case 'removed':
      return (
        <div data-diff="removed">
          <RichBlocks blocks={[oldBlocks[row.oldIndex]]} docPath={docPath} className="diff-block diff-removed" />
        </div>
      );
    case 'changed':
      return <ChangedAny oldBlock={oldBlocks[row.oldIndex]} newBlock={newBlocks[row.newIndex]} docPath={docPath} />;
  }
}

function Fold({ rows, oldBlocks, newBlocks, docPath }: { rows: BlockRow[]; oldBlocks: PmNode[]; newBlocks: PmNode[]; docPath: string }) {
  const [open, setOpen] = useState(false);
  if (open) {
    return (
      <>
        {rows.map((row, index) => (
          <RowView key={index} row={row} oldBlocks={oldBlocks} newBlocks={newBlocks} docPath={docPath} />
        ))}
      </>
    );
  }
  return (
    <button type="button" className="diff-fold" onClick={() => setOpen(true)}>
      {plural(rows.length, 'unveränderter Block', 'unveränderte Blöcke')} anzeigen
    </button>
  );
}

export interface ParsedDiff {
  oldBlocks: PmNode[];
  newBlocks: PmNode[];
  rows: BlockRow[];
}

export function parseDiff(oldMarkdown: string, newMarkdown: string): ParsedDiff {
  const oldBlocks = oldMarkdown.trim() ? blocksOf(markdownToPmNode(oldMarkdown)) : [];
  const newBlocks = newMarkdown.trim() ? blocksOf(markdownToPmNode(newMarkdown)) : [];
  return { oldBlocks, newBlocks, rows: topLevelRows(oldBlocks, newBlocks) };
}

/** Number of changed places: runs of changed blocks, counted per row/item inside changed tables, lists and quotes. */
export function changedPlaces(diff: ParsedDiff): number {
  const flat: boolean[] = [];
  for (const row of diff.rows) {
    const alignment = row.kind === 'changed' ? alignChildren(diff.oldBlocks[row.oldIndex], diff.newBlocks[row.newIndex]) : null;
    if (alignment) flat.push(...alignment.rows.map((child) => child.kind !== 'same'));
    else flat.push(row.kind !== 'same');
  }
  return flat.filter((changed, index) => changed && (index === 0 || !flat[index - 1])).length;
}

/**
 * Texts to locate a change in the live document: the changed/added blocks of the new
 * version, and as fallback the block after the first removal.
 */
export function changeLocators(diff: ParsedDiff): { texts: string[]; fallbackText: string | null } {
  const texts: string[] = [];
  let fallbackText: string | null = null;
  for (const row of diff.rows) {
    if (row.kind === 'changed' || row.kind === 'added') {
      const text = normalizeWhitespace(diff.newBlocks[row.newIndex].textContent);
      if (text) texts.push(text);
    } else if (row.kind === 'removed' && fallbackText === null) {
      const next = diff.newBlocks[row.before] ?? diff.newBlocks[row.before - 1];
      fallbackText = next ? normalizeWhitespace(next.textContent) : '';
    }
  }
  return { texts, fallbackText };
}

/** Block-wise diff, unchanged blocks folded with one block of context. */
export function BlockDiffView({ diff, docPath }: { diff: ParsedDiff; docPath: string }) {
  const items = useMemo(() => foldRows(diff.rows, 1), [diff]);
  if (!diff.rows.some((row) => row.kind !== 'same')) return <p className="diff-empty">Keine inhaltlichen Unterschiede.</p>;
  return (
    <div className="diff-view" data-testid="diff-view">
      {items.map((item, index) =>
        item.type === 'fold' ? (
          <Fold key={index} rows={item.rows} oldBlocks={diff.oldBlocks} newBlocks={diff.newBlocks} docPath={docPath} />
        ) : (
          <RowView key={index} row={item.row} oldBlocks={diff.oldBlocks} newBlocks={diff.newBlocks} docPath={docPath} />
        ),
      )}
    </div>
  );
}

// ---------- Markdown source (unified diff with word marks on paired lines) ----------

type SourceLine = { type: 'context' | 'del' | 'add' | 'hunk'; text: string; pair?: string };

function sourceLines(oldText: string, newText: string): SourceLine[] {
  const raw = unifiedDiff(oldText, newText, { context: 3 }).split('\n');
  const lines: SourceLine[] = [];
  let i = 0;
  while (i < raw.length) {
    const line = raw[i];
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('\\') || line === '') {
      i++;
      continue;
    }
    if (line.startsWith('@@')) {
      lines.push({ type: 'hunk', text: line });
      i++;
      continue;
    }
    if (line[0] === '-' || line[0] === '+') {
      const dels: string[] = [];
      const adds: string[] = [];
      while (i < raw.length && raw[i][0] === '-' && !raw[i].startsWith('---')) dels.push(raw[i++].slice(1));
      while (i < raw.length && raw[i][0] === '+' && !raw[i].startsWith('+++')) adds.push(raw[i++].slice(1));
      const paired = dels.length === adds.length;
      dels.forEach((text, k) => lines.push({ type: 'del', text, pair: paired ? adds[k] : undefined }));
      adds.forEach((text, k) => lines.push({ type: 'add', text, pair: paired ? dels[k] : undefined }));
      continue;
    }
    lines.push({ type: 'context', text: line.slice(1) });
    i++;
  }
  return lines;
}

function WordLine({ line }: { line: SourceLine }) {
  if (line.pair === undefined || (line.type !== 'del' && line.type !== 'add')) return <>{line.text || ' '}</>;
  const diff = line.type === 'del' ? inlineDiff(line.text, line.pair) : inlineDiff(line.pair, line.text);
  const ranges = line.type === 'del' ? diff.removedRanges : diff.addedRanges;
  if (diff.ratio > 0.7) return <>{line.text || ' '}</>;
  const parts: ReactNode[] = [];
  let pos = 0;
  ranges.forEach(([from, to], index) => {
    if (from > pos) parts.push(line.text.slice(pos, from));
    parts.push(
      line.type === 'del' ? <del key={index} className="diff-del">{line.text.slice(from, to)}</del> : <ins key={index} className="diff-ins">{line.text.slice(from, to)}</ins>,
    );
    pos = to;
  });
  parts.push(line.text.slice(pos));
  return <>{parts}</>;
}

export function SourceDiffView({ oldText, newText }: { oldText: string; newText: string }) {
  const lines = useMemo(() => sourceLines(oldText, newText), [oldText, newText]);
  if (!lines.length) return <p className="diff-empty">Keine Unterschiede im Markdown.</p>;
  return (
    <pre className="diff-source" data-testid="diff-source">
      {lines.map((line, index) => (
        <div key={index} className={`diff-line diff-line-${line.type}`}>
          <span className="diff-line-sign" aria-hidden="true">
            {line.type === 'del' ? '−' : line.type === 'add' ? '+' : line.type === 'hunk' ? '' : ' '}
          </span>
          {line.type === 'hunk' ? <span className="diff-hunk">{line.text}</span> : <WordLine line={line} />}
        </div>
      ))}
    </pre>
  );
}
