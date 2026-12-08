import { type CSSProperties, useCallback, useEffect, useRef, useState } from 'react';
import { EditorHostProvider, useSetScrollContainer } from '../editor/EditorContext.tsx';
import { useEventStreamState } from '../lib/events.ts';
import { useLocation } from '../lib/router.ts';
import { loadSetting, saveSetting } from '../lib/storage.ts';
import { ToastProvider } from '../lib/toast.tsx';
import { renderRoute } from '../routes.tsx';
import { Sidebar } from '../sidebar/Sidebar.tsx';
import { SidebarProvider, useSidebar } from '../sidebar/SidebarContext.tsx';
import { AppProvider, useApp } from '../state/app.tsx';
import { ThreadsEffects } from '../threads/ThreadsEffects.tsx';
import { useUnreadTitlePrefix } from '../threads/unread.ts';
import { Tree } from '../tree/Tree.tsx';
import { ConnectionBanner } from './ConnectionBanner.tsx';
import { Header } from './Header.tsx';
import { Resizer } from './Resizer.tsx';
import { Shortcuts } from './Shortcuts.tsx';
import { useMediaQuery } from './useMediaQuery.ts';

function Shell() {
  const location = useLocation();
  const { project, loadError, tree } = useApp();
  const sidebar = useSidebar();
  const setScrollContainer = useSetScrollContainer();
  const [treeOpen, setTreeOpen] = useState(() => loadSetting('tree.open', true));
  const [treeWidth, setTreeWidth] = useState(() => loadSetting('tree.width', 280));
  const [sidebarWidth, setSidebarWidth] = useState(() => loadSetting('sidebar.width', 320));

  const titlePrefix = useUnreadTitlePrefix();
  useEffect(() => {
    document.title = titlePrefix + (project ? `${project.name} – claude-md-ui` : 'claude-md-ui');
  }, [project, titlePrefix]);

  // Below this width the columns do not fit next to a readable document: both start collapsed and
  // at most one of them is open at a time (the one opened last).
  const narrow = useMediaQuery('(max-width: 1099px)');
  const [lastOpened, setLastOpened] = useState<'tree' | 'sidebar' | null>(null);
  const treeShown = treeOpen && (!narrow || lastOpened === 'tree');
  const sidebarShown = sidebar.open && (!narrow || lastOpened === 'sidebar');
  const [quickOpen, setQuickOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const stream = useEventStreamState();

  const toggleTree = useCallback(() => {
    if (narrow && !treeShown) {
      setLastOpened('tree');
      setTreeOpen(true);
      saveSetting('tree.open', true);
      return;
    }
    setTreeOpen(!treeShown);
    saveSetting('tree.open', !treeShown);
  }, [narrow, treeShown]);

  useEffect(() => {
    setLastOpened((value) => (value === 'tree' ? null : value));
  }, [location.pathname]);

  const openRequests = sidebar.openRequests;
  const seenRequests = useRef(openRequests);
  useEffect(() => {
    if (openRequests === seenRequests.current) return;
    seenRequests.current = openRequests;
    setLastOpened('sidebar');
  }, [openRequests]);

  const toggleSidebar = useCallback(() => {
    if (narrow && !sidebarShown) setLastOpened('sidebar');
    sidebar.setOpen(!sidebarShown);
  }, [narrow, sidebarShown, sidebar]);

  return (
    <div className="app" style={{ '--tree-width': `${treeWidth}px`, '--sidebar-width': `${sidebarWidth}px` } as CSSProperties}>
      <Header treeOpen={treeShown} sidebarOpen={sidebarShown} onToggleTree={toggleTree} onToggleSidebar={toggleSidebar} onHelp={() => setHelp(true)} />
      <ConnectionBanner />
      {loadError && !tree && stream === 'open' && <div className="load-error">Der Server antwortet nicht wie erwartet. Läuft `cmu start`?</div>}
      <div className={`workspace${treeShown ? '' : ' tree-collapsed'}${sidebarShown ? '' : ' sidebar-collapsed'}`}>
        <aside className="pane pane-tree" aria-label="Dokumente" aria-hidden={!treeShown}>
          <Tree />
        </aside>
        {treeShown ? (
          <Resizer side="left" width={treeWidth} min={180} max={520} onResize={setTreeWidth} onCommit={() => saveSetting('tree.width', treeWidth)} />
        ) : (
          <div />
        )}
        <main className="pane-main" ref={setScrollContainer}>
          {renderRoute(location)}
        </main>
        {sidebarShown ? (
          <Resizer side="right" width={sidebarWidth} min={240} max={600} onResize={setSidebarWidth} onCommit={() => saveSetting('sidebar.width', sidebarWidth)} />
        ) : (
          <div />
        )}
        <aside className="pane pane-sidebar" aria-label="Seitenleiste" aria-hidden={!sidebarShown}>
          <Sidebar />
        </aside>
      </div>
      <ThreadsEffects />
      <Shortcuts quickOpen={quickOpen} onQuickOpen={setQuickOpen} help={help} onHelp={setHelp} />
    </div>
  );
}

export function App() {
  return (
    <ToastProvider>
      <AppProvider>
        <SidebarProvider>
          <EditorHostProvider>
            <Shell />
          </EditorHostProvider>
        </SidebarProvider>
      </AppProvider>
    </ToastProvider>
  );
}
