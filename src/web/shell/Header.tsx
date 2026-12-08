import { useState } from 'react';
import { handleLinkClick, navigate, useLocation } from '../lib/router.ts';
import { useApp } from '../state/app.tsx';
import { ClaudeIndicator, NotifyToggle, ProjectChatButton, TriggerButton } from '../threads/HeaderControls.tsx';
import { useOpenTasks } from '../tasks/TasksPage.tsx';
import { Icon } from './icons.tsx';

export function Header({
  treeOpen,
  sidebarOpen,
  onToggleTree,
  onToggleSidebar,
  onHelp,
}: {
  treeOpen: boolean;
  sidebarOpen: boolean;
  onToggleTree: () => void;
  onToggleSidebar: () => void;
  onHelp: () => void;
}) {
  const { project, tree } = useApp();
  const unseenDocs = tree?.docs.filter((doc) => doc.unseenClaudeChanges).length ?? 0;
  const location = useLocation();
  const openTasks = useOpenTasks().total;
  const [search, setSearch] = useState('');
  return (
    <header className="app-header">
      <button type="button" className="icon-button" onClick={onToggleTree} aria-pressed={treeOpen} title={treeOpen ? 'Dokumentbaum ausblenden' : 'Dokumentbaum einblenden'}>
        <Icon name="panelLeft" />
      </button>
      <a href="/" className="project-name" onClick={handleLinkClick} title={project?.projectDir}>
        {project?.name ?? '…'}
      </a>
      <nav className="header-nav">
        <a href="/activity" onClick={handleLinkClick} className={location.pathname === '/activity' ? 'is-active' : undefined} title="Aktivität" aria-label="Aktivität">
          <Icon name="activity" size={14} /> <span className="header-label">Aktivität</span>
          {unseenDocs > 0 && (
            <span className="nav-badge" title={`${unseenDocs} Dokument(e) mit ungesehenen Änderungen von Claude`} data-testid="activity-badge">
              {unseenDocs}
            </span>
          )}
        </a>
        <a href="/tasks" onClick={handleLinkClick} className={location.pathname === '/tasks' ? 'is-active' : undefined} title="Offene Aufgaben" aria-label="Aufgaben" data-testid="tasks-link">
          <Icon name="tasks" size={14} /> <span className="header-label">Aufgaben</span>
          {openTasks > 0 && (
            <span className="nav-badge nav-badge-quiet" title={`${openTasks} offene Aufgabe(n)`} data-testid="tasks-badge">
              {openTasks}
            </span>
          )}
        </a>
        <form
          className="header-search"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            if (search.trim()) navigate(`/search?q=${encodeURIComponent(search.trim())}`);
          }}
        >
          <Icon name="search" size={14} />
          <input type="search" placeholder="Suchen" aria-label="Dokumente und Nachrichten durchsuchen" value={search} onChange={(event) => setSearch(event.target.value)} />
        </form>
      </nav>
      <div className="header-spacer" />
      <ClaudeIndicator />
      <TriggerButton />
      <ProjectChatButton />
      <NotifyToggle />
      <button type="button" className="icon-button header-help" onClick={onHelp} title="Tastenkürzel (?)" aria-label="Tastenkürzel" data-testid="shortcut-button">
        <Icon name="help" />
      </button>
      <button type="button" className="icon-button" onClick={onToggleSidebar} aria-pressed={sidebarOpen} title={sidebarOpen ? 'Seitenleiste ausblenden' : 'Seitenleiste einblenden'}>
        <Icon name="panelRight" />
      </button>
    </header>
  );
}
