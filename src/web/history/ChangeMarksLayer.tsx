import type { Editor } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { normalizeWhitespace } from '../../shared/anchors.ts';
import type { DocInfo, RevisionInfo } from '../../shared/api.ts';
import { parseMarkdown, parseMarkdownWithLines, serializeMarkdown } from '../../shared/markdown.ts';
import { changeMarksKey } from '../editor/extensions/changeMarks.ts';
import { flashKey } from '../editor/extensions/flash.ts';
import { revealPos } from '../editor/reveal.ts';
import { api, errorText } from '../lib/api.ts';
import { loadSetting, saveSetting } from '../lib/storage.ts';
import { useToast } from '../lib/toast.tsx';
import { type ChangeMarks, claudeHunks, computeChangeMarks, type MarkedBlock, NO_MARKS, type RemovedMarker } from './changeMarks.ts';
import { onRevealRequest, type RevealRequest, revisionMarkdown, takeReveal, useDocRevisions } from './data.ts';
import { ChangedBlock, RichBlocks } from './DiffView.tsx';
import { absoluteTime, isBaseline, plural, shortTime } from './format.ts';
import { HIcon } from './icons.tsx';
import { applyRejections, claudeRejections, type Rejection, rejectionFor, rejectionLabel, resolveRejections } from './rejectChanges.ts';
import { Icon } from '../shell/icons.tsx';
import { Menu } from '../shell/Menu.tsx';
import './history.css';

declare global {
  interface Window {
    /** Durations (ms) of the last change-mark computations, newest last (for measurements). */
    __cmuChangeMarkTimings?: number[];
  }
}

const RECOMPUTE_DELAY = 250;
const MOD_LABEL = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Strg+';

interface Bases {
  docId: number;
  baseRev: RevisionInfo | null;
  base: PmNode;
  claudeHead: PmNode | null;
}

/** Revision the marks compare against, and Claude's latest revision after it (null: nothing unseen). */
function pickRevisions(doc: DocInfo, revisions: RevisionInfo[]): { base: RevisionInfo; claude: RevisionInfo } | null {
  if (!doc.unseenClaudeChanges || !revisions.length) return null;
  const oldest = revisions[revisions.length - 1];
  const baseId = doc.userSeenRev ?? oldest.id;
  const base = revisions.find((revision) => revision.id === baseId) ?? (doc.userSeenRev === null ? oldest : null);
  if (!base) return null;
  const claude = revisions.find((revision) => revision.id > base.id && revision.author === 'claude' && !isBaseline(revision));
  return claude ? { base, claude } : null;
}

let flashTimer: number | null = null;

/**
 * Flashes the unit at `pos` (a top-level block, or a row/item/block inside one) and scrolls
 * it below the sticky toolbar and change bar.
 */
function revealBlock(editor: Editor, pos: number, container: HTMLElement | null) {
  revealPos(editor, pos, container);
  const nested = editor.state.doc.resolve(Math.min(pos, editor.state.doc.content.size)).depth > 0;
  if (nested && editor.state.doc.nodeAt(pos)) {
    editor.view.dispatch(editor.state.tr.setMeta(flashKey, { pos }).setMeta('addToHistory', false));
    if (flashTimer !== null) window.clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => {
      flashTimer = null;
      if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(flashKey, { clear: true }));
    }, 1800);
  }
  let element = editor.view.nodeDOM(pos);
  if (!(element instanceof HTMLElement)) {
    // A removal marker: the widget sits at `pos`.
    element = editor.view.dom.querySelector(`[data-cm-id="r${pos}"], [data-cm-id="r${pos}u"]`);
  }
  if (!(element instanceof HTMLElement) || !container) return;
  const top = element.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - 120;
  container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
}

function nodeFromMarkdown(editor: Editor, markdown: string): PmNode {
  return editor.schema.nodeFromJSON(parseMarkdown(markdown));
}

function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Position of the top-level block best matching a reveal request, or null. */
function locate(editor: Editor, request: RevealRequest): number | null {
  const blocks: { pos: number; text: string }[] = [];
  editor.state.doc.forEach((node, pos) => blocks.push({ pos, text: normalizeWhitespace(node.textContent) }));
  if (request.kind === 'texts') {
    const candidates = [...request.texts, ...(request.fallbackText ? [request.fallbackText] : [])];
    for (const text of candidates) {
      const exact = blocks.find((block) => block.text === text);
      if (exact) return exact.pos;
    }
    for (const text of candidates) {
      const head = text.slice(0, 60);
      if (head.length < 8) continue;
      const partial = blocks.find((block) => block.text.includes(head));
      if (partial) return partial.pos;
    }
    return null;
  }
  const words = fold(request.query)
    .split(/\s+/)
    .map((word) => word.replace(/["*^():]/g, ''))
    .filter(Boolean);
  const matching = blocks.map((block, index) => ({ ...block, index })).filter((block) => words.every((word) => fold(block.text).includes(word)));
  if (!matching.length) return null;
  if (matching.length === 1) return matching[0].pos;
  // Several blocks match: take the one nearest to the reported file line.
  const lines = parseMarkdownWithLines(serializeMarkdown(editor.getJSON())).blockLines;
  const lineOf = (index: number) => lines[index] ?? Number.MAX_SAFE_INTEGER;
  matching.sort((a, b) => Math.abs(lineOf(a.index) - request.line) - Math.abs(lineOf(b.index) - request.line));
  return matching[0].pos;
}

/** True when `x` is on the bar of a marked unit (left of its content box; first cell's edge for rows). */
function inGutter(element: HTMLElement, root: HTMLElement, x: number): boolean {
  const rect = element.getBoundingClientRect();
  if (element.parentElement === root) return x < rect.left + parseFloat(getComputedStyle(element).paddingLeft);
  if (element.tagName === 'TR') {
    const first = element.firstElementChild;
    return !!first && x < first.getBoundingClientRect().left + 8;
  }
  return x < rect.left + 2;
}

interface Popover {
  id: string;
  top: number;
  left: number;
  pinned: boolean;
}

/**
 * "Changes since last seen" in the open document: computes the marks, shows the bar above
 * the document (count, previous/next, hide, mark as seen) and the popovers with the old text.
 * Also serves reveal requests (history "Im Dokument zeigen", search hits).
 */
export function ChangeMarksLayer({ editor, doc, scrollContainer }: { editor: Editor; doc: DocInfo; scrollContainer: HTMLElement | null }) {
  const toast = useToast();
  const { revisions } = useDocRevisions(doc.id);
  const [bases, setBases] = useState<Bases | null>(null);
  const [marks, setMarks] = useState<ChangeMarks>(NO_MARKS);
  const [hidden, setHidden] = useState(() => loadSetting('changes.hidden', false));
  const [seenLocally, setSeenLocally] = useState<number | null>(null);
  const [current, setCurrent] = useState(-1);
  const [popover, setPopover] = useState<Popover | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const hoverTimer = useRef<number | null>(null);

  const picked = useMemo(() => pickRevisions(doc, revisions), [doc, revisions]);
  const active = picked !== null && (seenLocally === null || seenLocally < picked.claude.id);

  useEffect(() => {
    setSeenLocally(null);
  }, [doc.userSeenRev]);

  // Load the seen state and Claude's latest revision.
  const baseId = active ? picked.base.id : null;
  const claudeId = active ? picked.claude.id : null;
  const claudeUpdated = active ? picked.claude.updatedAt : null;
  const baseUpdated = active ? picked.base.updatedAt : null;
  useEffect(() => {
    if (baseId === null || claudeId === null) {
      setBases(null);
      return;
    }
    let cancelled = false;
    Promise.all([revisionMarkdown(doc.id, baseId), revisionMarkdown(doc.id, claudeId)]).then(
      ([baseMd, claudeMd]) => {
        if (cancelled || editor.isDestroyed) return;
        setBases({
          docId: doc.id,
          baseRev: picked?.base ?? null,
          base: nodeFromMarkdown(editor, baseMd),
          claudeHead: nodeFromMarkdown(editor, claudeMd),
        });
      },
      () => {
        if (!cancelled) setBases(null);
      },
    );
    return () => {
      cancelled = true;
    };
    // picked is read for its base revision info only; ids and timestamps drive reloading.
  }, [doc.id, baseId, claudeId, claudeUpdated, baseUpdated, editor]);

  // Compute the marks now and (debounced) after every document change.
  useEffect(() => {
    if (!bases) {
      setMarks(NO_MARKS);
      return;
    }
    let timer: number | null = null;
    const compute = () => {
      timer = null;
      if (editor.isDestroyed) return;
      const started = performance.now();
      const next = computeChangeMarks(bases.base, bases.claudeHead, editor.state.doc);
      const timings = (window.__cmuChangeMarkTimings ??= []);
      timings.push(performance.now() - started);
      if (timings.length > 50) timings.shift();
      setMarks(next);
    };
    compute();
    const onUpdate = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(compute, RECOMPUTE_DELAY);
    };
    editor.on('update', onUpdate);
    return () => {
      editor.off('update', onUpdate);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [bases, editor]);

  // Push the marks into the editor.
  useEffect(() => {
    if (editor.isDestroyed) return;
    editor.view.dispatch(editor.state.tr.setMeta(changeMarksKey, hidden || !marks.hunks.length ? null : marks).setMeta('addToHistory', false));
  }, [marks, hidden, editor]);
  useEffect(
    () => () => {
      if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(changeMarksKey, null));
    },
    [editor],
  );

  const hunks = useMemo(() => claudeHunks(marks), [marks]);
  const ownChanges = marks.hunks.length - hunks.length;

  const goTo = useCallback(
    (direction: 1 | -1) => {
      if (!hunks.length) return;
      const next = current === -1 ? (direction === 1 ? 0 : hunks.length - 1) : (current + direction + hunks.length) % hunks.length;
      setCurrent(next);
      if (hidden) {
        setHidden(false);
        saveSetting('changes.hidden', false);
      }
      revealBlock(editor, hunks[next].pos, scrollContainer);
    },
    [hunks, current, editor, scrollContainer, hidden],
  );

  useEffect(() => {
    if (current >= hunks.length) setCurrent(hunks.length ? hunks.length - 1 : -1);
  }, [hunks.length, current]);

  useEffect(() => {
    if (!hunks.length) return;
    const onKey = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || !event.altKey || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
      event.preventDefault();
      goTo(event.key === 'ArrowDown' ? 1 : -1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hunks.length, goTo]);

  const markSeen = async () => {
    const head = Math.max(revisions[0]?.id ?? 0, doc.headRev ?? 0, picked?.claude.id ?? 0);
    setSeenLocally(head);
    setPopover(null);
    try {
      await api.markSeen(doc.id, head);
    } catch (error) {
      setSeenLocally(null);
      toast.show(`Konnte nicht als gesehen markieren: ${errorText(error)}`, 'error');
    }
  };

  /**
   * Undoes marks as an ordinary (undoable, synced) editor transaction by the user. Targets
   * are verified against the live document first; stale ones are looked up again in freshly
   * computed marks.
   */
  const reject = (rejections: Rejection[]): number => {
    if (editor.isDestroyed || !bases) return 0;
    const resolved = resolveRejections(editor.state.doc, rejections, () => {
      const fresh = computeChangeMarks(bases.base, bases.claudeHead, editor.state.doc);
      setMarks(fresh);
      return fresh;
    });
    if (!resolved) {
      toast.show('Das Dokument hat sich gerade geändert — bitte noch einmal');
      return 0;
    }
    const tr = editor.state.tr;
    const applied = applyRejections(editor.state, tr, resolved);
    if (applied) {
      editor.view.dispatch(tr);
      editor.view.focus();
    } else toast.show('Das Dokument hat sich gerade geändert — bitte noch einmal');
    return applied;
  };

  const rejectAll = () => {
    setConfirmAll(false);
    const { rejections, skipped } = claudeRejections(marks);
    if (!reject(rejections)) return;
    toast.show(skipped ? `Änderungen von Claude zurückgenommen; ${plural(skipped, 'Stelle mit eigenen Änderungen blieb', 'Stellen mit eigenen Änderungen blieben')} unverändert.` : 'Änderungen von Claude zurückgenommen (⌘Z / Strg+Z macht es rückgängig).');
  };

  const toggleHidden = () => {
    setHidden(!hidden);
    saveSetting('changes.hidden', !hidden);
    setPopover(null);
  };

  // Gutter clicks on marked blocks and hover/click on removal markers open a popover.
  useEffect(() => {
    const dom = editor.view.dom;
    const openFor = (element: HTMLElement, y: number, pinned: boolean) => {
      const id = element.dataset.cmId;
      if (!id) return;
      const rect = element.getBoundingClientRect();
      setPopover({ id, top: Math.max(y, rect.top) + 14, left: rect.left, pinned });
    };
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      const removed = target.closest<HTMLElement>('.cm-removed');
      if (removed) {
        event.preventDefault();
        openFor(removed, removed.getBoundingClientRect().top, true);
        return;
      }
      const block = target.closest<HTMLElement>('.cm-mark');
      if (block && inGutter(block, dom, event.clientX)) {
        event.preventDefault();
        openFor(block, event.clientY, true);
      }
    };
    const onOver = (event: MouseEvent) => {
      const removed = (event.target as HTMLElement).closest<HTMLElement>('.cm-removed');
      if (!removed) return;
      if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
      hoverTimer.current = window.setTimeout(() => {
        setPopover((existing) => (existing?.pinned ? existing : null));
        openFor(removed, removed.getBoundingClientRect().top, false);
      }, 250);
    };
    const onOut = (event: MouseEvent) => {
      const removed = (event.target as HTMLElement).closest<HTMLElement>('.cm-removed');
      if (!removed) return;
      if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
      hoverTimer.current = window.setTimeout(() => setPopover((existing) => (existing && !existing.pinned ? null : existing)), 250);
    };
    dom.addEventListener('mousedown', onMouseDown);
    dom.addEventListener('mouseover', onOver);
    dom.addEventListener('mouseout', onOut);
    return () => {
      dom.removeEventListener('mousedown', onMouseDown);
      dom.removeEventListener('mouseover', onOver);
      dom.removeEventListener('mouseout', onOut);
    };
  }, [editor]);

  // Reveal requests from the history views and the search page.
  useEffect(() => {
    let timer: number | null = null;
    const serve = () => {
      const request = takeReveal(doc.id);
      if (!request) return;
      // Give the router a moment to swap the diff view for the editor.
      timer = window.setTimeout(() => {
        if (editor.isDestroyed) return;
        const pos = locate(editor, request);
        if (pos === null) {
          toast.show(request.kind === 'texts' ? 'Die geänderte Stelle gibt es im aktuellen Dokument nicht mehr.' : 'Treffer im aktuellen Dokument nicht gefunden.');
          return;
        }
        revealBlock(editor, pos, scrollContainer);
      }, 60);
    };
    serve();
    const unsubscribe = onRevealRequest(serve);
    return () => {
      unsubscribe();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [doc.id, editor, scrollContainer, toast]);

  if (!active) return null;
  const since = bases?.baseRev ?? picked.base;
  const sinceText = isBaseline(since) ? 'dem Ausgangsstand' : shortTime(since.updatedAt);
  return (
    <>
      <div className="change-bar" role="status" data-testid="change-bar">
        <span className="change-bar-dot" aria-hidden="true" />
        <span className="change-bar-text" title={`Zuletzt gesehen: ${absoluteTime(since.updatedAt)}`}>
          {hunks.length
            ? `${plural(hunks.length, 'Änderung', 'Änderungen')} von Claude seit ${sinceText}`
            : bases
              ? `Claude hat das Dokument seit ${sinceText} geändert – inhaltlich ist nichts mehr anders.`
              : 'Lade Änderungen …'}
          {ownChanges > 0 && <span className="change-bar-own"> · {plural(ownChanges, 'eigene Änderung', 'eigene Änderungen')}</span>}
        </span>
        {hunks.length > 0 && (
          <span className="change-bar-nav">
            {current >= 0 && (
              <span className="change-bar-pos">
                {current + 1}/{hunks.length}
              </span>
            )}
            <button type="button" className="icon-button" onClick={() => goTo(-1)} title="Vorherige Änderung (⌘⌥↑ / Strg+Alt+↑)" aria-label="Vorherige Änderung">
              <HIcon name="arrowUp" size={16} />
            </button>
            <button type="button" className="icon-button" onClick={() => goTo(1)} title="Nächste Änderung (⌘⌥↓ / Strg+Alt+↓)" aria-label="Nächste Änderung">
              <HIcon name="arrowDown" size={16} />
            </button>
            <button type="button" className="icon-button" onClick={toggleHidden} aria-pressed={hidden} title={hidden ? 'Markierungen einblenden' : 'Markierungen ausblenden'} aria-label={hidden ? 'Markierungen einblenden' : 'Markierungen ausblenden'}>
              <HIcon name={hidden ? 'eyeOff' : 'eye'} size={16} />
            </button>
          </span>
        )}
        <button type="button" className="button change-bar-seen" onClick={markSeen}>
          <HIcon name="check" /> Als gesehen markieren
        </button>
        {hunks.length > 0 && (
          <button
            type="button"
            className="icon-button"
            title="Weitere Aktionen"
            aria-label="Weitere Aktionen"
            data-testid="change-bar-more"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setMenu({ x: rect.right - 220, y: rect.bottom + 4 });
            }}
          >
            <Icon name="more" />
          </button>
        )}
      </div>
      {menu && (
        <Menu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[{ label: 'Alle Änderungen zurücknehmen …', danger: true, onSelect: () => setConfirmAll(true) }]}
        />
      )}
      {confirmAll && (
        <div className="revision-confirm change-confirm" role="alertdialog" aria-label="Alle Änderungen zurücknehmen">
          <p>
            {plural(hunks.length, 'Änderung', 'Änderungen')} von Claude zurücknehmen? Die geänderten Stellen bekommen wieder ihren gesehenen Stand; das ist eine normale
            Bearbeitung und lässt sich mit {MOD_LABEL}Z rückgängig machen.
            {ownChanges > 0 && ' Stellen, an denen du selbst etwas geändert hast, bleiben, wie sie sind.'}
          </p>
          <div className="revision-confirm-actions">
            <button type="button" className="button button-primary" onClick={rejectAll}>
              Zurücknehmen
            </button>
            <button type="button" className="button" onClick={() => setConfirmAll(false)}>
              Abbrechen
            </button>
          </div>
        </div>
      )}
      {popover && !hidden && (
        <MarkPopover
          editor={editor}
          popover={popover}
          marks={marks}
          docPath={doc.path}
          onClose={() => setPopover(null)}
          onReject={(rejection) => {
            setPopover(null);
            reject([rejection]);
          }}
        />
      )}
    </>
  );
}

function MarkPopover({
  editor,
  popover,
  marks,
  docPath,
  onClose,
  onReject,
}: {
  editor: Editor;
  popover: Popover;
  marks: ChangeMarks;
  docPath: string;
  onClose: () => void;
  onReject: (rejection: Rejection) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ top: popover.top, left: popover.left });

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const top = popover.top + rect.height > window.innerHeight - 12 ? Math.max(12, window.innerHeight - 12 - rect.height) : popover.top;
    const left = Math.min(Math.max(12, popover.left - 12), window.innerWidth - rect.width - 12);
    setPosition({ top, left });
  }, [popover]);

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (ref.current?.contains(target) || target.closest('.cm-removed') || target.closest('.cm-mark')) return;
      onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const block = marks.blocks.find((item) => item.id === popover.id);
  const removed = marks.removed.find((item) => item.id === popover.id);
  if (!block && !removed) return null;
  const mark = (block ?? removed)!;
  const { title, body } = removed ? removedContent(removed, docPath) : markContent(editor, block!, docPath);
  return createPortal(
    <div ref={ref} className="change-popover" style={{ top: position.top, left: position.left }} role="dialog" aria-label={title} data-testid="change-popover">
      <div className="change-popover-head">
        <span>{title}</span>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Schließen">
          ×
        </button>
      </div>
      <div className="change-popover-body">{body}</div>
      <div className="change-popover-foot">
        {mark.by === 'user' && block?.kind === 'changed' && <span className="change-popover-hint">Enthält auch deine eigenen Änderungen.</span>}
        <button type="button" className="button" onClick={() => onReject(rejectionFor(mark))} data-testid="change-reject">
          <HIcon name="restore" /> {rejectionLabel(mark)}
        </button>
      </div>
    </div>,
    document.body,
  );
}

const who = (mark: MarkedBlock | RemovedMarker) => (mark.by === 'claude' ? 'Claude' : 'dir');

/**
 * A row or item shown on its own: a table with the header row and just that row (the header
 * cells label the columns), or a one-item list of the same kind.
 */
function standalone(container: PmNode | null, unit: MarkedBlock['unit'], children: PmNode[]): PmNode[] {
  if (!container || unit === 'block') return children;
  if (unit === 'row') {
    const header = container.firstChild;
    return [container.type.create(container.attrs, header && !children.includes(header) ? [header, ...children] : children)];
  }
  return [container.type.create(container.attrs, children)];
}

function removedContent(removed: RemovedMarker, docPath: string) {
  return {
    title: `Von ${who(removed)} entfernt`,
    body: <RichBlocks blocks={standalone(removed.container, removed.unit, removed.blocks)} docPath={docPath} className="diff-block diff-removed" />,
  };
}

function markContent(editor: Editor, block: MarkedBlock, docPath: string) {
  const live = editor.isDestroyed ? null : editor.state.doc.nodeAt(block.pos);
  const current = live && live.type === block.node.type ? live : block.node;
  const taskText = block.task === 'checked' ? 'abgehakt' : block.task === 'unchecked' ? 'wieder geöffnet' : null;
  if (!block.oldBlock) {
    const what = block.unit === 'row' ? 'Diese Zeile ist neu.' : block.unit === 'item' ? 'Dieser Punkt ist neu.' : 'Dieser Block ist neu.';
    return { title: `Von ${who(block)} hinzugefügt`, body: <p className="change-popover-note">{what}</p> };
  }
  if (taskText && block.oldBlock.content.eq(current.content)) {
    return {
      title: `Von ${who(block)} ${taskText}`,
      body: <RichBlocks blocks={standalone(block.container, block.unit, [current])} docPath={docPath} className="diff-block" />,
    };
  }
  const [oldBlock] = standalone(block.container, block.unit, [block.oldBlock]);
  const [newBlock] = standalone(block.container, block.unit, [current]);
  return {
    title: taskText ? `Von ${who(block)} geändert und ${taskText} – vorher → jetzt` : `Von ${who(block)} geändert – vorher → jetzt`,
    body: <ChangedBlock oldBlock={oldBlock} newBlock={newBlock} docPath={docPath} />,
  };
}
