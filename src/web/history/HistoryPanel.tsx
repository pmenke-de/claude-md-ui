import { useEffect, useState } from 'react';
import type { RevisionInfo } from '../../shared/api.ts';
import { useEditorContext } from '../editor/EditorContext.tsx';
import { useLocation, navigate } from '../lib/router.ts';
import { revisionUrl, useDocRevisions } from './data.ts';
import { absoluteTime, authorLabel, isBaseline, relativeTime } from './format.ts';
import { ConflictChip } from './ConflictNotice.tsx';
import { KindText } from './KindText.tsx';
import { revisionParams, Stats } from './RevisionView.tsx';
import './history.css';

function useNow(intervalMs = 30_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function RevisionLine({ revision, now, unseen, known }: { revision: RevisionInfo; now: Date; unseen?: boolean; known?: RevisionInfo[] }) {
  const baseline = isBaseline(revision);
  return (
    <>
      <span className="revision-line-main">
        {!baseline && <span className={`author-chip author-${revision.author}`}>{authorLabel(revision.author)}</span>}
        <span className="revision-kind">
          <KindText revision={revision} known={known} />
        </span>
        {unseen && <span className="unseen-dot" title="Noch nicht gesehen" />}
        <ConflictChip revision={revision} />
        <span className="revision-line-spacer" />
        {!baseline && revision.kind !== 'rename' && <Stats added={revision.added} removed={revision.removed} />}
      </span>
      <span className="revision-line-meta" title={absoluteTime(revision.updatedAt)}>
        {relativeTime(revision.updatedAt, now)}
        {revision.kind === 'rename' && revision.fromPath && <> · von {revision.fromPath}</>}
      </span>
    </>
  );
}

/** Sidebar tab "Verlauf": revisions of the open document. */
export function HistoryPanel() {
  const { doc } = useEditorContext();
  const location = useLocation();
  const { revisions, loading, error, hasMore, loadMore } = useDocRevisions(doc?.id ?? null);
  const now = useNow();
  if (!doc) return <div className="panel-placeholder"><p>Kein Dokument geöffnet.</p></div>;
  const selected = revisionParams(location.search)?.revId ?? null;
  const seen = doc.userSeenRev ?? 0;
  return (
    <div className="history-panel" data-testid="history-panel">
      {error && <p className="panel-empty">Verlauf konnte nicht geladen werden.</p>}
      {!error && !loading && !revisions.length && <p className="panel-empty">Noch keine Änderungen aufgezeichnet.</p>}
      <ol className="revision-list">
        {revisions.map((revision) => (
          <li key={revision.id}>
            <button
              type="button"
              className={`revision-line${revision.id === selected ? ' is-selected' : ''}`}
              aria-current={revision.id === selected ? 'true' : undefined}
              onClick={() => navigate(revisionUrl(doc.path, revision.id), { replace: selected !== null })}
              data-rev={revision.id}
            >
              <RevisionLine revision={revision} known={revisions} now={now} unseen={revision.author === 'claude' && !isBaseline(revision) && revision.id > seen} />
            </button>
          </li>
        ))}
      </ol>
      {hasMore && (
        <button type="button" className="link-button history-more" onClick={loadMore} disabled={loading}>
          Ältere laden
        </button>
      )}
    </div>
  );
}
