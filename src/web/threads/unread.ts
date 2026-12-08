import { Store, useStore } from './store.ts';

/** Claude messages that arrived while the browser tab was in the background. */
export const backgroundUnreadStore = new Store<number>(0);

/** Prefix for the document title, e.g. "(2) ", while there are unseen Claude replies. */
export function useUnreadTitlePrefix(): string {
  const count = useStore(backgroundUnreadStore);
  return count > 0 ? `(${count}) ` : '';
}
