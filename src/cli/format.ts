import type { ClaudeOverviewResponse, InboxResponse, RevisionInfo, SearchHit, Thread, WatchEvent } from '../shared/api.ts';
import { type AttachmentResolver, expandAttachments } from './attachments.ts';

/** Maps a docs-root-relative path to the project-relative path shown to Claude. */
export type PathMapper = (docsRel: string) => string;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Removes ANSI escape sequences and other C0/C1 control characters (newline and tab are kept)
 * from text printed to the terminal: message bodies, quotes and paths come from the browser
 * and from files.
 */
export function terminalSafe(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b[\]PX^_][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b[ -/]*[0-~]?/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
  );
}

/** An empty inbox right after a delivery: another `cmu inbox` (e.g. a second `cmu wait`) read it. */
export const RECENT_DELIVERY_MS = 10_000;

export function triggerLine(event: WatchEvent): string {
  const parts: string[] = [];
  if (event.messages) parts.push(plural(event.messages, 'message'));
  if (event.changedDocs) parts.push(plural(event.changedDocs, 'changed document'));
  const ids = event.triggerIds.map((id) => `#${id}`).join(', ');
  return `claude-md-ui: trigger ${ids} — ${parts.join(', ') || 'nothing new'}. Run: cmu inbox`;
}

/** Body lines after the first are indented under the `author:` label. */
function indentBody(body: string, indent: string): string {
  return body.trim().split('\n').join(`\n${indent}`);
}

/** Hunks of a unified diff without the file header lines. */
export function diffBody(diff: string): string[] {
  return diff
    .split('\n')
    .filter((line) => !/^(Index: |={3,}|--- |\+\+\+ )/.test(line))
    .filter((line, index, all) => !(index === all.length - 1 && line === ''));
}

export const INLINE_DIFF_LIMIT = 60;

const shortTime = (iso: string) => new Date(iso).toLocaleString('sv-SE').slice(0, 16);

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export function formatInbox(inbox: InboxResponse, mapPath: PathMapper, attachments?: AttachmentResolver, now = Date.now()): string {
  if (!inbox.triggerIds.length) {
    const recent = inbox.lastDeliveredAt !== undefined && now - Date.parse(inbox.lastDeliveredAt) < RECENT_DELIVERY_MS;
    return recent ? 'inbox empty (already read by another cmu inbox)' : 'inbox empty';
  }
  const out: string[] = [];
  if (inbox.deliveredAt) out.push(`(again: the inbox delivered at ${inbox.deliveredAt})`);
  for (const note of inbox.mergeConflicts ?? []) {
    out.push(
      `note: your change to ${mapPath(note.path)} overlapped with unsaved edits by the user in ${plural(note.conflicts, 'place')}; both versions were kept one after the other — check the document`,
    );
  }
  out.push(`trigger ${inbox.triggerIds.map((id) => `#${id}`).join(', ')}`);
  const threadOrder: number[] = [];
  const byThread = new Map<number, InboxResponse['messages']>();
  for (const message of inbox.messages) {
    if (!byThread.has(message.threadId)) {
      byThread.set(message.threadId, []);
      threadOrder.push(message.threadId);
    }
    byThread.get(message.threadId)!.push(message);
  }
  for (const threadId of threadOrder) {
    const messages = byThread.get(threadId)!;
    const first = messages[0];
    let location: string;
    if (first.path === null) location = '(project)';
    else if (first.quote === null) location = `(whole document) ${mapPath(first.path)}`;
    else {
      location = `${mapPath(first.path)}${first.line ? `:${first.line}` : ''}`;
      if (first.headingPath.length) location += ` › ${first.headingPath.join(' › ')}`;
    }
    out.push(`[thread ${threadId}${messages.some((message) => message.newThread) ? ', new' : ''}] ${location}`);
    if (first.quote !== null) {
      out.push(`  quote: ${first.context ?? first.quote}${first.orphaned ? ' (text gone)' : ''}`);
    }
    for (const message of messages) {
      const previous = message.previous;
      const previousShown = messages.some((other) => other.createdAt === previous?.createdAt && other.body === previous.body);
      if (previous && !previousShown) {
        const earlier = message.earlierMessages > 1 ? `, ${plural(message.earlierMessages, 'earlier message')}` : '';
        const shown = expandAttachments(previous.body, attachments);
        out.push(`  previous (${previous.author}${earlier}): ${clip(shown.text, 200)}`, ...shown.lines.map((line) => `    ${line}`));
      }
      const body = expandAttachments(message.body, attachments);
      out.push(`  user: ${indentBody(body.text, '    ')}`, ...body.lines.map((line) => `    ${line}`));
    }
  }
  for (const doc of inbox.changedDocs) {
    const label = doc.deleted ? 'deleted by user' : doc.created ? 'created by user' : 'changed by user';
    const moved = doc.fromPath ? ` (moved from ${mapPath(doc.fromPath)})` : '';
    out.push(`${label}: ${mapPath(doc.path)}${moved} +${doc.added} −${doc.removed}`);
    const body = diffBody(doc.diff);
    if (!body.length || doc.deleted) continue;
    if (body.length <= INLINE_DIFF_LIMIT) out.push(...body.map((line) => `    ${line}`));
    else out.push(`    (${body.length} diff lines) run: cmu diff ${mapPath(doc.path)} --unreported`);
  }
  out.push(
    inbox.messages.length ? 'reply: cmu reply <thread> -m "…"   |   done without reply: cmu done' : 'when finished: cmu done',
  );
  return terminalSafe(out.join('\n'));
}


function threadLocation(thread: Thread, mapPath: PathMapper): string {
  if (thread.path === null) return '(project)';
  let location = mapPath(thread.path);
  if (thread.anchor?.headingPath.length) location += ` › ${thread.anchor.headingPath.join(' › ')}`;
  if (!thread.anchor) location = `(whole document) ${location}`;
  return location;
}

export function formatThreadList(threads: Thread[], mapPath: PathMapper, attachments?: AttachmentResolver): string {
  if (!threads.length) return 'no threads';
  return threads
    .map((thread) => {
      const last = thread.messages[thread.messages.length - 1];
      const quote = thread.anchor ? ` "${clip(thread.anchor.quote, 60)}"${thread.orphaned ? ' (text gone)' : ''}` : '';
      return terminalSafe(
        `[thread ${thread.id}, ${thread.status}] ${threadLocation(thread, mapPath)}${quote} — ${plural(thread.messages.length, 'message')}${last ? `, last by ${last.author}: ${clip(expandAttachments(last.body, attachments).text, 60)}` : ''}`,
      );
    })
    .join('\n');
}

export function formatThread(thread: Thread, mapPath: PathMapper, attachments?: AttachmentResolver): string {
  const out = [`[thread ${thread.id}, ${thread.status}, started by ${thread.createdBy}] ${threadLocation(thread, mapPath)}`];
  if (thread.anchor) {
    const { prefix, quote, suffix } = thread.anchor;
    out.push(`  quote: ${thread.context ?? `…${prefix}[${quote}]${suffix}…`.replace(/\s+/g, ' ')}${thread.orphaned ? ' (text gone)' : ''}`);
  }
  for (const message of thread.messages) {
    const note = message.collected ? ' (collected, not sent yet)' : '';
    const body = expandAttachments(message.body, attachments);
    out.push(`  ${message.author} ${shortTime(message.createdAt)}${note}: ${indentBody(body.text, '    ')}`, ...body.lines.map((line) => `    ${line}`));
  }
  return terminalSafe(out.join('\n'));
}

export function formatSearch(hits: SearchHit[], mapPath: PathMapper): string {
  if (!hits.length) return 'no hits';
  return terminalSafe(hits
    .map((hit) =>
      hit.type === 'doc'
        ? `doc  ${mapPath(hit.path)}:${hit.line}  ${clip(hit.snippet, 120)}`
        : `msg  thread ${hit.threadId} #${hit.messageId}${hit.path ? ` (${mapPath(hit.path)})` : ' (project)'} ${hit.author}: ${clip(hit.snippet, 120)}`,
    )
    .join('\n'));
}

export function formatLog(revisions: RevisionInfo[], mapPath: PathMapper): string {
  if (!revisions.length) return 'no revisions';
  return terminalSafe(revisions
    .map((rev) => {
      let what = rev.kind === 'rename' && rev.fromPath && rev.toPath ? `${mapPath(rev.fromPath)} → ${mapPath(rev.toPath)}` : mapPath(rev.path);
      if (rev.kind === 'revert' && rev.revertedTo !== undefined) what += ` (to rev ${rev.revertedTo})`;
      const author = rev.kind === 'baseline' ? '-' : rev.author;
      const conflicts = rev.conflicts ? `  (${plural(rev.conflicts, 'merge conflict')}: both versions kept)` : '';
      return `rev ${rev.id}  ${shortTime(rev.updatedAt)}  ${author.padEnd(6)}  ${rev.kind.padEnd(8)}  ${what}  +${rev.added} −${rev.removed}${conflicts}`;
    })
    .join('\n'));
}

export function formatOverview(overview: ClaudeOverviewResponse, mapPath: PathMapper): string {
  const { project } = overview;
  const claude = project.claude;
  const unreported = overview.unreportedPaths.map(mapPath);
  return [
    `url: ${overview.url}`,
    `claude: ${claude.state}${claude.statusLine ? ` (${claude.statusLine})` : ''}`,
    `pending triggers: ${claude.pendingTriggers}`,
    `collected messages: ${project.collectedMessages}`,
    `open threads: ${overview.openThreads}`,
    `unreported user changes: ${unreported.length ? unreported.join(', ') : 'none'}`,
  ].join('\n');
}
