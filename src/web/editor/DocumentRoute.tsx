import { HocuspocusProvider } from '@hocuspocus/provider';
import { useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import type { DocInfo } from '../../shared/api.ts';
import { docUrl, handleLinkClick, navigate, useLocation } from '../lib/router.ts';
import { saveSetting } from '../lib/storage.ts';
import { useApp } from '../state/app.tsx';
import type { ConnectionState } from './EditorContext.tsx';
import { EditorPane } from './EditorPane.tsx';

function collabUrl(): string {
  return `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/collab`;
}

/** `/d/<path>`: finds the document in the tree; follows renames of the open document. */
export function DocumentRoute({ path }: { path: string }) {
  const { tree, docsByPath, docsById } = useApp();
  const location = useLocation();
  const doc = docsByPath.get(path);
  const lastId = useRef<number | null>(null);
  const moved = !doc && lastId.current !== null ? docsById.get(lastId.current) : undefined;

  useEffect(() => {
    if (!doc) return;
    lastId.current = doc.id;
    saveSetting('lastDoc', doc.path);
  }, [doc]);

  useEffect(() => {
    if (moved) navigate(docUrl(moved.path) + location.hash, { replace: true });
  }, [moved, location.hash]);

  if (!tree || moved) return <div className="doc-status">Lade …</div>;
  if (!doc) {
    const trashed = tree.trash.some((item) => item.path === path);
    return (
      <div className="page">
        <h1>Dokument nicht gefunden</h1>
        <p className="muted">
          <code>{path}</code> {trashed ? 'liegt im Papierkorb.' : 'existiert nicht (mehr).'}
        </p>
        <p>
          <a href="/" onClick={handleLinkClick}>
            Zur Startseite
          </a>
        </p>
      </div>
    );
  }
  return <DocumentView key={doc.id} doc={doc} />;
}

interface Session {
  ydoc: Y.Doc;
  provider: HocuspocusProvider;
}

/** Owns the Y.Doc and Hocuspocus provider of one document; mounts the editor once synced. */
function DocumentView({ doc }: { doc: DocInfo }) {
  const [session, setSession] = useState<Session | null>(null);
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [synced, setSynced] = useState(false);

  useEffect(() => {
    const ydoc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url: collabUrl(),
      name: `doc:${doc.id}`,
      document: ydoc,
      onStatus: ({ status }) => setConnection(status as ConnectionState),
      onSynced: ({ state }) => {
        if (state) setSynced(true);
      },
    });
    setSession({ ydoc, provider });
    return () => {
      provider.destroy();
      ydoc.destroy();
      setSession(null);
      setSynced(false);
    };
  }, [doc.id]);

  if (!session || !synced) {
    return <div className="doc-status">{connection === 'disconnected' ? 'Keine Verbindung zum Server …' : 'Verbinde …'}</div>;
  }
  return <EditorPane doc={doc} ydoc={session.ydoc} provider={session.provider} connection={connection} />;
}
