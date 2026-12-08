import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react';
import { loadSetting, saveSetting } from '../lib/storage.ts';

export interface SidebarState {
  open: boolean;
  tab: string;
  setOpen: (open: boolean) => void;
  /** Counts requests to show the sidebar (`openTab`, `setOpen(true)`), also when it is already open. */
  openRequests: number;
  /** Selects a tab and opens the sidebar. */
  openTab: (tab: string) => void;
}

const SidebarContext = createContext<SidebarState | null>(null);

export function useSidebar(): SidebarState {
  const value = useContext(SidebarContext);
  if (!value) throw new Error('useSidebar outside SidebarProvider');
  return value;
}

export function SidebarProvider({ children }: { children: ReactNode }) {
  const [open, setOpenState] = useState(() => loadSetting('sidebar.open', true));
  const [tab, setTab] = useState(() => loadSetting('sidebar.tab', 'outline'));
  const [openRequests, setOpenRequests] = useState(0);
  const setOpen = useCallback((next: boolean) => {
    if (next) setOpenRequests((count) => count + 1);
    setOpenState(next);
    saveSetting('sidebar.open', next);
  }, []);
  const openTab = useCallback(
    (next: string) => {
      setTab(next);
      saveSetting('sidebar.tab', next);
      setOpen(true);
    },
    [setOpen],
  );
  const value = useMemo(() => ({ open, tab, openRequests, setOpen, openTab }), [open, tab, openRequests, setOpen, openTab]);
  return <SidebarContext.Provider value={value}>{children}</SidebarContext.Provider>;
}
