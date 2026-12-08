import { useEffect, useState } from 'react';
import { api, errorText } from '../lib/api.ts';
import { basename, stripMd } from '../links/paths.ts';
import { docUrl, navigate, useLocation } from '../lib/router.ts';
import { loadSetting } from '../lib/storage.ts';
import { useApp } from '../state/app.tsx';
import { ensureMd } from '../tree/model.ts';

function FirstDocument() {
  const { project, refreshTree } = useApp();
  const [name, setName] = useState('README.md');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const path = ensureMd(name.trim().replace(/^\/+/, ''));
    if (!name.trim()) return;
    setBusy(true);
    try {
      const created = await api.createDoc({ path, content: `# ${stripMd(basename(path))}\n` });
      await refreshTree();
      navigate(docUrl(created.path));
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };
  return (
    <div className="page start-page" data-testid="start-page">
      <h1>Willkommen{project ? ` in ${project.name}` : ''}</h1>
      <p>
        Hier bearbeitest du die Markdown-Dokumente dieses Projekts zusammen mit einer Claude-Sitzung: Du schreibst im Editor, Claude ändert dieselben Dateien, und Fragen und Anmerkungen stehen als Threads direkt am Text.
      </p>
      <p className="muted">
        Der Dokumentordner{project ? <> (<code>{project.docsRoot}</code>)</> : ''} enthält noch keine Markdown-Dateien. Lege das erste Dokument an – oder lass Claude eines schreiben.
      </p>
      <form
        className="start-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <input aria-label="Dateiname" value={name} onChange={(event) => setName(event.target.value)} disabled={busy} />
        <button type="submit" className="button button-primary" disabled={busy} data-testid="first-doc">
          Erstes Dokument anlegen
        </button>
      </form>
      {error && <p className="composer-error">{error}</p>}
    </div>
  );
}

/** `/`: opens the last document (or the first one); start screen for an empty project. */
export function HomePage() {
  const { tree, docsByPath } = useApp();
  const location = useLocation();
  const waitsForThread = new URLSearchParams(location.search).has('thread');
  useEffect(() => {
    if (!tree || waitsForThread) return;
    const last = loadSetting<string | null>('lastDoc', null);
    const target = last && docsByPath.has(last) ? last : (tree.docs.find((doc) => /(^|\/)(readme|index)\.md$/i.test(doc.path)) ?? tree.docs[0])?.path;
    if (target) navigate(docUrl(target), { replace: true });
  }, [tree, docsByPath, waitsForThread]);
  if (tree && !tree.docs.length) return <FirstDocument />;
  return null;
}
