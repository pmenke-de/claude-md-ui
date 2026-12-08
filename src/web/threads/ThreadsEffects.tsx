import type { Editor } from '@tiptap/core';
import { useEffect, useRef } from 'react';
import type { Thread } from '../../shared/api.ts';
import { useEditorContext } from '../editor/EditorContext.tsx';
import { api } from '../lib/api.ts';
import { docUrl, navigate, useLocation } from '../lib/router.ts';
import { useToast } from '../lib/toast.tsx';
import { useSidebar } from '../sidebar/SidebarContext.tsx';
import { createAnchor } from './anchor.ts';
import { previewText } from './format.ts';
import { createThreadHighlightPlugin, flashThreadHighlight, threadHighlightKey } from './highlights.ts';
import { notificationsEnabled } from './notify.ts';
import { openThread } from './ThreadsPanel.tsx';
import {
  addLingering,
  releaseLingering,
  onThreadUpdate,
  panelStore,
  resolvedStore,
  revealStore,
  revealThread,
  setActiveThread,
  setFilter,
  setPendingAnchor,
  setScope,
  startThreads,
  threadsStore,
  upsertThread,
  useStore,
} from './store.ts';
import { backgroundUnreadStore } from './unread.ts';

const reading = new Set<number>();

function markRead(thread: Thread | undefined): void {
  if (!thread || reading.has(thread.id) || !thread.messages.some((message) => message.unread)) return;
  reading.add(thread.id);
  if (thread.status === 'resolved') addLingering(thread.id);
  api
    .readThread(thread.id)
    .then(upsertThread)
    .catch(() => {})
    .finally(() => reading.delete(thread.id));
}

function scrollToPos(editor: Editor, pos: number, container: HTMLElement | null) {
  try {
    const coords = editor.view.coordsAtPos(pos);
    if (container) {
      const rect = container.getBoundingClientRect();
      const top = coords.top - rect.top + container.scrollTop - rect.height / 3;
      container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    } else window.scrollTo({ top: coords.top + window.scrollY - window.innerHeight / 3, behavior: 'smooth' });
  } catch {
    // Position outside the rendered document; nothing to scroll to.
  }
}

/**
 * Always-mounted side effects of the conversation UI: highlight plugin in the open editor,
 * turning "Frage / Anmerkung" requests into pending anchors, revealing threads in the text,
 * marking focused threads read, background notifications.
 */
export function ThreadsEffects() {
  const { doc, editor, askRequest, clearAskRequest, scrollContainer } = useEditorContext();
  const { openTab, open: sidebarOpen, tab } = useSidebar();
  const docId = doc?.id ?? null;
  const location = useLocation();
  const toast = useToast();
  const visibleRef = useRef({ sidebarOpen, tab, docId, toast });
  visibleRef.current = { sidebarOpen, tab, docId, toast };

  useEffect(() => startThreads(), []);

  // `/d/<path>?thread=<id>` focuses a thread; the parameter is removed once handled.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const threadId = Number(params.get('thread'));
    if (!threadId || docId === null) return;
    const thread = threadsStore.get().byId.get(threadId);
    if (thread && thread.docId !== docId) return;
    params.delete('thread');
    const search = params.toString();
    navigate(location.pathname + (search ? '?' + search : '') + location.hash, { replace: true });
    setScope('doc');
    setActiveThread(threadId);
    openTab('threads');
    revealThread(threadId);
  }, [location, docId, openTab]);

  // `/?thread=<id>` (threads without a document, or links that do not know the document): the Threads tab in
  // scope "Projekt" with the thread focused; HomePage then opens the last document.
  const threadsLoaded = useStore(threadsStore).loaded;
  useEffect(() => {
    if (location.pathname !== '/' || !threadsLoaded) return;
    const threadId = Number(new URLSearchParams(location.search).get('thread'));
    if (!threadId) return;
    const thread = threadsStore.get().byId.get(threadId);
    if (thread?.docId != null && thread.path) {
      navigate(`${docUrl(thread.path)}?thread=${threadId}`, { replace: true });
      return;
    }
    navigate('/', { replace: true });
    if (!thread) return;
    setScope('project');
    if (thread.status === 'resolved') setFilter('all');
    setActiveThread(threadId);
    openTab('threads');
  }, [location, threadsLoaded, openTab]);

  // Highlights in the open document.
  useEffect(() => {
    if (!editor || editor.isDestroyed || docId === null) return;
    const plugin = createThreadHighlightPlugin({
      docId,
      onClickThread: (threadId) => {
        setScope('doc');
        setActiveThread(threadId);
        openTab('threads');
      },
      onReanchor: (threadId, anchor) => {
        api
          .updateThread(threadId, { anchor })
          .then(upsertThread)
          .catch(() => {});
      },
    });
    editor.registerPlugin(plugin);
    return () => {
      if (!editor.isDestroyed) editor.unregisterPlugin(threadHighlightKey);
    };
  }, [editor, docId, openTab]);

  // "Frage / Anmerkung" from the bubble menu → pending anchor for the composer.
  useEffect(() => {
    if (!askRequest || !editor || editor.isDestroyed) return;
    const anchor = createAnchor(editor.state, askRequest.from, askRequest.to);
    clearAskRequest();
    if (!anchor) return;
    setPendingAnchor(askRequest.docId, anchor);
    setScope('doc');
    setActiveThread(null);
    openTab('threads');
  }, [askRequest, editor, clearAskRequest, openTab]);

  // Reveal requests: scroll to the thread's text once its document is open and anchors are resolved.
  useEffect(() => {
    let wanted: { threadId: number; until: number } | null = null;
    const attempt = () => {
      if (!wanted) return;
      if (wanted.until < Date.now()) {
        wanted = null;
        return;
      }
      const thread = threadsStore.get().byId.get(wanted.threadId);
      const resolved = resolvedStore.get();
      if (!thread || !editor || editor.isDestroyed || docId === null || thread.docId !== docId || resolved.docId !== docId) return;
      if (!resolved.ranges.has(thread.id)) return;
      const range = resolved.ranges.get(thread.id);
      wanted = null;
      if (!range) return;
      scrollToPos(editor, range.from, scrollContainer);
      flashThreadHighlight(docId, thread.id);
    };
    const offReveal = revealStore.subscribe(() => {
      const request = revealStore.get();
      if (!request) return;
      wanted = { threadId: request.threadId, until: Date.now() + 5000 };
      attempt();
    });
    const offResolved = resolvedStore.subscribe(attempt);
    const pendingRequest = revealStore.get();
    if (pendingRequest) {
      wanted = { threadId: pendingRequest.threadId, until: Date.now() + 5000 };
      attempt();
    }
    return () => {
      offReveal();
      offResolved();
    };
  }, [editor, docId, scrollContainer]);

  // Focusing a thread marks Claude's messages read.
  useEffect(() => {
    let lastSeq = panelStore.get().focusSeq;
    return panelStore.subscribe(() => {
      const { activeId, focusSeq } = panelStore.get();
      if (focusSeq === lastSeq) return;
      lastSeq = focusSeq;
      if (activeId !== null) markRead(threadsStore.get().byId.get(activeId));
    });
  }, []);

  // A read, resolved thread stays listed under "Offen" only while the user is with it: focusing another
  // thread or clicking into the document text moves it to "Erledigt".
  useEffect(() => {
    const release = (keepId: number | null) => {
      const released = releaseLingering(keepId);
      const { scope, filter } = panelStore.get();
      if (!released.length || (scope !== 'all' && filter !== 'open')) return;
      const id = released[0];
      visibleRef.current.toast.show(released.length === 1 ? 'Der erledigte Thread steht jetzt unter „Erledigt“.' : `${released.length} erledigte Threads stehen jetzt unter „Erledigt“.`, 'info', {
        label: 'Anzeigen',
        onClick: () => {
          const thread = threadsStore.get().byId.get(id);
          if (!thread) return;
          setScope(thread.docId === null ? 'project' : 'doc');
          setFilter('resolved');
          setActiveThread(id);
          openTab('threads');
        },
      });
    };
    let lastActive = panelStore.get().activeId;
    const offPanel = panelStore.subscribe(() => {
      const { activeId } = panelStore.get();
      if (activeId === lastActive) return;
      lastActive = activeId;
      release(activeId);
    });
    const dom = editor && !editor.isDestroyed ? editor.view.dom : null;
    const onEditorClick = (event: MouseEvent) => {
      if (!(event.target as Element).closest?.('.thread-hl')) release(null);
    };
    dom?.addEventListener('click', onEditorClick);
    return () => {
      offPanel();
      dom?.removeEventListener('click', onEditorClick);
    };
  }, [editor, openTab]);

  // New Claude messages: read after a moment if the thread is focused and visible; title counter and notification otherwise.
  useEffect(() => {
    const timers = new Set<number>();
    const visible = () => document.visibilityState === 'visible';
    const off = onThreadUpdate((thread, previous) => {
      const known = new Set(previous?.messages.map((message) => message.id) ?? []);
      const fresh = thread.messages.filter((message) => message.author === 'claude' && message.unread && !known.has(message.id));
      if (!fresh.length) return;
      if (!visible()) {
        backgroundUnreadStore.set((count) => count + fresh.length);
        if (notificationsEnabled()) {
          const notification = new Notification('Claude hat geantwortet', {
            body: `${thread.path ?? 'Projekt'}: ${previewText(fresh[fresh.length - 1].body, 160)}`,
            tag: `cmu-thread-${thread.id}`,
          });
          notification.onclick = () => {
            window.focus();
            if (thread.docId !== null && thread.path) navigate(docUrl(thread.path));
            setScope(thread.docId === null ? 'project' : 'doc');
            setActiveThread(thread.id);
            openTab('threads');
            notification.close();
          };
        }
        return;
      }
      const { sidebarOpen: open, tab: current, docId: openDocId, toast: toaster } = visibleRef.current;
      const { scope, filter } = panelStore.get();
      const inList =
        open &&
        current === 'threads' &&
        (scope === 'all' || (scope === 'doc' && openDocId !== null && thread.docId === openDocId) || (scope === 'project' && thread.docId === null)) &&
        (scope === 'all' || filter !== 'resolved' || thread.status === 'resolved');
      if (!inList) {
        const where = thread.docId === null ? 'im Projekt-Thread' : thread.docId === openDocId ? 'in diesem Dokument' : `in ${thread.path ?? 'einem Dokument'}`;
        toaster.show(`${previous ? 'Claude hat geantwortet' : 'Neue Frage von Claude'} (${where}).`, 'info', {
          label: 'Anzeigen',
          onClick: () => {
            openThread(threadsStore.get().byId.get(thread.id) ?? thread, visibleRef.current.docId);
            openTab('threads');
          },
        });
        return;
      }
      if (panelStore.get().activeId !== thread.id) return;
      const timer = window.setTimeout(() => {
        timers.delete(timer);
        if (panelStore.get().activeId === thread.id && visible()) markRead(threadsStore.get().byId.get(thread.id));
      }, 2500);
      timers.add(timer);
    });
    const onVisibility = () => {
      if (!visible()) return;
      backgroundUnreadStore.set(0);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      off();
      document.removeEventListener('visibilitychange', onVisibility);
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [openTab]);

  return null;
}
