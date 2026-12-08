import type { HocuspocusProvider } from '@hocuspocus/provider';
import Collaboration from '@tiptap/extension-collaboration';
import type { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type * as Y from 'yjs';
import type { DocInfo } from '../../shared/api.ts';
import { createExtensions, Y_FRAGMENT_NAME } from '../../shared/extensions.ts';
import { serializeMarkdown } from '../../shared/markdown.ts';
import type { LinkEnv } from '../links/env.ts';
import { docPathFromPathname, docUrl, slugFromHash, useLocation } from '../lib/router.ts';
import { Icon } from '../shell/icons.tsx';
import { useSidebar } from '../sidebar/SidebarContext.tsx';
import { requestDocComposer } from '../threads/store.ts';
import { useToast } from '../lib/toast.tsx';
import { useApp } from '../state/app.tsx';
import { type ConnectionState, useEditorContext, useRegisterEditorSession } from './EditorContext.tsx';
import { createUiExtensions } from './extensions/index.ts';
import { createImageUpload, type ImageUploadEnv, uploadImages } from './extensions/imageUpload.ts';
import { ImagePopover } from './ImagePopover.tsx';
import { REFRESH_LINKS } from './extensions/linkPlugins.ts';
import { HoverCard } from './HoverCard.tsx';
import { LinkDialog } from './LinkDialog.tsx';
import { revealHeading } from './reveal.ts';
import { setScrollHoldRelease, takeAnnouncedJump } from './scrollHold.ts';
import { SelectionBubble } from './SelectionBubble.tsx';
import { Toolbar } from './Toolbar.tsx';
import { ChangeMarksLayer } from '../history/ChangeMarksLayer.tsx';
import { ConflictNotice } from '../history/ConflictNotice.tsx';
import { docErrorText } from '../lib/docError.ts';
import { RevisionView, revisionParams } from '../history/RevisionView.tsx';

/** Writes `text` to the clipboard and confirms with a toast. */
export async function copyText(text: string, what: string, toast: { show: (text: string, kind?: 'info' | 'error') => void }): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.show(`${what} kopiert.`);
  } catch {
    toast.show(`${what} konnte nicht kopiert werden.`, 'error');
  }
}

/** Path of a document relative to the project (what one pastes into the Claude terminal). */
export function projectRelativePath(docPath: string, project: { projectDir: string; docsRoot: string } | null): string {
  if (!project) return docPath;
  let root = project.docsRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const dir = project.projectDir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (root === dir) root = '';
  else if (root.startsWith(dir + '/')) root = root.slice(dir.length + 1);
  if (root === '.' || root.startsWith('/')) root = '';
  return root ? `${root}/${docPath}` : docPath;
}

/** Scroll position per document for this browser session. */
const scrollPositions = new Map<number, number>();

function MarkdownSource({ editor }: { editor: Editor }) {
  const toast = useToast();
  const [markdown, setMarkdown] = useState(() => serializeMarkdown(editor.getJSON()));
  useEffect(() => {
    let timer: number | null = null;
    const update = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => setMarkdown(serializeMarkdown(editor.getJSON())), 200);
    };
    editor.on('update', update);
    return () => {
      editor.off('update', update);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [editor]);
  return (
    <div className="markdown-source-wrap">
      <button type="button" className="button markdown-copy" onClick={() => void copyText(markdown, 'Markdown', toast)} data-testid="markdown-copy">
        <Icon name="copy" size={13} /> Kopieren
      </button>
      <pre className="markdown-source" aria-label="Markdown-Quelltext (nur lesen)" data-testid="markdown-source">
        {markdown}
      </pre>
    </div>
  );
}

export function EditorPane({ doc, ydoc, provider, connection }: { doc: DocInfo; ydoc: Y.Doc; provider: HocuspocusProvider; connection: ConnectionState }) {
  const { tree, docsByPath, project } = useApp();
  const { openTab } = useSidebar();
  const toast = useToast();
  const location = useLocation();
  const { scrollContainer, onAskAboutSelection } = useEditorContext();
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [showSource, setShowSource] = useState(false);

  const env = useMemo<LinkEnv>(
    () => ({ currentPath: doc.path, currentDocId: doc.id, docsByPath, docs: [], openLinkDialog: () => {}, notify: () => {}, askClaude: () => {} }),
    // The editor keeps this object for its lifetime; fields are refreshed below on every render.
    [],
  );
  Object.assign(env, {
    currentPath: doc.path,
    currentDocId: doc.id,
    docsByPath,
    docs: tree?.docs ?? [],
    openLinkDialog: () => setLinkDialogOpen(true),
    notify: (text: string) => toast.show(text),
    askClaude: (range: { from: number; to: number } | null) => {
      if (range) onAskAboutSelection(range);
      else {
        requestDocComposer(doc.id);
        openTab('threads');
      }
    },
  });

  const imageInput = useRef<HTMLInputElement>(null);
  const uploadEnv = useMemo<ImageUploadEnv>(() => ({ docId: () => doc.id, onError: () => {} }), []);
  Object.assign(uploadEnv, { docId: () => doc.id, onError: (text: string) => toast.show(text, 'error') });

  const editor = useEditor(
    {
      extensions: [
        ...createExtensions({ starterKit: { undoRedo: false } }),
        Collaboration.configure({ document: ydoc, field: Y_FRAGMENT_NAME }),
        ...createUiExtensions(env),
        createImageUpload(uploadEnv),
      ],
      enableContentCheck: true,
      onContentError: ({ error }) => console.error('[cmu] document content does not match the editor schema', error),
      editorProps: { attributes: { class: 'doc-content', spellcheck: 'true', lang: 'de', 'aria-label': 'Dokument' } },
      shouldRerenderOnTransaction: false,
      immediatelyRender: true,
    },
    [ydoc],
  );

  const session = useMemo(() => ({ doc, ydoc, provider, editor, connection }), [doc, ydoc, provider, editor, connection]);
  useRegisterEditorSession(session);

  useEffect(() => {
    if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(REFRESH_LINKS, true));
  }, [editor, tree, doc.path]);

  // Coming back to a document restores where it was scrolled to (unless the URL asks for a place).
  useEffect(() => {
    if (!scrollContainer) return;
    const params = new URLSearchParams(location.search);
    const saved = scrollPositions.get(doc.id);
    // While the document settles (synced content, change bar and notices mounting above it),
    // scroll anchoring moves the view; the restored position is held until the user scrolls
    // or a moment has passed.
    let holding = !(takeAnnouncedJump(doc.id) || location.hash || params.has('thread') || params.has('rev') || saved === undefined);
    scrollContainer.scrollTop = holding ? saved! : 0;
    const release = () => {
      holding = false;
    };
    setScrollHoldRelease(release);
    const holdTimer = window.setTimeout(release, 800);
    const userEvents = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    for (const type of userEvents) scrollContainer.addEventListener(type, release, { passive: true });
    let frame: number | null = null;
    const onScroll = () => {
      if (holding) {
        if (scrollContainer.scrollTop !== saved) scrollContainer.scrollTop = saved!;
        return;
      }
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        // Layout changes while the document is being left also scroll; only keep its own positions.
        if (docPathFromPathname(window.location.pathname) === doc.path) scrollPositions.set(doc.id, scrollContainer.scrollTop);
      });
    };
    scrollContainer.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      setScrollHoldRelease(null);
      window.clearTimeout(holdTimer);
      for (const type of userEvents) scrollContainer.removeEventListener(type, release);
      scrollContainer.removeEventListener('scroll', onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
    // Only when a document is opened.
  }, [doc.id, scrollContainer]);

  useEffect(() => {
    const slug = slugFromHash(location.hash);
    if (!slug || docPathFromPathname(location.pathname) !== doc.path || editor.isDestroyed) return;
    // The collaboration binding renders the synced content shortly after mount; retry briefly.
    let attempts = 0;
    let timer: number | null = null;
    const attempt = () => {
      timer = null;
      if (editor.isDestroyed || revealHeading(editor, slug, scrollContainer)) return;
      if (++attempts < 10) timer = window.setTimeout(attempt, 100);
      else toast.show(`Überschrift „${slug}“ nicht gefunden.`);
    };
    timer = window.setTimeout(attempt, 0);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
    };
    // Re-run on every navigation (location.key), also to the same hash.
  }, [location.key, editor, scrollContainer]);

  const revisionView = revisionParams(location.search);
  const folder = doc.path.includes('/') ? doc.path.slice(0, doc.path.lastIndexOf('/')) : null;
  return (
    <div className={revisionView ? 'doc-view is-revision' : 'doc-view'}>
      {revisionView && <RevisionView docId={doc.id} path={doc.path} revId={revisionView.revId} compare={revisionView.compare} />}
      <Toolbar
        editor={editor}
        connection={connection}
        showSource={showSource}
        onToggleSource={() => setShowSource(!showSource)}
        onLink={() => setLinkDialogOpen(true)}
        onImage={() => imageInput.current?.click()}
      />
      <article className="doc-page">
        {doc.error && (
          <div className="doc-unreadable" role="alert" data-testid="doc-unreadable">
            {doc.error.startsWith('file missing')
              ? docErrorText(doc.error)
              : `${docErrorText(doc.error)} Deine Änderungen werden im Verlauf gesichert und zusammengeführt, sobald die Datei wieder lesbar ist.`}
          </div>
        )}
        <div className="doc-sticky">
          <ChangeMarksLayer editor={editor} doc={doc} scrollContainer={scrollContainer} />
          <ConflictNotice doc={doc} />
        </div>
        <div className="doc-path" title={doc.path}>
          {folder && <span className="doc-path-folder">{folder} /</span>}
          <span className="doc-path-file">{doc.path.slice(doc.path.lastIndexOf('/') + 1)}</span>
          {showSource && <span className="doc-path-mode">Markdown, nur lesen</span>}
          <span className="doc-path-actions">
            <button
              type="button"
              className="doc-path-action"
              title="Link auf dieses Dokument in der App kopieren"
              onClick={() => void copyText(window.location.origin + docUrl(doc.path), 'Link', toast)}
              data-testid="copy-doc-link"
            >
              <Icon name="link" size={12} /> Link kopieren
            </button>
            <button
              type="button"
              className="doc-path-action"
              title={`Pfad relativ zum Projekt kopieren (${projectRelativePath(doc.path, project)}), z. B. für das Claude-Terminal`}
              onClick={() => void copyText(projectRelativePath(doc.path, project), 'Pfad', toast)}
              data-testid="copy-doc-path"
            >
              <Icon name="copy" size={12} /> Pfad kopieren
            </button>
          </span>
        </div>
        {showSource && <MarkdownSource editor={editor} />}
        <div hidden={showSource}>
          <EditorContent editor={editor} />
        </div>
      </article>
      <SelectionBubble editor={editor} onLink={() => setLinkDialogOpen(true)} />
      <ImagePopover editor={editor} scrollContainer={scrollContainer} />
      <input
        ref={imageInput}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"
        multiple
        hidden
        data-testid="image-input"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          if (files.length) uploadImages(editor.view, files, editor.state.selection.to, uploadEnv);
        }}
      />
      <HoverCard editor={editor} env={env} />
      {linkDialogOpen && <LinkDialog editor={editor} env={env} onClose={() => setLinkDialogOpen(false)} />}
    </div>
  );
}
