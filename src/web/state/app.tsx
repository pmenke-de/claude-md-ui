import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { DocInfo, ProjectInfo, TreeResponse } from '../../shared/api.ts';
import { api } from '../lib/api.ts';
import { onEventsReconnect, useUiEvents } from '../lib/events.ts';
import { setCaseInsensitivePaths } from '../links/paths.ts';

export interface AppState {
  project: ProjectInfo | null;
  tree: TreeResponse | null;
  /** Set when the initial load failed (server not reachable). */
  loadError: string | null;
  docsByPath: Map<string, DocInfo>;
  docsById: Map<number, DocInfo>;
  refreshTree: () => Promise<void>;
  refreshProject: () => Promise<void>;
  setProject: (project: ProjectInfo) => void;
}

const AppContext = createContext<AppState | null>(null);

export function useApp(): AppState {
  const value = useContext(AppContext);
  if (!value) throw new Error('useApp outside AppProvider');
  return value;
}

/**
 * Project and tree state. Kept current through the SSE stream: `tree` events (and thread/
 * revision events, which change badges) re-fetch the tree, `project` events carry the
 * new project info.
 */
export function AppProvider({ children }: { children: ReactNode }) {
  const [project, setProject] = useState<ProjectInfo | null>(null);
  const [tree, setTree] = useState<TreeResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const treeTimer = useRef<number | null>(null);

  const refreshTree = useCallback(async () => {
    try {
      setTree(await api.tree());
      setLoadError(null);
    } catch (error) {
      setLoadError(String(error));
    }
  }, []);

  const refreshProject = useCallback(async () => {
    try {
      setProject(await api.project());
    } catch (error) {
      setLoadError(String(error));
    }
  }, []);

  const scheduleTreeRefresh = useCallback(() => {
    if (treeTimer.current !== null) window.clearTimeout(treeTimer.current);
    treeTimer.current = window.setTimeout(() => {
      treeTimer.current = null;
      void refreshTree();
    }, 120);
  }, [refreshTree]);

  useEffect(() => {
    void refreshProject();
    void refreshTree();
  }, [refreshProject, refreshTree]);

  useEffect(
    () =>
      onEventsReconnect(() => {
        void refreshProject();
        void refreshTree();
      }),
    [refreshProject, refreshTree],
  );

  useUiEvents((event) => {
    if (event.type === 'project') setProject(event.project);
    else scheduleTreeRefresh();
  });

  if (project) setCaseInsensitivePaths(project.caseInsensitive === true);

  const value = useMemo<AppState>(() => {
    const docs = tree?.docs ?? [];
    return {
      project,
      tree,
      loadError,
      docsByPath: new Map(docs.map((doc) => [doc.path, doc])),
      docsById: new Map(docs.map((doc) => [doc.id, doc])),
      refreshTree,
      refreshProject,
      setProject,
    };
  }, [project, tree, loadError, refreshTree, refreshProject]);

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
