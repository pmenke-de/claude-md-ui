import { describe, expect, it } from 'vitest';
import { EditorState } from '@tiptap/pm/state';
import type { Thread } from '../../src/shared/api.ts';
import { serializeMarkdown } from '../../src/shared/markdown.ts';
import { markdownToPmNode } from '../../src/shared/ydoc.ts';
import { linkRangeAt, normalizeAtomMarks, withFormatting } from '../../src/web/editor/atomFormatting.ts';
import { filterSlashCommands, fuzzyScore } from '../../src/web/editor/slashCommands.ts';
import { computeChangeMarks } from '../../src/web/history/changeMarks.ts';
import { applyRejections, claudeRejections, rejectionFor, rejectionLabel } from '../../src/web/history/rejectChanges.ts';
import { indexPath, scanOpenTasks } from '../../src/web/tasks/scan.ts';
import { attentionCounts, needsAttention } from '../../src/web/threads/store.ts';

const state = (md: string) => EditorState.create({ doc: markdownToPmNode(md) });
const md = (s: EditorState) => serializeMarkdown(s.doc.toJSON());

describe('scanOpenTasks', () => {
  const doc = markdownToPmNode('# T\n\n## A\n\n- [ ] one **b**\n- [x] done\n  - [ ] nested\n\n## B\n\n- plain\n- [ ] mixed\n');
  it('lists unchecked items with heading path and depth, also nested and in mixed lists', () => {
    const tasks = scanOpenTasks(doc);
    expect(tasks.map((task) => [task.text, task.headingPath.join('/'), task.depth])).toEqual([
      ['one b', 'T/A', 0],
      ['nested', 'T/A', 1],
      ['mixed', 'T/B', 0],
    ]);
    for (const task of tasks) expect(doc.nodeAt(task.pos)?.type.name).toBe('taskItem');
    expect(tasks[0].content?.content?.some((node) => node.marks?.some((mark) => mark.type === 'bold'))).toBe(true);
  });
  it('indexPath addresses the node', () => {
    const task = scanOpenTasks(doc)[1];
    let node = doc;
    for (const index of indexPath(doc, task.pos)) node = node.child(index);
    expect(node.textContent).toBe('nested');
  });
});

describe('slash commands', () => {
  it('filters fuzzily, prefix first', () => {
    expect(filterSlashCommands('tab')[0].id).toBe('table');
    expect(filterSlashCommands('h2')[0].id).toBe('h2');
    expect(filterSlashCommands('nl')[0].id).toBe('orderedList');
    expect(filterSlashCommands('todo')[0].id).toBe('taskList');
    expect(filterSlashCommands('').length).toBe(12);
    expect(filterSlashCommands('usr/bin')).toEqual([]);
    expect(fuzzyScore('xq', 'Zitat')).toBeNull();
  });
});

describe('atom formatting', () => {
  it('withFormatting keeps canonical order and drops empty', () => {
    expect(withFormatting('strike', 'bold', true)).toBe('bold strike');
    expect(withFormatting('bold', 'bold', false)).toBeNull();
  });
  it('turns a bold mark over an image into its formatting attribute', () => {
    const start = state('a ![i](x.png) b\n');
    const tr = start.tr.addMark(1, start.doc.content.size - 1, start.schema.marks.bold.create());
    const next = start.apply(tr);
    const fix = normalizeAtomMarks([tr], next);
    expect(fix).not.toBeNull();
    const done = next.apply(fix!);
    expect(md(done)).toBe('**a ![i](x.png) b**\n');
    let image = null as null | { marks: readonly unknown[]; attrs: Record<string, unknown> };
    done.doc.descendants((node) => {
      if (node.type.name === 'image') image = node;
    });
    expect(image!.marks).toEqual([]);
    expect(image!.attrs.formatting).toBe('bold');
  });
  it('linkRangeAt spans text and linked atoms of the same href', () => {
    const s = state('x [a ![i](p.png) b](u) y\n');
    const range = linkRangeAt(s, 4, 'u')!;
    expect(s.doc.textBetween(range.from, range.to, '', (node) => (node.type.name === 'image' ? '#' : ''))).toBe('a # b');
  });
});

describe('rejecting change marks', () => {
  const base = markdownToPmNode('# T\n\nkeep\n\nold text\n\ngone\n\n| a |\n|---|\n| 1 |\n');
  const current = markdownToPmNode('# T\n\nkeep\n\nnew text\n\n| a |\n|---|\n| 2 |\n\nadded\n');
  it('restores, removes and re-inserts blocks so the document equals the seen state', () => {
    const s = EditorState.create({ doc: current });
    const marks = computeChangeMarks(base, current, current);
    const { rejections, skipped } = claudeRejections(marks);
    expect(skipped).toBe(0);
    const tr = s.tr;
    expect(applyRejections(s, tr, rejections)).toBe(rejections.length);
    expect(serializeMarkdown(tr.doc.toJSON())).toBe(serializeMarkdown(base.toJSON()));
  });
  it('labels own edits as a reset and skips stale positions', () => {
    const s = EditorState.create({ doc: current });
    const marks = computeChangeMarks(base, null, current);
    const changed = marks.blocks.find((block) => block.kind === 'changed')!;
    expect(rejectionLabel({ ...changed, by: 'user' })).toBe('Auf gesehenen Stand zurücksetzen');
    expect(rejectionLabel(changed)).toBe('Änderung zurücknehmen');
    const tr = s.tr;
    expect(applyRejections(s, tr, [{ ...rejectionFor(changed), pos: changed.pos + 1 } as never])).toBe(0);
  });
});

describe('threads needing attention', () => {
  const thread = (id: number, status: 'open' | 'resolved', unread: boolean, docId: number | null = 1): Thread => ({
    id,
    docId,
    path: null,
    status,
    anchor: null,
    createdBy: 'user',
    createdAt: '',
    resolvedAt: null,
    messages: [{ id, threadId: id, author: 'claude', body: '', createdAt: '', collected: false, unread }],
  });
  it('counts open threads and resolved ones with unread replies', () => {
    expect(needsAttention(thread(1, 'resolved', true))).toBe(true);
    expect(needsAttention(thread(2, 'resolved', false))).toBe(false);
    const counts = attentionCounts([thread(1, 'resolved', true), thread(2, 'resolved', false), thread(3, 'open', false), thread(4, 'open', false, null)]);
    expect(counts.get(1)).toBe(2);
    expect(counts.get(null)).toBe(1);
  });
});
