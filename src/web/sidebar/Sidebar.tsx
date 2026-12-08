import { useEditorContext } from '../editor/EditorContext.tsx';
import { useAttentionCounts } from '../threads/store.ts';
import { sidebarTabs } from './registry.tsx';
import { useSidebar } from './SidebarContext.tsx';

export function Sidebar() {
  const { tab, openTab } = useSidebar();
  const { doc } = useEditorContext();
  const attention = useAttentionCounts();
  const current = sidebarTabs.find((item) => item.id === tab) ?? sidebarTabs[0];
  return (
    <div className="sidebar">
      <div className="sidebar-tabs" role="tablist" aria-label="Seitenleiste">
        {sidebarTabs.map((item) => {
          const badge = item.badge?.(doc, attention) ?? null;
          return (
            <button
              key={item.id}
              role="tab"
              type="button"
              aria-selected={item.id === current.id}
              className="sidebar-tab"
              onClick={() => openTab(item.id)}
            >
              {item.label}
              {badge ? <span className="count">{badge}</span> : null}
            </button>
          );
        })}
      </div>
      <div className="sidebar-body" role="tabpanel">
        {current.render()}
      </div>
    </div>
  );
}
