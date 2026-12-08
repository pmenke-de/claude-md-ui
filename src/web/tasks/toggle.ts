import { HocuspocusProvider } from '@hocuspocus/provider';
import { yXmlFragmentToProsemirror } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { getEditorSchema, Y_FRAGMENT_NAME } from '../../shared/extensions.ts';
import { indexPath } from './scan.ts';

const TIMEOUT = 8000;

function collabUrl(): string {
  return `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/collab`;
}

/**
 * Ticks a task item of a document that is not open in this view: connects a temporary
 * Hocuspocus provider, sets `checked` on the item's Y.XmlElement (a collaborative edit like a
 * click in the editor; the server writes the file) and disconnects once the server has it.
 * The item is located at `pos` and must still be an unchecked task with text `text`.
 */
export function checkTaskRemotely(docId: number, pos: number, text: string): Promise<void> {
  const ydoc = new Y.Doc();
  return new Promise<void>((resolve, reject) => {
    let done = false;
    let applied = false;
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      provider.destroy();
      ydoc.destroy();
      if (error) reject(error);
      else resolve();
    };
    const timer = window.setTimeout(() => finish(new Error('Zeitüberschreitung beim Speichern')), TIMEOUT);
    const provider = new HocuspocusProvider({
      url: collabUrl(),
      name: `doc:${docId}`,
      document: ydoc,
      onSynced: ({ state }) => {
        if (!state || applied) return;
        applied = true;
        const fragment = ydoc.getXmlFragment(Y_FRAGMENT_NAME);
        let element: Y.XmlElement | null = null;
        try {
          const doc = yXmlFragmentToProsemirror(getEditorSchema(), fragment);
          const node = doc.nodeAt(pos);
          if (node?.type.name === 'taskItem' && !node.attrs.checked && (node.firstChild?.textContent ?? '') === text) {
            let current: Y.XmlFragment | Y.XmlElement = fragment;
            for (const index of indexPath(doc, pos)) {
              const child: unknown = current.get(index);
              if (!(child instanceof Y.XmlElement)) throw new Error('structure');
              current = child;
            }
            element = current as Y.XmlElement;
          }
        } catch {
          element = null;
        }
        if (!element || element.nodeName !== 'taskItem') {
          finish(new Error('Die Aufgabe hat sich im Dokument inzwischen geändert.'));
          return;
        }
        const target = element;
        ydoc.transact(() => target.setAttribute('checked', true as unknown as string));
        if (!provider.hasUnsyncedChanges) finish();
      },
      onUnsyncedChanges: ({ number }) => {
        if (applied && number === 0) finish();
      },
      onAuthenticationFailed: () => finish(new Error('der Server hat das Dokument nicht geöffnet')),
    });
  });
}
