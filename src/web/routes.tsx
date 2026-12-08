import type { ReactNode } from 'react';
import { DocumentRoute } from './editor/DocumentRoute.tsx';
import { type AppLocation, docPathFromPathname } from './lib/router.ts';
import { HomePage } from './pages/HomePage.tsx';
import { NotFoundPage } from './pages/placeholders.tsx';
import { ActivityPage } from './history/ActivityPage.tsx';
import { SearchPage } from './history/SearchPage.tsx';
import { TasksPage } from './tasks/TasksPage.tsx';

export interface RouteDef {
  id: string;
  /** Route parameters if the location matches, else null. */
  match: (location: AppLocation) => Record<string, string> | null;
  render: (params: Record<string, string>, location: AppLocation) => ReactNode;
}

/** Global pages, first match wins. Follow-up pages replace the placeholders here. */
export const routes: RouteDef[] = [
  {
    id: 'doc',
    match: (location) => {
      const path = docPathFromPathname(location.pathname);
      return path === null ? null : { path };
    },
    render: (params) => <DocumentRoute path={params.path} />,
  },
  {
    id: 'activity',
    match: (location) => (location.pathname === '/activity' ? {} : null),
    render: () => <ActivityPage />,
  },
  {
    id: 'search',
    match: (location) => (location.pathname === '/search' ? { q: new URLSearchParams(location.search).get('q') ?? '' } : null),
    render: (params) => <SearchPage query={params.q} />,
  },
  {
    id: 'tasks',
    match: (location) => (location.pathname === '/tasks' ? {} : null),
    render: () => <TasksPage />,
  },
  {
    id: 'home',
    match: (location) => (location.pathname === '/' || location.pathname === '/index.html' ? {} : null),
    render: () => <HomePage />,
  },
];

export function renderRoute(location: AppLocation): ReactNode {
  for (const route of routes) {
    const params = route.match(location);
    if (params) return route.render(params, location);
  }
  return <NotFoundPage />;
}
