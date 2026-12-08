import { type ClipboardEvent, type DragEvent, useCallback, useEffect, useRef, useState } from 'react';
import { attachmentMarkdown, UPLOAD_MAX_BYTES } from '../../shared/uploads.ts';
import { pastesFiles, uploadErrorText } from '../editor/extensions/imageUpload.ts';
import { api } from '../lib/api.ts';
import { Icon } from '../shell/icons.tsx';
import { type BodyAttachment, pastedAttachment, pasteToken } from './pasteText.ts';
import '../styles/uploads.css';

export const ATTACH_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml,application/pdf,.pdf,.txt,.log,.json,.csv,.md';

interface PendingAttachment {
  key: number;
  name: string;
  image: boolean;
  /** Object URL for the thumbnail of an image. */
  preview: string | null;
  state: 'uploading' | 'done' | 'failed';
  url: string | null;
  error: string | null;
  /** Pasted text that became this attachment; lets the user turn it back into message text. */
  text: string | null;
  /** Placeholder of a pasted attachment in the message text. */
  token: string | null;
  /** Size of a pasted attachment, shown after the name. */
  detail: string | null;
}

let nextKey = 1;

function displayName(file: File): string {
  return !file.name || /^image\.(png|jpe?g|gif|webp)$/i.test(file.name) ? `Screenshot.${file.type.split('/')[1] || 'png'}` : file.name;
}

/**
 * Attachments of a message being written: uploaded at once (`kind=message`), shown as chips,
 * appended to the body as Markdown links on send.
 */
export function useComposerAttachments() {
  const [items, setItems] = useState<PendingAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  useEffect(() => () => itemsRef.current.forEach((item) => item.preview && URL.revokeObjectURL(item.preview)), []);

  const update = (key: number, patch: Partial<PendingAttachment>) => setItems((list) => list.map((item) => (item.key === key ? { ...item, ...patch } : item)));

  const enqueue = useCallback((file: File, name: string, pasted: { text: string; detail: string } | null) => {
    const image = file.type.startsWith('image/');
    const item: PendingAttachment = {
      key: nextKey++,
      name,
      image,
      preview: image ? URL.createObjectURL(file) : null,
      state: 'uploading',
      url: null,
      error: null,
      text: pasted?.text ?? null,
      token: pasted ? pasteToken(name) : null,
      detail: pasted?.detail ?? null,
    };
    setItems((list) => [...list, item]);
    if (file.size > UPLOAD_MAX_BYTES) {
      update(item.key, { state: 'failed', error: `„${name}“ ist größer als 10 MB.` });
      return;
    }
    api.uploadAttachment(file, name).then(
      (result) => update(item.key, { state: 'done', url: result.url }),
      (error: unknown) => update(item.key, { state: 'failed', error: uploadErrorText(error, name) }),
    );
  }, []);

  const add = useCallback(
    (files: File[]) => {
      for (const file of files) {
        enqueue(file, displayName(file), null);
      }
    },
    [enqueue],
  );

  /**
   * Attaches pasted text as a file and returns its placeholder for the message text; null if
   * the text stays in the message (short, unless `force` is set).
   */
  const addPastedText = useCallback(
    (text: string, force = false): string | null => {
      const pasted = pastedAttachment(text, { force });
      if (!pasted) return null;
      enqueue(new File([text], pasted.fileName, { type: pasted.type }), pasted.fileName, { text, detail: pasted.detail });
      return pasteToken(pasted.fileName);
    },
    [enqueue],
  );

  const remove = useCallback((key: number) => {
    const preview = itemsRef.current.find((item) => item.key === key)?.preview;
    if (preview) URL.revokeObjectURL(preview);
    setItems((list) => list.filter((item) => item.key !== key));
  }, []);

  const clear = useCallback(() => {
    itemsRef.current.forEach((item) => item.preview && URL.revokeObjectURL(item.preview));
    setItems([]);
  }, []);

  return {
    items,
    add,
    addPastedText,
    remove,
    clear,
    uploading: items.some((item) => item.state === 'uploading'),
    hasReady: items.some((item) => item.state === 'done'),
    /** The attachments as the message body takes them up (see `composeBody`). */
    forBody: (): BodyAttachment[] => items.map((item) => ({ token: item.token, markdown: item.state === 'done' ? attachmentMarkdown(item.name, item.url!) : null })),
    dragOver,
    /** Attaches the files of a paste; false if the clipboard holds none. */
    pasteFiles: (event: ClipboardEvent<HTMLTextAreaElement>): boolean => {
      const files = [...event.clipboardData.files];
      if (!files.length || !pastesFiles(event.clipboardData, files)) return false;
      event.preventDefault();
      add(files);
      return true;
    },
    onDragOver: (event: DragEvent) => {
      if (![...event.dataTransfer.types].includes('Files')) return;
      event.preventDefault();
      setDragOver(true);
    },
    onDragLeave: () => setDragOver(false),
    onDrop: (event: DragEvent) => {
      setDragOver(false);
      const files = [...event.dataTransfer.files];
      if (!files.length) return;
      event.preventDefault();
      add(files);
    },
  };
}

export function AttachmentChips({ items, onRemove, onInline }: { items: PendingAttachment[]; onRemove: (item: PendingAttachment) => void; onInline?: (item: PendingAttachment) => void }) {
  if (!items.length) return null;
  return (
    <div className="attachment-chips" data-testid="attachment-chips">
      {items.map((item) => (
        <span key={item.key} className={`attachment-chip is-${item.state === 'done' ? 'ready' : item.state}`} data-testid="attachment-chip" title={item.error ?? (item.state === 'uploading' ? 'Wird hochgeladen …' : item.name)}>
          {item.preview ? (
            <img className="attachment-chip-thumb" src={item.preview} alt="" />
          ) : (
            <span className="attachment-chip-icon">
              <Icon name="file" size={16} />
            </span>
          )}
          <span className="attachment-chip-name">
            {item.state === 'failed' ? `Fehler: ${item.name}` : item.name}
            {item.detail && <span className="attachment-chip-detail"> · {item.detail}</span>}
          </span>
          {item.text !== null && onInline && (
            <button type="button" className="attachment-chip-remove" aria-label="Stattdessen als Text einfügen" title="Stattdessen als Text in die Nachricht einfügen" data-testid="attachment-inline" onClick={() => onInline(item)}>
              <Icon name="undo" size={13} />
            </button>
          )}
          <button type="button" className="attachment-chip-remove" aria-label={`${item.name} entfernen`} title="Entfernen" onClick={() => onRemove(item)}>
            <Icon name="close" size={13} />
          </button>
        </span>
      ))}
    </div>
  );
}

/** Paperclip button with a hidden file picker. */
export function AttachButton({ onFiles, disabled }: { onFiles: (files: File[]) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className="button composer-attach" title="Datei anhängen (Bild, PDF, Text; höchstens 10 MB)" aria-label="Datei anhängen" disabled={disabled} onClick={() => input.current?.click()}>
        <Icon name="paperclip" size={15} />
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        accept={ATTACH_ACCEPT}
        data-testid="attach-input"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          if (files.length) onFiles(files);
        }}
      />
    </>
  );
}
