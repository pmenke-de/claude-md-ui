import type { ReactNode } from 'react';
import type { DocInfo } from '../../shared/api.ts';
import { OutlinePanel } from './OutlinePanel.tsx';
import { ThreadsPanel } from '../threads/ThreadsPanel.tsx';
import { HistoryPanel } from '../history/HistoryPanel.tsx';
import { RefsPanel } from '../refs/RefsPanel.tsx';

export interface SidebarTab {
  id: string;
  label: string;
  /** Rendered inside the sidebar while the tab is selected; reads the open document through `useEditorContext()`. */
  render: () => ReactNode;
  /** Optional count shown next to the label (`attention`: threads needing attention per document id). */
  badge?: (doc: DocInfo | null, attention: { loaded: boolean; counts: Map<number | null, number> }) => number | null;
}

/** Sidebar tabs in display order. Follow-up panels replace the placeholders here. */
export const sidebarTabs: SidebarTab[] = [
  {
    id: 'threads',
    label: 'Threads',
    render: () => <ThreadsPanel />,
    badge: (doc, attention) => (doc ? (attention.loaded ? (attention.counts.get(doc.id) ?? 0) : doc.openThreads) || null : null),
  },
  { id: 'history', label: 'Verlauf', render: () => <HistoryPanel /> },
  { id: 'outline', label: 'Gliederung', render: () => <OutlinePanel /> },
  { id: 'refs', label: 'Referenzen', render: () => <RefsPanel /> },
];
