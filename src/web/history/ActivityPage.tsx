import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ActivityItem, DocInfo } from '../../shared/api.ts';
import { lineStats } from '../../shared/blockdiff.ts';
import { api, errorText } from '../lib/api.ts';
import { onEventsReconnect, useUiEvents } from '../lib/events.ts';
import { docUrl, handleLinkClick, navigate } from '../lib/router.ts';
import { loadSetting, saveSetting } from '../lib/storage.ts';
import { useToast } from '../lib/toast.tsx';
import { useApp } from '../state/app.tsx';
import { revisionUrl, threadUrl } from './data.ts';
import { ConflictChip } from './ConflictNotice.tsx';
import { KindText } from './KindText.tsx';
import { RefText } from '../refs/render.tsx';
import { absoluteTime, authorLabel, dayKey, dayLabel, isBaseline, plural, relativeTime, shortTime, timeOfDay } from './format.ts';
import { HIcon } from './icons.tsx';
import { DiffBody, DiffModeToggle, showInDocument, Stats, useDiffMode, useRevisionDiff } from './RevisionView.tsx';
import './history.css';

const PAGE = 50;

type AuthorFilter = 'all' | 'claude' | 'user';
type TypeFilter = 'all' | 'revision' | 'message';

function itemKey(item: ActivityItem): string {
  return item.type === 'revision' ? `r${item.revision.id}` : `m${item.message.id}`;
}

function itemDocId(item: ActivityItem): number | null {
  return item.type === 'revision' ? item.revision.docId : item.docId;
}

function sortItems(items: ActivityItem[]): ActivityItem[] {
  return items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/** Documents with Claude changes the user has not seen, with line stats since then. */
function UnseenBox({ docs }: { docs: DocInfo[] }) {
  const toast = useToast();
  const [stats, setStats] = useState<Map<number, { added: number; removed: number; since: string | null }>>(new Map());
  const [busy, setBusy] = useState(false);
  const key = docs.map((doc) => `${doc.id}@${doc.headRev}/${doc.userSeenRev}`).join(',');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = new Map<number, { added: number; removed: number; since: string | null }>();
      await Promise.all(
        docs.map(async (doc) => {
          try {
            const [seen, current] = await Promise.all([doc.userSeenRev === null ? null : api.revision(doc.userSeenRev), api.markdown(doc.id)]);
            result.set(doc.id, { ...lineStats(seen?.content ?? '', current.markdown), since: seen?.updatedAt ?? null });
          } catch {
            // Stats are optional; the entry is still listed.
          }
        }),
      );
      if (!cancelled) setStats(result);
    })();
    return () => {
      cancelled = true;
    };
    // `key` captures every input that changes the stats.
  }, [key]);

  if (!docs.length) return null;
  const markAll = async () => {
    setBusy(true);
    try {
      await Promise.all(docs.map((doc) => (doc.headRev === null ? null : api.markSeen(doc.id, doc.headRev))));
    } catch (error) {
      toast.show(`Konnte nicht alle als gesehen markieren: ${errorText(error)}`, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="unseen-box" data-testid="unseen-box">
      <div className="unseen-box-head">
        <span className="unseen-dot" aria-hidden="true" />
        <h2>Ungesehene Änderungen von Claude</h2>
        <button type="button" className="button" onClick={markAll} disabled={busy}>
          <HIcon name="check" /> Alle als gesehen markieren
        </button>
      </div>
      <ul className="unseen-list">
        {docs.map((doc) => {
          const stat = stats.get(doc.id);
          return (
            <li key={doc.id}>
              <a href={docUrl(doc.path)} onClick={handleLinkClick}>
                <span className="unseen-title">{doc.title ?? doc.path.slice(doc.path.lastIndexOf('/') + 1)}</span> <span className="unseen-path">{doc.path}</span>
              </a>
              {stat && <Stats added={stat.added} removed={stat.removed} />}
              {stat?.since && (
                <span className="unseen-since" title={absoluteTime(stat.since)}>
                  seit {shortTime(stat.since)}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function ExpandedRevision({ item }: { item: Extract<ActivityItem, { type: 'revision' }> }) {
  const { revision } = item;
  const { data, error } = useRevisionDiff(revision.id, 'previous');
  const [mode, setMode] = useDiffMode();
  return (
    <div className="activity-expanded">
      <div className="activity-expanded-actions">
        <button type="button" className="button" disabled={!data || revision.kind === 'delete'} onClick={() => data && showInDocument(revision.docId, revision.path, data.parsed)}>
          <HIcon name="target" /> Im Dokument zeigen
        </button>
        <button type="button" className="button" onClick={() => navigate(revisionUrl(revision.path, revision.id))} disabled={revision.kind === 'delete'}>
          Im Verlauf öffnen
        </button>
        <span className="spacer" />
        <DiffModeToggle mode={mode} onChange={setMode} />
      </div>
      {error && <p className="diff-empty">Konnte die Änderung nicht laden: {error}</p>}
      {!data && !error && <p className="diff-empty">Lade …</p>}
      {data && <DiffBody data={data} mode={mode} docPath={revision.path} />}
    </div>
  );
}

function ActivityEntry({ item, expanded, onToggle, now }: { item: ActivityItem; expanded: boolean; onToggle: () => void; now: Date }) {
  if (item.type === 'revision') {
    const { revision } = item;
    return (
      <li className="activity-item" data-testid="activity-revision">
        <button type="button" className="activity-row" onClick={onToggle} aria-expanded={expanded}>
          <span className="activity-time" title={absoluteTime(item.at)}>
            {timeOfDay(item.at)}
          </span>
          <span className="activity-main">
            <span className="activity-line">
              <span className={`author-chip author-${revision.author}`}>{authorLabel(revision.author)}</span>
              <span className="activity-doc">{revision.path}</span>
              <span className="activity-what">
                <KindText revision={revision} />
                {revision.kind === 'rename' && ` (von ${revision.fromPath ?? '?'})`}
              </span>
              <ConflictChip revision={revision} />
              {revision.kind !== 'rename' && <Stats added={revision.added} removed={revision.removed} />}
            </span>
          </span>
          <span className="activity-chevron" title={relativeTime(item.at, now)}>
            <HIcon name={expanded ? 'chevronDown' : 'chevronRight'} />
          </span>
        </button>
        {expanded && <ExpandedRevision item={item} />}
      </li>
    );
  }
  const { message } = item;
  return (
    <li className="activity-item" data-testid="activity-message">
      <button type="button" className="activity-row" onClick={() => navigate(threadUrl(item.path, item.threadId))} title="Thread öffnen">
        <span className="activity-time" title={absoluteTime(item.at)}>
          {timeOfDay(item.at)}
        </span>
        <span className="activity-main">
          <span className="activity-line">
            <span className={`author-chip author-${message.author}`}>{authorLabel(message.author)}</span>
            <span className="activity-doc">{item.path ?? 'Projekt'}</span>
            <span className="activity-what">
              <HIcon name="message" size={12} /> Nachricht{message.collected ? ' (gesammelt)' : ''}
            </span>
          </span>
          {item.quote && <span className="activity-quote">{item.quote}</span>}
          <span className="activity-body">
            <RefText text={message.body} basePath={item.path} />
          </span>
        </span>
      </button>
    </li>
  );
}

function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** `/activity`: revisions and messages of all documents, newest first. */
export function ActivityPage() {
  const { tree } = useApp();
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [author, setAuthor] = useState<AuthorFilter>(() => loadSetting('activity.author', 'all'));
  const [type, setType] = useState<TypeFilter>(() => loadSetting('activity.type', 'all'));
  const [docFilter, setDocFilter] = useState<number | null>(null);
  const refreshTimer = useRef<number | null>(null);
  const now = useNow();

  const loadFirst = useCallback(async (merge: boolean) => {
    try {
      const response = await api.activity(null, PAGE);
      setError(null);
      setItems((existing) => {
        if (!merge || !existing.length) return response.items;
        const fresh = new Map(response.items.map((item) => [itemKey(item), item]));
        const oldest = response.items[response.items.length - 1]?.at ?? '';
        const rest = existing.filter((item) => !fresh.has(itemKey(item)) && item.at < oldest);
        return sortItems([...response.items, ...rest]);
      });
      if (!merge) setNextBefore(response.nextBefore);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadFirst(false);
  }, [loadFirst]);
  useEffect(() => onEventsReconnect(() => void loadFirst(true)), [loadFirst]);
  useEffect(
    () => () => {
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    },
    [],
  );

  useUiEvents((event) => {
    if (event.type !== 'revision' && event.type !== 'thread' && event.type !== 'thread-deleted') return;
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      void loadFirst(true);
    }, 300);
  });

  const loadMore = async () => {
    if (!nextBefore) return;
    setLoading(true);
    try {
      const response = await api.activity(nextBefore, PAGE);
      setItems((existing) => {
        const keys = new Set(existing.map(itemKey));
        return sortItems([...existing, ...response.items.filter((item) => !keys.has(itemKey(item)))]);
      });
      setNextBefore(response.nextBefore);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  };

  const visible = useMemo(
    () =>
      items.filter((item) => {
        if (item.type === 'revision' && isBaseline(item.revision)) return false;
        if (type !== 'all' && item.type !== type) return false;
        const itemAuthor = item.type === 'revision' ? item.revision.author : item.message.author;
        if (author !== 'all' && itemAuthor !== author) return false;
        if (docFilter !== null && itemDocId(item) !== docFilter) return false;
        return true;
      }),
    [items, type, author, docFilter],
  );

  const groups = useMemo(() => {
    const result: { key: string; label: string; items: ActivityItem[] }[] = [];
    for (const item of visible) {
      const key = dayKey(item.at);
      const last = result[result.length - 1];
      if (last && last.key === key) last.items.push(item);
      else result.push({ key, label: dayLabel(item.at, now), items: [item] });
    }
    return result;
  }, [visible, now]);

  const docs = tree?.docs ?? [];
  const unseen = docs.filter((doc) => doc.unseenClaudeChanges).sort((a, b) => a.path.localeCompare(b.path));
  const toggle = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <div className="activity-page" data-testid="activity-page">
      <h1>Aktivität</h1>
      <UnseenBox docs={unseen} />
      <div className="activity-filters" role="toolbar" aria-label="Filter">
        <div className="segmented" role="group" aria-label="Wer">
          {(
            [
              ['all', 'Alle'],
              ['claude', 'Nur Claude'],
              ['user', 'Nur ich'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={author === value}
              onClick={() => {
                setAuthor(value);
                saveSetting('activity.author', value);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="segmented" role="group" aria-label="Was">
          {(
            [
              ['all', 'Alles'],
              ['revision', 'Änderungen'],
              ['message', 'Nachrichten'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={type === value}
              onClick={() => {
                setType(value);
                saveSetting('activity.type', value);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <select aria-label="Dokument" value={docFilter ?? ''} onChange={(event) => setDocFilter(event.target.value ? Number(event.target.value) : null)}>
          <option value="">Alle Dokumente</option>
          {[...docs]
            .sort((a, b) => a.path.localeCompare(b.path))
            .map((doc) => (
              <option key={doc.id} value={doc.id}>
                {doc.path}
              </option>
            ))}
        </select>
      </div>
      {error && <p className="activity-empty">Aktivität konnte nicht geladen werden: {error}</p>}
      {!loading && !error && !visible.length && <p className="activity-empty">{items.length ? 'Keine Einträge für diesen Filter.' : 'Noch keine Aktivität.'}</p>}
      {groups.map((group) => (
        <section key={group.key}>
          <h2 className="activity-day">{group.label}</h2>
          <ul className="activity-list">
            {group.items.map((item) => {
              const key = itemKey(item);
              return <ActivityEntry key={key} item={item} expanded={expanded.has(key)} onToggle={() => toggle(key)} now={now} />;
            })}
          </ul>
        </section>
      ))}
      {nextBefore && (
        <button type="button" className="button activity-more" onClick={loadMore} disabled={loading}>
          Mehr laden
        </button>
      )}
      {visible.length > 0 && items.length > visible.length && nextBefore && <p className="search-hint">{plural(items.length - visible.length, 'Eintrag', 'Einträge')} ausgefiltert.</p>}
    </div>
  );
}
