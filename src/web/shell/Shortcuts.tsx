import { useEffect, useMemo, useRef, useState } from 'react';
import type { HeadingInfo } from '../../shared/anchors.ts';
import type { DocInfo } from '../../shared/api.ts';
import { useEditorContext } from '../editor/EditorContext.tsx';
import { MOD } from '../editor/Toolbar.tsx';
import { loadHeadingIndex } from '../links/docCache.ts';
import { docLabel } from '../links/paths.ts';
import { docUrl, navigate } from '../lib/router.ts';
import { useApp } from '../state/app.tsx';

/** Subsequence match: higher is better, 0 = no match. Prefix, word start and contiguous runs score more. */
export function fuzzyScore(text: string, query: string): number {
  const target = text.toLowerCase();
  const wanted = query.toLowerCase().replace(/\s+/g, '');
  if (!wanted) return 1;
  if (target.includes(wanted)) return 1000 - target.indexOf(wanted) - target.length / 100 + (target.startsWith(wanted) ? 200 : 0);
  let score = 0;
  let pos = 0;
  let run = 0;
  for (const char of wanted) {
    const found = target.indexOf(char, pos);
    if (found < 0) return 0;
    run = found === pos ? run + 1 : 0;
    const boundary = found === 0 || /[\s/_.-]/.test(target[found - 1]);
    score += 1 + run * 2 + (boundary ? 3 : 0) - Math.min(found - pos, 6) * 0.1;
    pos = found + 1;
  }
  return score;
}

interface Entry {
  key: string;
  title: string;
  detail: string;
  url: string;
  score: number;
}

export function quickOpenEntries(query: string, docs: DocInfo[], headingIndex: Map<number, HeadingInfo[]>, limit = 40): Entry[] {
  const out: Entry[] = [];
  if (query.startsWith('#')) {
    const wanted = query.slice(1).trim();
    for (const doc of docs) {
      for (const heading of headingIndex.get(doc.id) ?? []) {
        const score = fuzzyScore(heading.text, wanted);
        if (score > 0) out.push({ key: `h${doc.id}:${heading.slug}`, title: `${'#'.repeat(heading.level)} ${heading.text}`, detail: doc.path, url: docUrl(doc.path, heading.slug), score });
      }
    }
  } else {
    for (const doc of docs) {
      const score = Math.max(fuzzyScore(docLabel(doc), query), fuzzyScore(doc.path, query) * 0.9);
      if (score > 0) out.push({ key: `d${doc.id}`, title: docLabel(doc), detail: doc.path, url: docUrl(doc.path), score });
    }
  }
  out.sort((a, b) => b.score - a.score || a.detail.localeCompare(b.detail));
  return out.slice(0, limit);
}

/** Cmd/Ctrl+O: jump to a document by title or path; `#text` searches headings of all documents. */
export function QuickOpen({ onClose }: { onClose: () => void }) {
  const { tree } = useApp();
  const docs = useMemo(() => tree?.docs ?? [], [tree]);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [headingIndex, setHeadingIndex] = useState<Map<number, HeadingInfo[]>>(() => new Map());
  const listRef = useRef<HTMLUListElement>(null);
  const headings = query.startsWith('#');

  useEffect(() => {
    if (!headings) return;
    let cancelled = false;
    void loadHeadingIndex(docs).then((result) => {
      if (!cancelled) setHeadingIndex(result);
    });
    return () => {
      cancelled = true;
    };
  }, [headings, docs]);

  const entries = useMemo(() => quickOpenEntries(query, docs, headingIndex), [query, docs, headingIndex]);
  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  const choose = (entry: Entry | undefined) => {
    if (!entry) return;
    onClose();
    navigate(entry.url);
  };

  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="dialog quick-open" role="dialog" aria-modal="true" aria-label="Dokument öffnen" data-testid="quick-open">
        <input
          autoFocus
          className="dialog-input"
          placeholder="Dokument öffnen … (# für Überschriften)"
          aria-label="Dokument suchen"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') setIndex((value) => Math.min(value + 1, entries.length - 1));
            else if (event.key === 'ArrowUp') setIndex((value) => Math.max(value - 1, 0));
            else if (event.key === 'Enter') choose(entries[index]);
            else if (event.key === 'Escape') onClose();
            else return;
            event.preventDefault();
          }}
        />
        <ul className="dialog-list" role="listbox" ref={listRef}>
          {entries.map((entry, position) => (
            <li
              key={entry.key}
              role="option"
              aria-selected={position === index}
              className={position === index ? 'is-selected' : undefined}
              onMouseEnter={() => setIndex(position)}
              onClick={() => choose(entry)}
            >
              <span className="dialog-item-title">{entry.title}</span>
              <span className="dialog-item-detail">{entry.detail}</span>
            </li>
          ))}
          {!entries.length && <li className="dialog-empty">{headings ? 'Keine Überschrift gefunden' : 'Kein Dokument gefunden'}</li>}
        </ul>
        <div className="dialog-footer">
          <span className="muted">↑↓ wählen · ↵ öffnen · Esc schließen</span>
        </div>
      </div>
    </div>
  );
}

const SHORTCUTS: { group: string; items: [string, string][] }[] = [
  {
    group: 'Navigation',
    items: [
      [`${MOD}O`, 'Dokument öffnen (mit # nach Überschriften suchen)'],
      [`${MOD}Klick`, 'Link im Dokument folgen'],
      [`${MOD}⌥↓ / ${MOD}⌥↑`, 'Nächste / vorherige Änderung von Claude'],
      ['?', 'Diese Übersicht'],
    ],
  },
  {
    group: 'Schreiben',
    items: [
      [`${MOD}K`, 'Link einfügen oder ändern'],
      ['[[', 'Link auf Dokument oder Überschrift'],
      [`${MOD}B / ${MOD}I / ${MOD}E`, 'Fett / Kursiv / Code'],
      [`${MOD}Z / ${MOD}⇧Z`, 'Rückgängig / Wiederholen'],
    ],
  },
  {
    group: 'Mit Claude',
    items: [
      [`${MOD}⇧M`, 'Frage / Anmerkung zur Markierung'],
      [`${MOD}↵ / ⌥↵`, 'Senden / Sammeln (im Eingabefeld)'],
      [`${MOD}⌥V / ${MOD}⇧V`, 'Zwischenablage als Anhang / als Text einfügen (im Eingabefeld)'],
    ],
  },
  {
    group: 'Verlauf und Suche',
    items: [
      ['N / P', 'Nächste / vorherige Änderung (Verlaufsansicht)'],
      ['Esc', 'Verlaufsansicht schließen'],
      ['↑ ↓ ↵', 'Trefferliste der Suche'],
    ],
  },
];

export function ShortcutHelp({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="dialog shortcut-help" role="dialog" aria-modal="true" aria-label="Tastenkürzel" data-testid="shortcut-help">
        <h2>Tastenkürzel</h2>
        {SHORTCUTS.map((group) => (
          <section key={group.group}>
            <h3>{group.group}</h3>
            <dl>
              {group.items.map(([keys, text]) => (
                <div key={keys}>
                  <dt>
                    <kbd>{keys}</kbd>
                  </dt>
                  <dd>{text}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
        <div className="dialog-footer">
          <span className="muted">Esc schließt</span>
        </div>
      </div>
    </div>
  );
}

function isTyping(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  return element.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName);
}

/** Global shortcuts and the dialogs behind them. */
export function Shortcuts({ quickOpen, onQuickOpen, help, onHelp }: { quickOpen: boolean; onQuickOpen: (open: boolean) => void; help: boolean; onHelp: (open: boolean) => void }) {
  const { editor, onAskAboutSelection } = useEditorContext();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (mod && !event.shiftKey && !event.altKey && key === 'o') {
        event.preventDefault();
        onQuickOpen(true);
      } else if (mod && event.shiftKey && !event.altKey && key === 'm') {
        event.preventDefault();
        if (!editor || editor.isDestroyed) return;
        const { from, to, empty } = editor.state.selection;
        if (!empty) onAskAboutSelection({ from, to });
      } else if (event.key === '?' && !mod && !event.altKey && !isTyping(event.target)) {
        event.preventDefault();
        onHelp(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor, onAskAboutSelection, onQuickOpen, onHelp]);

  return (
    <>
      {quickOpen && <QuickOpen onClose={() => onQuickOpen(false)} />}
      {help && <ShortcutHelp onClose={() => onHelp(false)} />}
    </>
  );
}
