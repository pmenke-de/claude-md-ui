import type { ProjectInfo, RevisionInfo, Thread, UiEvent } from '../shared/api.ts';

type Listener = (event: UiEvent) => void;

/**
 * Fan-out of UI events. `tree` and `project` are coalesced over a short window because many
 * operations touch both; `thread`, `thread-deleted` and `revision` are sent immediately.
 */
export class EventHub {
  private readonly listeners = new Set<Listener>();
  private treeTimer: NodeJS.Timeout | null = null;
  private projectTimer: NodeJS.Timeout | null = null;
  private readonly coalesceMs: number;
  private readonly projectInfo: () => ProjectInfo;

  constructor(coalesceMs: number, projectInfo: () => ProjectInfo) {
    this.coalesceMs = coalesceMs;
    this.projectInfo = projectInfo;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get size(): number {
    return this.listeners.size;
  }

  private emit(event: UiEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // a broken stream must not affect the others
      }
    }
  }

  tree(): void {
    this.treeTimer ??= setTimeout(() => {
      this.treeTimer = null;
      this.emit({ type: 'tree' });
    }, this.coalesceMs);
  }

  project(): void {
    this.projectTimer ??= setTimeout(() => {
      this.projectTimer = null;
      if (this.listeners.size) this.emit({ type: 'project', project: this.projectInfo() });
    }, this.coalesceMs);
  }

  thread(thread: Thread): void {
    this.emit({ type: 'thread', thread });
    this.tree();
    this.project();
  }

  threadDeleted(threadId: number): void {
    this.emit({ type: 'thread-deleted', threadId });
    this.tree();
  }

  revision(revision: RevisionInfo): void {
    this.emit({ type: 'revision', revision });
    this.tree();
    this.project();
  }

  close(): void {
    if (this.treeTimer) clearTimeout(this.treeTimer);
    if (this.projectTimer) clearTimeout(this.projectTimer);
    this.treeTimer = null;
    this.projectTimer = null;
    this.listeners.clear();
  }
}
