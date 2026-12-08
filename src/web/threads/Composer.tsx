import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { errorText } from '../lib/api.ts';
import { useApp } from '../state/app.tsx';
import { loadDraft, saveDraft } from './store.ts';
import { AttachButton, AttachmentChips, useComposerAttachments } from './attachments.tsx';
import { composeBody, orphanTokens } from './pasteText.ts';

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const SEND_KEY = IS_MAC ? '⌘↵' : 'Strg+↵';
const COLLECT_KEY = IS_MAC ? '⌥↵' : 'Alt+↵';
/** How long after ⌘⇧V / Ctrl+Shift+V a paste counts as "keep as text". */
const INLINE_PASTE_MS = 1000;

export interface ComposerProps {
  /** Key under which the draft is kept (survives tab and document switches). */
  draftKey: string;
  placeholder: string;
  /** Resolves when the message is stored; rejects with an API error. */
  onSubmit: (body: string, send: boolean) => Promise<void>;
  onCancel?: () => void;
  autoFocus?: boolean;
  /** Changes force a re-focus (e.g. a new selection was chosen). */
  focusKey?: unknown;
  compact?: boolean;
}

/** Message input with "Senden" (wakes Claude now) and "Sammeln" (delivered with the next report). */
export function Composer({ draftKey, placeholder, onSubmit, onCancel, autoFocus, focusKey, compact }: ComposerProps) {
  const { project } = useApp();
  const [text, setText] = useState(() => loadDraft(draftKey));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const keyRef = useRef(draftKey);
  const attachments = useComposerAttachments();
  const inlinePasteUntil = useRef(0);

  useEffect(() => {
    if (keyRef.current === draftKey) return;
    keyRef.current = draftKey;
    setText(loadDraft(draftKey));
    setError(null);
  }, [draftKey]);

  useEffect(() => {
    if (!autoFocus) return;
    const element = ref.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
    element.scrollIntoView({ block: 'nearest' });
  }, [autoFocus, focusKey]);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight + 2, 320)}px`;
  }, [text]);

  const update = (value: string) => {
    setText(value);
    setError(null);
    saveDraft(draftKey, value);
  };

  /** Replaces a range of the field's text, as an undoable edit where the browser allows it. */
  const replaceRange = (start: number, end: number, value: string) => {
    const element = ref.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(start, end);
    if (value && document.execCommand('insertText', false, value)) return;
    element.setRangeText(value, start, end, 'end');
    update(element.value);
  };

  const replaceSelection = (value: string) => {
    const element = ref.current;
    if (element) replaceRange(element.selectionStart, element.selectionEnd, value);
  };

  /** Replaces a pasted attachment's placeholder; false if it is no longer in the text. */
  const replaceToken = (token: string | null, value: string): boolean => {
    const at = token ? (ref.current?.value.indexOf(token) ?? -1) : -1;
    if (at < 0) return false;
    replaceRange(at, at + token!.length, value);
    return true;
  };

  const attachPastedText = (pasted: string, force: boolean): boolean => {
    const token = attachments.addPastedText(pasted, force);
    if (token) replaceSelection(token);
    return token !== null;
  };

  const pasteClipboardAsAttachment = async () => {
    let pasted: string;
    try {
      pasted = await navigator.clipboard.readText();
    } catch {
      setError('Der Browser gibt die Zwischenablage nicht frei. Erlaube der Seite den Zugriff oder füge den Text normal ein.');
      return;
    }
    attachPastedText(pasted, true);
  };

  const submit = async (send: boolean) => {
    if (busy || attachments.uploading) return;
    const orphans = orphanTokens(text, attachments.forBody());
    if (orphans.length) {
      setError(`Zu ${orphans.join(', ')} gibt es keinen Anhang mehr. Füge den Inhalt erneut ein oder lösche den Platzhalter.`);
      return;
    }
    const body = composeBody(text, attachments.forBody());
    if (!body) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(body, send);
      setText('');
      saveDraft(draftKey, '');
      attachments.clear();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const offline = project?.claude.state === 'offline';
  const empty = !text.trim() && !attachments.hasReady;
  return (
    <div
      className={`composer${compact ? ' is-compact' : ''}${attachments.dragOver ? ' is-dragover' : ''}`}
      onDragOver={attachments.onDragOver}
      onDragLeave={attachments.onDragLeave}
      onDrop={attachments.onDrop}
    >
      <textarea
        ref={ref}
        value={text}
        rows={compact ? 2 : 3}
        placeholder={placeholder}
        aria-label={placeholder}
        disabled={busy}
        onChange={(event) => update(event.target.value)}
        onPaste={(event) => {
          if (attachments.pasteFiles(event)) return;
          const keepInline = Date.now() < inlinePasteUntil.current;
          inlinePasteUntil.current = 0;
          if (!keepInline && attachPastedText(event.clipboardData.getData('text/plain'), false)) event.preventDefault();
        }}
        onKeyDown={(event) => {
          const pasteKey = event.code === 'KeyV' && (event.metaKey || event.ctrlKey);
          if (pasteKey && event.altKey && !event.shiftKey) {
            event.preventDefault();
            void pasteClipboardAsAttachment();
          } else if (pasteKey && event.shiftKey && !event.altKey) {
            inlinePasteUntil.current = Date.now() + INLINE_PASTE_MS;
          } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void submit(true);
          } else if (event.key === 'Enter' && event.altKey) {
            event.preventDefault();
            void submit(false);
          } else if (event.key === 'Escape' && onCancel) {
            event.preventDefault();
            onCancel();
          }
        }}
      />
      <AttachmentChips
        items={attachments.items}
        onRemove={(item) => {
          attachments.remove(item.key);
          replaceToken(item.token, '');
        }}
        onInline={(item) => {
          attachments.remove(item.key);
          if (!replaceToken(item.token, item.text!)) replaceSelection(item.text!);
        }}
      />
      {error && <div className="composer-error">{error}</div>}
      <div className="composer-actions">
        {onCancel && (
          <button type="button" className="link-button composer-cancel" onClick={onCancel} disabled={busy}>
            Abbrechen
          </button>
        )}
        <span className="composer-spacer" />
        <AttachButton onFiles={attachments.add} disabled={busy} />
        <button
          type="button"
          className="button composer-collect"
          disabled={empty || busy || attachments.uploading}
          onClick={() => void submit(false)}
          title={`Sammeln – wird mit der nächsten Meldung an Claude zugestellt (${COLLECT_KEY})`}
        >
          Sammeln
        </button>
        <button type="button" className="button button-primary composer-send" disabled={empty || busy || attachments.uploading} onClick={() => void submit(true)} title={`Senden – weckt Claude jetzt (${SEND_KEY})`}>
          Senden
        </button>
      </div>
      {offline && !empty && <div className="composer-hint">Claude hört gerade nicht zu. Die Nachricht wird zugestellt, sobald eine Session zuhört.</div>}
    </div>
  );
}
