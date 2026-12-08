import { useEffect, useMemo, useRef, useState } from 'react';
import type { Thread } from '../../shared/api.ts';
import { useEditorContext } from '../editor/EditorContext.tsx';
import { api } from '../lib/api.ts';
import { docUrl, navigate } from '../lib/router.ts';
import { useApp } from '../state/app.tsx';
import { docLabel } from '../links/paths.ts';
import { Icon } from '../shell/icons.tsx';
import { Composer } from './Composer.tsx';
import { orderThreads, plural, previewText, relativeTime, truncate } from './format.ts';
import {
  collectedCount,
  clearLingering,
  dismissLingering,
  composeRequestStore,
  lingeringStore,
  needsAttention,
  panelStore,
  pendingStore,
  resolvedStore,
  revealThread,
  setActiveThread,
  setFilter,
  setPendingAnchor,
  setScope,
  type ThreadFilter,
  type ThreadScope,
  unreadCount,
  upsertThread,
  useStore,
  useThreads,
} from './store.ts';
import { ThreadCard } from './ThreadCard.tsx';
import { useNow } from './useNow.ts';

const FILTERS: { id: ThreadFilter; label: string }[] = [
  { id: 'open', label: 'Offen' },
  { id: 'resolved', label: 'Erledigt' },
  { id: 'all', label: 'Alle' },
];

function emptyText(scope: ThreadScope, filter: ThreadFilter, threads: Thread[]): string {
  const resolvedCount = threads.filter((thread) => thread.status === 'resolved').length;
  if (filter === 'resolved') return 'Keine erledigten Threads.';
  if (filter === 'open' && resolvedCount) return `Keine offenen Threads (${plural(resolvedCount, 'erledigter', 'erledigte')} unter „Erledigt“).`;
  if (scope === 'doc') return 'Noch keine Threads. Text markieren und „Frage / Anmerkung“ wählen – oder eine Nachricht zum ganzen Dokument schreiben.';
  return 'Keine Projekt-Threads. Hier geht es um Fragen, die kein einzelnes Dokument betreffen.';
}

function matchesFilter(thread: Thread, filter: ThreadFilter, shownAsOpen: (thread: Thread) => boolean) {
  if (filter === 'open') return shownAsOpen(thread);
  return filter === 'all' || thread.status === filter;
}

/** Moves a resolved thread that is still listed as open to "Erledigt", reading its replies. */
function dismissResolved(thread: Thread): void {
  dismissLingering(thread.id);
  if (thread.messages.some((message) => message.unread)) {
    api
      .readThread(thread.id)
      .then(upsertThread)
      .catch(() => {});
  }
}

/** Focuses a thread: opens its document if needed, then scrolls to its text. */
export function openThread(thread: Thread, currentDocId: number | null, reveal = true): void {
  if (thread.docId !== null && thread.docId !== currentDocId && thread.path) {
    setScope('doc');
    navigate(docUrl(thread.path));
  } else if (thread.docId === null) setScope('project');
  setActiveThread(thread.id);
  if (reveal && thread.docId !== null && thread.anchor) revealThread(thread.id);
}

function NewThreadComposer({ docId, onDone }: { docId: number | null; onDone?: () => void }) {
  const pending = useStore(pendingStore);
  const anchor = docId === null ? null : (pending.get(docId) ?? null);
  const label = docId === null ? 'Nachricht an Claude zum Projekt …' : anchor ? 'Frage oder Anmerkung zur Textstelle …' : 'Nachricht zum ganzen Dokument …';
  const draftKey = docId === null ? 'project:new' : anchor ? `doc:${docId}:anchored` : `doc:${docId}:new`;
  const cancel = () => {
    if (docId !== null && anchor) setPendingAnchor(docId, null);
    onDone?.();
  };
  return (
    <div className="new-thread" data-testid="new-thread">
      {anchor && (
        <blockquote className="panel-quote" data-testid="ask-quote">
          {truncate(anchor.quote, 300)}
        </blockquote>
      )}
      <Composer
        draftKey={draftKey}
        placeholder={label}
        autoFocus
        focusKey={anchor}
        onCancel={cancel}
        onSubmit={async (body, send) => {
          const thread = await api.createThread({ docId, anchor, body, send });
          upsertThread(thread);
          if (docId !== null && anchor) setPendingAnchor(docId, null);
          setActiveThread(thread.id);
          onDone?.();
        }}
      />
    </div>
  );
}

function ThreadList({ threads, emptyText, shownAsOpen }: { threads: Thread[]; emptyText: string; shownAsOpen: (thread: Thread) => boolean }) {
  const { doc } = useEditorContext();
  const { activeId } = useStore(panelStore);
  const resolved = useStore(resolvedStore);
  const ranges = resolved.docId === doc?.id ? resolved.ranges : new Map();
  if (!threads.length) return <p className="panel-empty">{emptyText}</p>;
  return (
    <div className="thread-list">
      {threads.map((thread) => (
        <ThreadCard
          key={thread.id}
          thread={thread}
          active={thread.id === activeId}
          resolvedButShown={thread.status === 'resolved' && shownAsOpen(thread)}
          orphaned={Boolean(thread.anchor) && ranges.has(thread.id) && ranges.get(thread.id) === null}
          onFocus={(reveal) => openThread(thread, doc?.id ?? null, reveal)}
          onDismissResolved={() => dismissResolved(thread)}
        />
      ))}
    </div>
  );
}

function Overview({ threads }: { threads: Thread[] }) {
  const { doc } = useEditorContext();
  const { docsById } = useApp();
  const now = useNow();
  const groups = useMemo(() => {
    const map = new Map<string, { title: string; path: string | null; threads: Thread[] }>();
    for (const thread of threads) {
      const key = thread.docId === null ? 'project' : `doc:${thread.docId}`;
      if (!map.has(key)) {
        const info = thread.docId === null ? undefined : docsById.get(thread.docId);
        map.set(key, { title: thread.docId === null ? 'Projekt' : info ? docLabel(info) : (thread.path ?? '?'), path: thread.path, threads: [] });
      }
      map.get(key)!.threads.push(thread);
    }
    return [...map.entries()].sort(([a, ga], [b, gb]) => (a === 'project' ? -1 : b === 'project' ? 1 : (ga.path ?? '').localeCompare(gb.path ?? '')));
  }, [threads, docsById]);
  if (!threads.length) return <p className="panel-empty">Keine offenen Threads im Projekt.</p>;
  return (
    <div className="thread-overview">
      {groups.map(([key, group]) => (
        <section key={key} className="overview-group">
          <h3 title={group.path ?? undefined}>{group.title}</h3>
          <ul>
            {group.threads.map((thread) => {
              const last = thread.messages[thread.messages.length - 1];
              const unread = unreadCount(thread);
              const collected = collectedCount(thread);
              return (
                <li key={thread.id}>
                  <button type="button" className="overview-item" data-testid="overview-item" onClick={() => openThread(thread, doc?.id ?? null)}>
                    {thread.docId !== null && <span className="overview-quote">{thread.anchor ? `„${truncate(thread.anchor.quote, 80)}“` : 'Ganzes Dokument'}</span>}
                    {last && (
                      <span className="overview-last">
                        <b>{last.author === 'claude' ? 'Claude' : 'Du'}:</b> {previewText(last.body, 110)}
                      </span>
                    )}
                    <span className="overview-meta">
                      {last && <span>{relativeTime(last.createdAt, now)}</span>}
                      {thread.status === 'resolved' && <span className="chip chip-resolved">erledigt</span>}
                      {unread > 0 && <span className="chip chip-unread">{unread} neu</span>}
                      {collected > 0 && <span className="chip chip-collected">{collected} gesammelt</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** Sidebar tab "Threads": conversation about the open document, the project, or all open threads. */
export function ThreadsPanel() {
  const { doc } = useEditorContext();
  const { loaded, byId } = useThreads();
  const { scope: chosenScope, filter } = useStore(panelStore);
  const pending = useStore(pendingStore);
  const resolved = useStore(resolvedStore);
  const [composing, setComposing] = useState<string | null>(null);
  const scope: ThreadScope = chosenScope === 'doc' && !doc ? 'project' : chosenScope;
  const all = useMemo(() => [...byId.values()], [byId]);

  // A resolved thread with an unread reply is listed as open; once read it stays (lingering) until the
  // list is shown anew: other scope, filter or document (not the first load of one), or the tab closed.
  const lingeringIds = useStore(lingeringStore);
  const listKey = useRef<{ scope: ThreadScope; filter: ThreadFilter; docId: number | null } | null>(null);
  useEffect(() => {
    const previous = listKey.current;
    const docId = doc?.id ?? null;
    listKey.current = { scope: chosenScope, filter, docId };
    if (previous && (previous.scope !== chosenScope || previous.filter !== filter || (previous.docId !== null && previous.docId !== docId))) clearLingering(true);
  }, [chosenScope, filter, doc]);
  useEffect(() => () => clearLingering(), []);
  const shownAsOpen = useMemo(() => (thread: Thread) => needsAttention(thread) || lingeringIds.has(thread.id), [lingeringIds]);

  const docThreads = useMemo(() => (doc ? all.filter((thread) => thread.docId === doc.id) : []), [all, doc]);
  const projectThreads = useMemo(() => all.filter((thread) => thread.docId === null), [all]);
  const openThreads = useMemo(() => all.filter(shownAsOpen), [all, shownAsOpen]);

  const counts: Record<ThreadScope, number> = {
    doc: docThreads.filter(needsAttention).length,
    project: projectThreads.filter(needsAttention).length,
    all: all.filter(needsAttention).length,
  };
  const unread: Record<ThreadScope, number> = {
    doc: docThreads.reduce((sum, thread) => sum + unreadCount(thread), 0),
    project: projectThreads.reduce((sum, thread) => sum + unreadCount(thread), 0),
    all: all.reduce((sum, thread) => sum + unreadCount(thread), 0),
  };

  const shown = useMemo(() => {
    if (scope === 'all') return openThreads;
    const list = (scope === 'doc' ? docThreads : projectThreads).filter((thread) => matchesFilter(thread, filter, shownAsOpen));
    const ranges = resolved.docId === doc?.id ? resolved.ranges : new Map();
    return scope === 'doc' ? orderThreads(list, ranges) : list.sort((a, b) => b.id - a.id);
  }, [scope, filter, docThreads, projectThreads, openThreads, resolved, doc, shownAsOpen]);

  const composerKey = scope === 'doc' ? `doc:${doc?.id}` : 'project';

  // "Frage an Claude" from the slash menu: the composer for the whole document.
  const composeRequest = useStore(composeRequestStore);
  useEffect(() => {
    if (!composeRequest || !doc || composeRequest.docId !== doc.id) return;
    composeRequestStore.set(null);
    setScope('doc');
    setComposing(`doc:${doc.id}`);
  }, [composeRequest, doc]);
  const hasPending = scope === 'doc' && doc !== null && pending.has(doc.id);
  const showComposer = hasPending || composing === composerKey;
  const scopes: { id: ThreadScope; label: string; disabled?: boolean; title?: string }[] = [
    { id: 'doc', label: 'Dokument', disabled: !doc, title: doc ? doc.path : 'Kein Dokument geöffnet' },
    { id: 'project', label: 'Projekt', title: 'Unterhaltung zum ganzen Projekt' },
    { id: 'all', label: 'Alle offen', title: 'Alle offenen Threads im Projekt' },
  ];

  return (
    <div className="threads-panel" data-testid="threads-panel">
      <div className="thread-scopes" role="radiogroup" aria-label="Bereich">
        {scopes.map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={scope === item.id}
            disabled={item.disabled}
            title={item.title}
            className={`thread-scope${scope === item.id ? ' is-selected' : ''}`}
            onClick={() => setScope(item.id)}
          >
            {item.label}
            {counts[item.id] > 0 && <span className={`count${unread[item.id] ? ' has-unread' : ''}`}>{counts[item.id]}</span>}
          </button>
        ))}
      </div>

      {scope !== 'all' && (
        <div className="thread-toolbar">
          <div className="thread-filters" role="radiogroup" aria-label="Filter">
            {FILTERS.map((item) => (
              <button key={item.id} type="button" role="radio" aria-checked={filter === item.id} className={`thread-filter${filter === item.id ? ' is-selected' : ''}`} onClick={() => setFilter(item.id)}>
                {item.label}
              </button>
            ))}
          </div>
          {!showComposer && (
            <button
              type="button"
              className="button thread-new"
              onClick={() => setComposing(composerKey)}
              title={scope === 'doc' ? 'Nachricht zum ganzen Dokument' : 'Nachricht zum Projekt'}
              data-testid="thread-new"
            >
              <Icon name="plus" size={13} /> Nachricht
            </button>
          )}
        </div>
      )}

      {scope !== 'all' && showComposer && <NewThreadComposer docId={scope === 'doc' ? doc!.id : null} onDone={() => setComposing(null)} />}

      {!loaded ? (
        <p className="panel-empty">Lade …</p>
      ) : scope === 'all' ? (
        <Overview threads={shown} />
      ) : (
        <ThreadList threads={shown} shownAsOpen={shownAsOpen} emptyText={emptyText(scope, filter, scope === 'doc' ? docThreads : projectThreads)} />
      )}
    </div>
  );
}
