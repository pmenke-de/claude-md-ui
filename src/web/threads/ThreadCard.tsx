import { type MouseEvent, useEffect, useRef, useState } from 'react';
import type { Message, Thread } from '../../shared/api.ts';
import { api, errorText } from '../lib/api.ts';
import { useToast } from '../lib/toast.tsx';
import { Composer } from './Composer.tsx';
import { absoluteTime, plural, relativeTime, truncate } from './format.ts';
import { MarkdownBody } from './MarkdownBody.tsx';
import { upsertThread } from './store.ts';
import { useNow } from './useNow.ts';

function MessageItem({ message, basePath, now }: { message: Message; basePath: string | null; now: Date }) {
  const claude = message.author === 'claude';
  return (
    <li className={`thread-message is-${message.author}${message.unread ? ' is-unread' : ''}`} data-testid="thread-message">
      <div className="thread-message-meta">
        <span className="thread-author">{claude ? 'Claude' : 'Du'}</span>
        <time dateTime={message.createdAt} title={absoluteTime(message.createdAt)}>
          {relativeTime(message.createdAt, now)}
        </time>
        {message.collected && (
          <span className="chip chip-collected" title="Gesammelt – geht mit der nächsten Meldung an Claude">
            gesammelt
          </span>
        )}
        {message.unread && (
          <span className="chip chip-unread" title="Ungelesen">
            neu
          </span>
        )}
      </div>
      <MarkdownBody markdown={message.body} basePath={basePath} />
    </li>
  );
}

export interface ThreadCardProps {
  thread: Thread;
  active: boolean;
  /** Resolved, but listed under "Offen" because a Claude reply in it is (or was just) unread. */
  resolvedButShown?: boolean;
  /** The anchored text is gone. */
  orphaned: boolean;
  /** Focus the thread; `reveal` also scrolls the editor to its text. */
  onFocus: (reveal: boolean) => void;
  /** Moves a resolved thread that is still listed as open to "Erledigt". */
  onDismissResolved?: () => void;
}

const INTERACTIVE = 'button, a, textarea, input, select, label';

export function ThreadCard({ thread, active, resolvedButShown = false, orphaned, onFocus, onDismissResolved }: ThreadCardProps) {
  const toast = useToast();
  const now = useNow();
  const ref = useRef<HTMLElement>(null);
  const [replyFocus, setReplyFocus] = useState(0);
  const [busy, setBusy] = useState(false);
  const open = thread.status === 'open';
  const collapsed = !active && !open && !resolvedButShown;

  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [active]);

  const setStatus = async (resolve: boolean) => {
    setBusy(true);
    try {
      upsertThread(resolve ? await api.resolveThread(thread.id) : await api.reopenThread(thread.id));
    } catch (error) {
      toast.show(`Fehlgeschlagen: ${errorText(error)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const onClick = (event: MouseEvent) => {
    if ((event.target as Element).closest(INTERACTIVE)) return;
    if (window.getSelection()?.toString()) return;
    onFocus(true);
  };

  const last = thread.messages[thread.messages.length - 1];
  const classes = ['thread-card'];
  if (active) classes.push('is-active');
  if (!open) classes.push('is-resolved');
  if (orphaned) classes.push('is-orphaned');
  if (thread.messages.some((message) => message.unread)) classes.push('has-unread');

  return (
    <article ref={ref} className={classes.join(' ')} data-thread-id={thread.id} data-testid="thread-card" onClick={onClick}>
      {thread.anchor ? (
        <div className="thread-anchor">
          {orphaned && <div className="thread-orphaned">Textstelle nicht mehr vorhanden</div>}
          <button
            type="button"
            className="thread-quote"
            title={orphaned ? thread.anchor.quote : 'Zur Textstelle'}
            onClick={() => onFocus(true)}
          >
            {truncate(thread.anchor.quote, active ? 400 : 160)}
          </button>
          {thread.anchor.headingPath.length > 0 && <div className="thread-heading-path">{thread.anchor.headingPath.join(' › ')}</div>}
        </div>
      ) : (
        <div className="thread-scope-label">{thread.docId === null ? 'Projekt' : 'Ganzes Dokument'}</div>
      )}
      {resolvedButShown && (
        <button
          type="button"
          className="chip chip-resolved thread-resolved-chip"
          data-testid="thread-resolved-chip"
          title="Claude hat den Thread mit dieser Antwort erledigt. Klicken verschiebt ihn nach „Erledigt“."
          onClick={onDismissResolved}
        >
          erledigt
        </button>
      )}

      {collapsed ? (
        <div className="thread-collapsed">
          {plural(thread.messages.length, 'Nachricht', 'Nachrichten')} · erledigt
          {last && <> · {relativeTime(last.createdAt, now)}</>}
        </div>
      ) : (
        <ul className="thread-messages">
          {thread.messages.map((message) => (
            <MessageItem key={message.id} message={message} basePath={thread.path} now={now} />
          ))}
        </ul>
      )}

      {active && open && (
        <Composer
          compact
          draftKey={`thread:${thread.id}`}
          placeholder="Antworten …"
          autoFocus={replyFocus > 0}
          focusKey={replyFocus}
          onSubmit={async (body, send) => upsertThread(await api.addMessage(thread.id, { body, send }))}
        />
      )}

      <div className="thread-actions">
        {open && !active && (
          <button
            type="button"
            className="link-button"
            onClick={() => {
              onFocus(false);
              setReplyFocus((value) => value + 1);
            }}
          >
            Antworten
          </button>
        )}
        <span className="composer-spacer" />
        {open ? (
          <button type="button" className="link-button thread-resolve" disabled={busy} onClick={() => void setStatus(true)}>
            Erledigt
          </button>
        ) : (
          <button type="button" className="link-button thread-reopen" disabled={busy} onClick={() => void setStatus(false)}>
            Wieder öffnen
          </button>
        )}
      </div>
    </article>
  );
}
