import { useState } from 'react';
import type { ClaudeState } from '../../shared/api.ts';
import { api, errorText } from '../lib/api.ts';
import { useToast } from '../lib/toast.tsx';
import { Icon } from '../shell/icons.tsx';
import { useSidebar } from '../sidebar/SidebarContext.tsx';
import { useApp } from '../state/app.tsx';
import { plural, reportText } from './format.ts';
import { notificationsSupported, notifyStore, setNotifications } from './notify.ts';
import { panelStore, setScope, unreadCount, useStore, useThreads } from './store.ts';

const CLAUDE_LABEL: Record<ClaudeState, string> = {
  offline: 'Claude hört nicht zu',
  listening: 'Claude hört zu',
  working: 'Claude arbeitet …',
};

const CLAUDE_TITLE: Record<ClaudeState, string> = {
  offline:
    'In der Claude-Sitzung läuft kein „cmu wait“. Nachrichten werden zugestellt, sobald wieder eine Sitzung lauscht. Abhilfe: Claude bitten, „cmu wait“ wieder im Hintergrund zu starten.',
  listening: 'Eine Claude-Session wartet auf Nachrichten.',
  working: 'Claude bearbeitet gerade eine Meldung.',
};

/** Listening state of the Claude session, with the status line while it works. */
export function ClaudeIndicator() {
  const { project } = useApp();
  const claude = project?.claude;
  const state: ClaudeState = claude?.state ?? 'offline';
  const waiting = claude?.pendingTriggers ?? 0;
  const title = [CLAUDE_TITLE[state], waiting ? `${plural(waiting, 'Meldung wartet', 'Meldungen warten')} auf Abholung.` : ''].filter(Boolean).join(' ');
  return (
    <div className={`claude-state claude-${state}`} title={title} data-testid="claude-state" data-state={state}>
      <span className="claude-dot" aria-hidden="true" />
      <span className="claude-label">{CLAUDE_LABEL[state]}</span>
      {claude?.statusLine && state === 'working' && <span className="claude-status-line">{claude.statusLine}</span>}
      {waiting > 0 && state !== 'working' && <span className="claude-waiting">{plural(waiting, 'Meldung wartet', 'Meldungen warten')}</span>}
    </div>
  );
}

/** "Änderungen an Claude melden": shows what would be reported; quiet when there is nothing. */
export function TriggerButton() {
  const { project, refreshProject } = useApp();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const collected = project?.collectedMessages ?? 0;
  const changed = project?.unreportedDocs ?? 0;
  const something = collected > 0 || changed > 0;
  const parts: string[] = [];
  if (collected) parts.push(plural(collected, 'gesammelte Nachricht', 'gesammelte Nachrichten'));
  if (changed) parts.push(plural(changed, 'geändertes Dokument', 'geänderte Dokumente'));

  const trigger = async () => {
    setBusy(true);
    try {
      const result = await api.trigger();
      if (result.triggerId === null) toast.show('Nichts zu melden – keine neuen Änderungen oder gesammelten Nachrichten.');
      else {
        const text = reportText(result.messages, result.changedDocs);
        toast.show(result.claude.state === 'offline' ? `${text}. Claude hört gerade nicht zu – die Meldung wartet.` : `${text}.`);
      }
      await refreshProject();
    } catch (error) {
      toast.show(`Melden fehlgeschlagen: ${errorText(error)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      className={`button trigger-button${something ? ' button-primary has-content' : ' is-quiet'}`}
      onClick={trigger}
      disabled={busy}
      title={something ? `Meldet an Claude: ${parts.join(', ')}` : 'Nichts zu melden'}
      aria-label="Änderungen an Claude melden"
      data-testid="trigger-button"
    >
      <Icon name="send" size={14} /> <span className="header-label">Änderungen an Claude melden</span>
      {something && (
        <span className="trigger-counts">
          {collected > 0 && (
            <span className="trigger-count" title={plural(collected, 'gesammelte Nachricht', 'gesammelte Nachrichten')}>
              <Icon name="message" size={11} />
              {collected}
            </span>
          )}
          {changed > 0 && (
            <span className="trigger-count" title={plural(changed, 'geändertes Dokument', 'geänderte Dokumente')}>
              <Icon name="file" size={11} />
              {changed}
            </span>
          )}
        </span>
      )}
    </button>
  );
}

/** Opens the project-level conversation in the sidebar. */
export function ProjectChatButton() {
  const { byId } = useThreads();
  const { openTab, open, tab } = useSidebar();
  const { scope } = useStore(panelStore);
  let unread = 0;
  for (const thread of byId.values()) if (thread.docId === null) unread += unreadCount(thread);
  const active = open && tab === 'threads' && scope === 'project';
  return (
    <button
      type="button"
      className={`icon-button project-chat${active ? ' is-active' : ''}`}
      title="Unterhaltung zum Projekt"
      aria-pressed={active}
      onClick={() => {
        setScope('project');
        openTab('threads');
      }}
      data-testid="project-chat"
    >
      <Icon name="message" />
      {unread > 0 && <span className="project-chat-badge">{unread}</span>}
    </button>
  );
}

/** Opt-in toggle for browser notifications about Claude replies in a background tab. */
export function NotifyToggle() {
  const enabled = useStore(notifyStore);
  const toast = useToast();
  if (!notificationsSupported()) return null;
  return (
    <button
      type="button"
      className={`icon-button notify-toggle${enabled ? ' is-on' : ''}`}
      aria-pressed={enabled}
      title={enabled ? 'Benachrichtigungen bei Antworten von Claude: an' : 'Benachrichtigen, wenn Claude antwortet, während der Tab im Hintergrund ist'}
      onClick={async () => {
        const result = await setNotifications(!enabled);
        if (!enabled && !result) toast.show('Der Browser erlaubt keine Benachrichtigungen für diese Seite.', 'error');
      }}
    >
      <Icon name={enabled ? 'bell' : 'bellOff'} />
    </button>
  );
}
