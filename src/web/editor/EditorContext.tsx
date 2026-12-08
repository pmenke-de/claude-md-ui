import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { Editor } from '@tiptap/core';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type * as Y from 'yjs';
import type { DocInfo } from '../../shared/api.ts';
import { useSidebar } from '../sidebar/SidebarContext.tsx';
import { revealHeading, revealPos } from './reveal.ts';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected';

/** What the open document view registers for the rest of the app. */
export interface EditorSession {
  doc: DocInfo;
  ydoc: Y.Doc;
  provider: HocuspocusProvider;
  /** null until the document has synced and the editor is mounted. */
  editor: Editor | null;
  connection: ConnectionState;
}

export interface SelectionRange {
  from: number;
  to: number;
}

/** A pending "Frage / Anmerkung" request from the bubble menu, consumed by the Threads tab. */
export interface AskRequest extends SelectionRange {
  docId: number;
  /** Increases with every request, so repeated requests on the same range are distinct. */
  seq: number;
}

export interface EditorContextValue {
  doc: DocInfo | null;
  editor: Editor | null;
  ydoc: Y.Doc | null;
  provider: HocuspocusProvider | null;
  connection: ConnectionState | null;
  /** The scrolling element around the editor. */
  scrollContainer: HTMLElement | null;
  /** Bubble menu button "Frage / Anmerkung": records an {@link AskRequest} and opens the Threads tab. */
  onAskAboutSelection: (range: SelectionRange) => void;
  askRequest: AskRequest | null;
  clearAskRequest: () => void;
  /** Scrolls to a heading of the open document and flashes it; false if the slug is unknown. */
  revealHeading: (slug: string) => boolean;
  /** Scrolls to a document position and flashes the enclosing block. */
  revealPos: (pos: number) => void;
}

interface EditorHostValue extends EditorContextValue {
  setSession: (session: EditorSession | null) => void;
  setScrollContainer: (element: HTMLElement | null) => void;
}

const EditorHostContext = createContext<EditorHostValue | null>(null);

function useHost(): EditorHostValue {
  const value = useContext(EditorHostContext);
  if (!value) throw new Error('EditorContext used outside EditorHostProvider');
  return value;
}

/** Editor, Y.Doc, provider and DocInfo of the open document, for sidebar panels and other UI. */
export function useEditorContext(): EditorContextValue {
  return useHost();
}

/** Used by the document view to publish its session; cleared on unmount. */
export function useRegisterEditorSession(session: EditorSession | null): void {
  const { setSession } = useHost();
  useEffect(() => {
    setSession(session);
  }, [session, setSession]);
  useEffect(() => () => setSession(null), [setSession]);
}

export function useSetScrollContainer(): (element: HTMLElement | null) => void {
  return useHost().setScrollContainer;
}

export function EditorHostProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<EditorSession | null>(null);
  const [scrollContainer, setScrollContainer] = useState<HTMLElement | null>(null);
  const [askRequest, setAskRequest] = useState<AskRequest | null>(null);
  const sidebar = useSidebar();
  const { openTab } = sidebar;
  const editor = session?.editor ?? null;
  const docId = session?.doc.id ?? null;

  const onAskAboutSelection = useCallback(
    (range: SelectionRange) => {
      if (docId === null) return;
      setAskRequest((previous) => ({ ...range, docId, seq: (previous?.seq ?? 0) + 1 }));
      openTab('threads');
    },
    [docId, openTab],
  );
  const clearAskRequest = useCallback(() => setAskRequest(null), []);

  const value = useMemo<EditorHostValue>(
    () => ({
      doc: session?.doc ?? null,
      editor,
      ydoc: session?.ydoc ?? null,
      provider: session?.provider ?? null,
      connection: session?.connection ?? null,
      scrollContainer,
      onAskAboutSelection,
      askRequest: askRequest && askRequest.docId === docId ? askRequest : null,
      clearAskRequest,
      revealHeading: (slug) => (editor ? revealHeading(editor, slug, scrollContainer) : false),
      revealPos: (pos) => {
        if (editor) revealPos(editor, pos, scrollContainer);
      },
      setSession,
      setScrollContainer,
    }),
    [session, editor, docId, scrollContainer, onAskAboutSelection, askRequest, clearAskRequest],
  );

  return <EditorHostContext.Provider value={value}>{children}</EditorHostContext.Provider>;
}
