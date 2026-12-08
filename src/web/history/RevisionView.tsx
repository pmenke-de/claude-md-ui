import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RevisionDetail } from '../../shared/api.ts';
import { api, ApiRequestError, errorText } from '../lib/api.ts';
import { useUiEvents } from '../lib/events.ts';
import { docUrl, navigate } from '../lib/router.ts';
import { loadSetting, saveSetting } from '../lib/storage.ts';
import { useToast } from '../lib/toast.tsx';
import { BlockDiffView, changedPlaces, changeLocators, type ParsedDiff, parseDiff, RichBlocks, SourceDiffView } from './DiffView.tsx';
import { requestReveal, revisionUrl } from './data.ts';
import { absoluteTime, authorLabel, isBaseline, relativeTime } from './format.ts';
import { KindText } from './KindText.tsx';
import { HIcon } from './icons.tsx';
import './history.css';

export type CompareMode = 'previous' | 'current';
export type DiffMode = 'rich' | 'source';

interface LoadedDiff {
  detail: RevisionDetail;
  oldText: string;
  newText: string;
  parsed: ParsedDiff;
}

/** Loads a revision and the two texts to compare (predecessor → revision, or revision → current). */
export function useRevisionDiff(revId: number, compare: CompareMode): { data: LoadedDiff | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<LoadedDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setError(null);
    (async () => {
      const detail = await api.revision(revId);
      const [oldText, newText] = compare === 'current' ? [detail.content, (await api.markdown(detail.docId)).markdown] : [detail.previousContent, detail.content];
      if (!cancelled) setData({ detail, oldText, newText, parsed: parseDiff(oldText, newText) });
    })().catch((failure: unknown) => {
      if (!cancelled) setError(errorText(failure));
    });
    return () => {
      cancelled = true;
    };
  }, [revId, compare, generation]);
  const reload = useCallback(() => setGeneration((value) => value + 1), []);
  return { data: data && data.detail.id === revId ? data : null, error, reload };
}

export function useDiffMode(): [DiffMode, (mode: DiffMode) => void] {
  const [mode, setMode] = useState<DiffMode>(() => loadSetting<DiffMode>('history.diffMode', 'rich'));
  return [
    mode,
    (next) => {
      setMode(next);
      saveSetting('history.diffMode', next);
    },
  ];
}

/** Opens the document and reveals the first changed block that still exists. */
export function showInDocument(docId: number, path: string, parsed: ParsedDiff): void {
  const { texts, fallbackText } = changeLocators(parsed);
  requestReveal({ docId, kind: 'texts', texts, fallbackText });
  navigate(docUrl(path));
}

export function DiffModeToggle({ mode, onChange }: { mode: DiffMode; onChange: (mode: DiffMode) => void }) {
  return (
    <div className="segmented" role="group" aria-label="Darstellung">
      <button type="button" aria-pressed={mode === 'rich'} onClick={() => onChange('rich')}>
        Text
      </button>
      <button type="button" aria-pressed={mode === 'source'} onClick={() => onChange('source')}>
        Markdown
      </button>
    </div>
  );
}

export function DiffBody({ data, mode, docPath, compare = 'previous' }: { data: LoadedDiff; mode: DiffMode; docPath: string; compare?: CompareMode }) {
  const { detail } = data;
  if (compare === 'previous' && isBaseline(detail)) {
    // The starting state is nobody's change: show the content, not an all-green diff.
    if (mode === 'source') return <pre className="markdown-source">{detail.content}</pre>;
    return <RichBlocks blocks={data.parsed.newBlocks} docPath={docPath} className="diff-plain" />;
  }
  if (detail.kind === 'rename') {
    return (
      <p className="diff-empty">
        Umbenannt von <code>{detail.fromPath}</code> nach <code>{detail.toPath}</code>. Der Inhalt blieb gleich.
      </p>
    );
  }
  if (mode === 'source') return <SourceDiffView oldText={data.oldText} newText={data.newText} />;
  return <BlockDiffView diff={data.parsed} docPath={docPath} />;
}

/** Main-area view of one revision (replaces the editor while `?rev=` is in the URL). */
export function RevisionView({ docId, path, revId, compare }: { docId: number; path: string; revId: number; compare: CompareMode }) {
  const toast = useToast();
  const { data, error, reload } = useRevisionDiff(revId, compare);
  const [mode, setMode] = useDiffMode();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const back = useCallback(() => navigate(docUrl(path)), [path]);

  useUiEvents((event) => {
    // Comparing with the current state: follow new revisions of the document.
    if (compare === 'current' && event.type === 'revision' && event.revision.docId === docId) reload();
  });

  useEffect(() => {
    setConfirming(false);
  }, [revId, compare]);

  const changeCount = useMemo(() => {
    if (!data || (compare === 'previous' && isBaseline(data.detail))) return 0;
    return changedPlaces(data.parsed);
  }, [data, compare]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) return;
      if (event.key === 'Escape') back();
      if ((event.key === 'n' || event.key === 'p') && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const changes = Array.from(document.querySelectorAll<HTMLElement>('.revision-view [data-diff]'));
        if (!changes.length) return;
        const container = document.querySelector('.pane-main');
        const top = container?.getBoundingClientRect().top ?? 0;
        const offsets = changes.map((element) => element.getBoundingClientRect().top - top);
        const index = event.key === 'n' ? offsets.findIndex((offset) => offset > 90) : offsets.findLastIndex((offset) => offset < 70);
        const element = changes[index === -1 ? (event.key === 'n' ? changes.length - 1 : 0) : index];
        element.scrollIntoView({ behavior: 'smooth', block: 'center' });
        element.classList.remove('is-flashing');
        void element.offsetWidth;
        element.classList.add('is-flashing');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [back]);

  const revert = async () => {
    setBusy(true);
    try {
      await api.revert(docId, revId);
      toast.show('Stand wiederhergestellt. Die Wiederherstellung ist als deine Änderung gespeichert.');
      back();
    } catch (failure) {
      const unreadable = failure instanceof ApiRequestError && failure.status === 409;
      toast.show(
        unreadable ? 'Wiederherstellen geht gerade nicht: die Datei auf der Festplatte ist nicht lesbar. Erst die Datei reparieren, dann erneut versuchen.' : `Wiederherstellen fehlgeschlagen: ${errorText(failure)}`,
        'error',
      );
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  const detail = data?.detail;
  const baseline = detail ? isBaseline(detail) : false;
  return (
    <div className="revision-view" data-testid="revision-view">
      <div className="revision-bar">
        <button type="button" className="button" onClick={back} title="Zurück zum Dokument (Esc)">
          <HIcon name="arrowLeft" /> Zurück zum Dokument
        </button>
        <div className="revision-bar-spacer" />
        <DiffModeToggle mode={mode} onChange={setMode} />
      </div>
      <div className="revision-page">
        {error && <p className="diff-empty">Konnte die Änderung nicht laden: {error}</p>}
        {!detail && !error && <p className="diff-empty">Lade …</p>}
        {detail && data && (
          <>
            <header className="revision-head">
              <div className="revision-title">
                {!baseline && <span className={`author-chip author-${detail.author}`}>{authorLabel(detail.author)}</span>}
                <span className="revision-kind">
                  <KindText revision={detail} />
                </span>
                <span className="revision-time" title={absoluteTime(detail.updatedAt)}>
                  {relativeTime(detail.updatedAt)}
                </span>
                {!baseline && <Stats added={detail.added} removed={detail.removed} />}
              </div>
              <p className="revision-subtitle">
                {compare === 'current'
                  ? 'Stand nach dieser Änderung → aktueller Stand'
                  : baseline
                    ? 'Stand der Datei, als die App sie zum ersten Mal gesehen hat.'
                    : detail.previousRev === null
                      ? 'Erste Fassung des Dokuments.'
                      : 'Vorheriger Stand → diese Änderung'}
                {changeCount > 0 && <span className="muted"> · {changeCount === 1 ? '1 geänderte Stelle' : `${changeCount} geänderte Stellen`} (Tasten n / p)</span>}
              </p>
              <div className="revision-actions">
                <button type="button" className="button" onClick={() => showInDocument(docId, path, data.parsed)} disabled={changeCount === 0}>
                  <HIcon name="target" /> Im Dokument zeigen
                </button>
                {compare === 'previous' ? (
                  <button type="button" className="button" onClick={() => navigate(revisionUrl(path, revId, 'current'), { replace: true })}>
                    <HIcon name="compare" /> Mit aktuellem Stand vergleichen
                  </button>
                ) : (
                  <button type="button" className="button" onClick={() => navigate(revisionUrl(path, revId), { replace: true })}>
                    <HIcon name="compare" /> Mit Vorgänger vergleichen
                  </button>
                )}
                {detail.kind !== 'delete' && (
                  <button type="button" className="button" onClick={() => setConfirming(true)} disabled={busy}>
                    <HIcon name="restore" /> Diesen Stand wiederherstellen
                  </button>
                )}
              </div>
              {confirming && (
                <div className="revision-confirm" role="alertdialog" aria-label="Wiederherstellen bestätigen">
                  <p>
                    Das Dokument auf den Stand nach dieser Änderung ({relativeTime(detail.updatedAt)}) zurücksetzen? Neuere Änderungen bleiben im Verlauf erhalten; die
                    Wiederherstellung wird als deine Änderung gespeichert.
                  </p>
                  <div className="revision-confirm-actions">
                    <button type="button" className="button button-primary" onClick={revert} disabled={busy}>
                      Wiederherstellen
                    </button>
                    <button type="button" className="button" onClick={() => setConfirming(false)}>
                      Abbrechen
                    </button>
                  </div>
                </div>
              )}
            </header>
            <DiffBody data={data} mode={mode} docPath={path} compare={compare} />
          </>
        )}
      </div>
    </div>
  );
}

export function Stats({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="stats" title={`${added} Zeilen hinzugefügt, ${removed} entfernt`}>
      <span className="stats-add">+{added}</span> <span className="stats-del">−{removed}</span>
    </span>
  );
}

/** Revision diff requested by the URL (`?rev=<id>[&compare=current]`), or null. */
export function revisionParams(search: string): { revId: number; compare: CompareMode } | null {
  const params = new URLSearchParams(search);
  const revId = Number(params.get('rev'));
  if (!Number.isInteger(revId) || revId <= 0) return null;
  return { revId, compare: params.get('compare') === 'current' ? 'current' : 'previous' };
}
