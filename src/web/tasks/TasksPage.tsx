import { useMemo, useState, useSyncExternalStore } from 'react';
import { docLabel } from '../links/paths.ts';
import { docErrorText } from '../lib/docError.ts';
import { useToast } from '../lib/toast.tsx';
import { goToPlace } from '../refs/navigate.ts';
import { useRefIndex } from '../refs/render.tsx';
import { type DocTasks, refStore } from '../refs/store.ts';
import { useApp } from '../state/app.tsx';
import { InlineContent } from '../threads/MarkdownBody.tsx';
import type { OpenTask } from './scan.ts';
import { checkTaskRemotely } from './toggle.ts';
import './tasks.css';

/** Open tasks of the project, kept current by the project index. */
export function useOpenTasks(): { docs: DocTasks[]; total: number; building: boolean } {
  useRefIndex();
  const version = useSyncExternalStore(refStore.subscribe, refStore.getVersion);
  return useMemo(() => {
    const docs = refStore.openTasks();
    return { docs, total: docs.reduce((sum, doc) => sum + doc.tasks.length, 0), building: refStore.building };
    // `version` changes whenever the index changes.
  }, [version]);
}

interface Group {
  heading: string[];
  tasks: OpenTask[];
}

function groupByHeading(tasks: OpenTask[]): Group[] {
  const groups: Group[] = [];
  for (const task of tasks) {
    const last = groups[groups.length - 1];
    if (last && last.heading.join('\u0000') === task.headingPath.join('\u0000')) last.tasks.push(task);
    else groups.push({ heading: task.headingPath, tasks: [task] });
  }
  return groups;
}

/** "Abhaken nicht möglich: …" with the reason in German. */
function unreadableText(reason: string): string {
  return `Abhaken nicht möglich: das Dokument ist gerade nicht lesbar. ${docErrorText(reason)}`;
}

const taskKey = (docId: number, task: OpenTask) => `${docId}:${task.pos}:${task.text}`;

/** `/tasks`: every unchecked task item across documents, grouped by document and heading. */
export function TasksPage() {
  const { docsById } = useApp();
  const toast = useToast();
  const { docs, total, building } = useOpenTasks();
  const [checking, setChecking] = useState<ReadonlySet<string>>(() => new Set());

  const check = async (entry: DocTasks, task: OpenTask) => {
    const key = taskKey(entry.docId, task);
    const unreadable = docsById.get(entry.docId)?.error;
    if (unreadable) {
      toast.show(unreadableText(unreadable), 'error');
      return;
    }
    setChecking((previous) => new Set(previous).add(key));
    try {
      await checkTaskRemotely(entry.docId, task.pos, task.text);
    } catch (error) {
      setChecking((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
      // The server refuses to load a document whose file it cannot parse; the index may have noticed it meanwhile.
      const reason = docsById.get(entry.docId)?.error;
      if (reason) toast.show(unreadableText(reason), 'error');
      else toast.show(`Abhaken fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`, 'error');
    }
  };

  return (
    <div className="tasks-page" data-testid="tasks-page">
      <h1>
        Offene Aufgaben {total > 0 && <span className="tasks-total">{total}</span>}
      </h1>
      {!docs.length && <p className="activity-empty">{building ? 'Dokumente werden gelesen …' : 'Keine offenen Aufgaben. Aufgabenlisten (- [ ] …) in den Dokumenten erscheinen hier.'}</p>}
      {docs.map((entry) => {
        const info = docsById.get(entry.docId);
        return (
          <section key={entry.docId} className="tasks-doc">
            <h2 title={entry.path}>
              {info ? docLabel(info) : entry.path}
              <span className="tasks-doc-path">{entry.path}</span>
            </h2>
            {groupByHeading(entry.tasks.map((task) => (info?.title && task.headingPath[0] === info.title ? { ...task, headingPath: task.headingPath.slice(1) } : task))).map((group, index) => (
              <div key={index} className="tasks-group">
                {group.heading.length > 0 && <div className="tasks-heading">{group.heading.join(' › ')}</div>}
                <ul>
                  {group.tasks.map((task) => {
                    const key = taskKey(entry.docId, task);
                    const busy = checking.has(key);
                    return (
                      <li key={key} className={`task-row${busy ? ' is-checked' : ''}`} style={{ paddingLeft: `${task.depth * 22}px` }} data-testid="task-row">
                        <input
                          type="checkbox"
                          checked={busy}
                          disabled={busy}
                          aria-label="Als erledigt abhaken"
                          title="Abhaken (ändert das Dokument)"
                          onChange={() => void check(entry, task)}
                        />
                        <div
                          className="task-text"
                          role="button"
                          tabIndex={0}
                          title="Im Dokument zeigen"
                          onClick={(event) => {
                            if ((event.target as Element).closest('a, .ref-mark')) return;
                            goToPlace(entry.docId, entry.path, task.pos, task.text);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') goToPlace(entry.docId, entry.path, task.pos, task.text);
                          }}
                        >
                          {task.content ? <InlineContent block={task.content} basePath={entry.path} /> : <span className="muted">(leer)</span>}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}
