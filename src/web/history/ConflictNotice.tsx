import { useMemo, useState } from 'react';
import type { DocInfo, RevisionInfo } from '../../shared/api.ts';
import { api, errorText } from '../lib/api.ts';
import { useUiEvents } from '../lib/events.ts';
import { loadSetting, saveSetting } from '../lib/storage.ts';
import { useToast } from '../lib/toast.tsx';
import { useDocRevisions } from './data.ts';
import { parseDiff } from './DiffView.tsx';
import { HIcon } from './icons.tsx';
import { showInDocument } from './RevisionView.tsx';

/** "N Konflikt(e) beim Zusammenführen …" for a Claude revision whose merge kept both versions. */
export function conflictText(count: number): string {
  return `${count} ${count === 1 ? 'Konflikt' : 'Konflikte'} beim Zusammenführen: beide Fassungen stehen untereinander, bitte prüfen`;
}

/** Small chip for revision lists; the full explanation is the tooltip. */
export function ConflictChip({ revision }: { revision: RevisionInfo }) {
  if (revision.author !== 'claude' || !revision.conflicts) return null;
  return (
    <span className="conflict-chip" title={conflictText(revision.conflicts)} data-testid="conflict-chip">
      {revision.conflicts} {revision.conflicts === 1 ? 'Konflikt' : 'Konflikte'}
    </span>
  );
}

const DISMISSED_KEY = 'conflicts.dismissed';

/** Jumps to the first block the revision changed. */
async function showFirstChange(revision: RevisionInfo, path: string): Promise<void> {
  const detail = await api.revision(revision.id);
  showInDocument(revision.docId, path, parseDiff(detail.previousContent, detail.content));
}

/**
 * Persistent notice above the document for Claude revisions with merge conflicts: those that
 * arrived while the app was open, or that the user has not seen yet. Dismissed per revision.
 */
export function ConflictNotice({ doc }: { doc: DocInfo }) {
  const toast = useToast();
  const { revisions } = useDocRevisions(doc.id);
  const [dismissed, setDismissed] = useState<number[]>(() => loadSetting<number[]>(DISMISSED_KEY, []));
  const [arrived, setArrived] = useState<Set<number>>(() => new Set());
  useUiEvents((event) => {
    if (event.type === 'revision' && event.revision.docId === doc.id && event.revision.conflicts) {
      setArrived((previous) => new Set(previous).add(event.revision.id));
    }
  });

  const shown = useMemo(
    () =>
      revisions.filter(
        (revision) =>
          revision.author === 'claude' &&
          (revision.conflicts ?? 0) > 0 &&
          !dismissed.includes(revision.id) &&
          (arrived.has(revision.id) || doc.userSeenRev === null || revision.id > doc.userSeenRev),
      ),
    [revisions, dismissed, arrived, doc.userSeenRev],
  );
  if (!shown.length) return null;
  const latest = shown[0];
  const total = shown.reduce((sum, revision) => sum + (revision.conflicts ?? 0), 0);

  const dismiss = () => {
    const next = [...dismissed, ...shown.map((revision) => revision.id)].slice(-200);
    setDismissed(next);
    saveSetting(DISMISSED_KEY, next);
  };

  return (
    <div className="conflict-notice" role="alert" data-testid="conflict-notice">
      <span className="conflict-notice-icon" aria-hidden="true">
        !
      </span>
      <span className="conflict-notice-text">{conflictText(total)}.</span>
      <button
        type="button"
        className="button"
        onClick={() => showFirstChange(latest, doc.path).catch((error: unknown) => toast.show(`Konnte die Stelle nicht laden: ${errorText(error)}`, 'error'))}
      >
        <HIcon name="target" /> Zur Stelle
      </button>
      <button type="button" className="icon-button" onClick={dismiss} title="Hinweis schließen" aria-label="Hinweis schließen">
        ×
      </button>
    </div>
  );
}
