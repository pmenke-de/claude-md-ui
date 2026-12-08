import { type FormEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import type { SearchHit } from '../../shared/api.ts';
import { api, errorText } from '../lib/api.ts';
import { docUrl, navigate } from '../lib/router.ts';
import { requestReveal, threadUrl } from './data.ts';
import { absoluteTime, authorLabel, matchRanges, relativeTime } from './format.ts';
import { HIcon } from './icons.tsx';
import './history.css';

function Highlighted({ text, query, matches }: { text: string; query: string; matches?: [number, number][] }) {
  const ranges = matches ?? matchRanges(text, query);
  if (!ranges.length) return <>{text}</>;
  const parts = [];
  let pos = 0;
  ranges.forEach(([from, to], index) => {
    if (from > pos) parts.push(text.slice(pos, from));
    parts.push(
      <mark key={index} className="search-mark">
        {text.slice(from, to)}
      </mark>,
    );
    pos = to;
  });
  parts.push(text.slice(pos));
  return <>{parts}</>;
}

function openHit(hit: SearchHit, query: string) {
  if (hit.type === 'doc') {
    requestReveal({ docId: hit.docId, kind: 'search', query, line: hit.line });
    navigate(docUrl(hit.path));
  } else {
    navigate(threadUrl(hit.path, hit.threadId));
  }
}

/** `/search?q=`: full-text hits in documents and messages. */
export function SearchPage({ query }: { query: string }) {
  const [input, setInput] = useState(query);
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => setInput(query), [query]);

  useEffect(() => {
    setSelected(0);
    setError(null);
    if (!query.trim()) {
      setHits([]);
      return;
    }
    setHits(null);
    let cancelled = false;
    api.search(query).then(
      (response) => {
        if (!cancelled) setHits(response.hits);
      },
      (failure: unknown) => {
        if (!cancelled) setError(errorText(failure));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [query]);

  const docHits = useMemo(() => (hits ?? []).filter((hit) => hit.type === 'doc'), [hits]);
  const messageHits = useMemo(() => (hits ?? []).filter((hit) => hit.type === 'message'), [hits]);
  const ordered = useMemo(() => [...docHits, ...messageHits], [docHits, messageHits]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!ordered.length) return;
      const target = event.target as HTMLElement | null;
      const inField = !!target?.closest('input, textarea, [contenteditable="true"]');
      const inPageInput = !!target?.closest('.search-form');
      if (inField && !inPageInput) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setSelected((index) => Math.max(0, Math.min(ordered.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))));
      } else if (event.key === 'Enter' && !inPageInput) {
        event.preventDefault();
        openHit(ordered[selected], query);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ordered, selected, query]);

  useEffect(() => {
    listRef.current?.querySelector('.search-hit.is-selected')?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = input.trim();
    // Enter on an unchanged query opens the selected hit.
    if (value === query.trim() && ordered.length) {
      openHit(ordered[selected], query);
      return;
    }
    if (value) navigate(`/search?q=${encodeURIComponent(value)}`, { replace: true });
  };

  let index = -1;
  const hitButton = (hit: SearchHit, body: ReactNode) => {
    index++;
    const current = index;
    return (
      <li key={hit.type === 'doc' ? `d${hit.docId}` : `m${hit.messageId}`}>
        <button type="button" className={`search-hit${current === selected ? ' is-selected' : ''}`} onClick={() => openHit(hit, query)} onMouseEnter={() => setSelected(current)}>
          {body}
        </button>
      </li>
    );
  };

  return (
    <div className="search-page" data-testid="search-page">
      <h1>Suche</h1>
      <form className="search-form" role="search" onSubmit={submit}>
        <input type="search" value={input} onChange={(event) => setInput(event.target.value)} placeholder="Dokumente und Nachrichten durchsuchen" aria-label="Suchbegriff" autoFocus />
        <button type="submit" className="button">
          Suchen
        </button>
      </form>
      {!query.trim() && <p className="search-hint">Suchbegriff eingeben. Mehrere Wörter müssen alle vorkommen.</p>}
      {error && <p className="activity-empty">Suche fehlgeschlagen: {error}</p>}
      {hits === null && !error && query.trim() && <p className="search-hint">Suche …</p>}
      {hits && query.trim() && !hits.length && <p className="activity-empty">Keine Treffer für „{query}“.</p>}
      <div ref={listRef}>
        {docHits.length > 0 && (
          <section className="search-section">
            <h2>Dokumente ({docHits.length})</h2>
            <ul className="search-results">
              {docHits.map((hit) =>
                hit.type === 'doc'
                  ? hitButton(
                      hit,
                      <>
                        <span className="search-hit-title">
                          <HIcon name="file" />
                          <Highlighted text={hit.title ?? hit.path} query={query} />
                          <span className="search-hit-path">
                            {hit.path}:{hit.line}
                          </span>
                        </span>
                        {hit.heading.length > 0 && <span className="search-hit-heading">{hit.heading.join(' › ')}</span>}
                        <span className="search-hit-snippet">
                          <Highlighted text={hit.snippet} query={query} matches={hit.matches} />
                        </span>
                      </>,
                    )
                  : null,
              )}
            </ul>
          </section>
        )}
        {messageHits.length > 0 && (
          <section className="search-section">
            <h2>Nachrichten ({messageHits.length})</h2>
            <ul className="search-results">
              {messageHits.map((hit) =>
                hit.type === 'message'
                  ? hitButton(
                      hit,
                      <>
                        <span className="search-hit-title">
                          <span className={`author-chip author-${hit.author}`}>{authorLabel(hit.author)}</span>
                          <span className="search-hit-path">{hit.path ?? 'Projekt'}</span>
                          <span className="search-hit-path" title={absoluteTime(hit.createdAt)}>
                            {relativeTime(hit.createdAt)}
                          </span>
                        </span>
                        <span className="search-hit-snippet">
                          <Highlighted text={hit.snippet} query={query} matches={hit.matches} />
                        </span>
                      </>,
                    )
                  : null,
              )}
            </ul>
          </section>
        )}
        {ordered.length > 0 && <p className="search-hint">↑ / ↓ wählen, Enter öffnet.</p>}
      </div>
    </div>
  );
}
