// HTTP contract between server, web app and CLI. Types only.
// All timestamps are ISO-8601 strings (UTC). All paths are relative to the docs root,
// with forward slashes.

export type Author = 'user' | 'claude';

// ---------- project ----------

export type ClaudeState = 'offline' | 'listening' | 'working';

export interface ClaudeStatus {
  /** offline: no `cmu watch` connected; working: a trigger is delivered but not handled. */
  state: ClaudeState;
  /** Optional free-text line set by `cmu status -m`. */
  statusLine: string | null;
  /** Triggers created but not yet read by Claude. */
  pendingTriggers: number;
}

export interface ProjectInfo {
  name: string;
  projectDir: string;
  docsRoot: string;
  claude: ClaudeStatus;
  /** User messages collected but not yet sent. */
  collectedMessages: number;
  /** Documents with user changes Claude has not been told about. */
  unreportedDocs: number;
  /**
   * The docs root is on a case-insensitive file system (macOS, Windows defaults): `Foo.md` and
   * `foo.md` name the same file, so links resolve regardless of case.
   */
  caseInsensitive?: boolean;
}

// ---------- documents ----------

export interface DocInfo {
  id: number;
  path: string;
  /** Text of the first H1, or null. */
  title: string | null;
  updatedAt: string;
  /** Latest revision id, null if the document has no recorded revision yet. */
  headRev: number | null;
  /** Revision the user has acknowledged; Claude changes after it are "unseen". */
  userSeenRev: number | null;
  unseenClaudeChanges: boolean;
  /** Open threads, plus resolved ones that still have unread Claude messages. */
  openThreads: number;
  unreadClaudeMessages: number;
  /** Set while the file cannot be read or parsed (permissions, size or nesting limits); it cannot be opened then. */
  error?: string;
}

export interface TrashedDoc {
  id: number;
  path: string;
  deletedAt: string;
}

export interface TreeResponse {
  docs: DocInfo[];
  /** Directories below the docs root, including empty ones. */
  dirs: string[];
  trash: TrashedDoc[];
}

export interface CreateDocRequest {
  path: string;
  content?: string;
}

export interface RenameDocRequest {
  path: string;
}

/**
 * Response of PATCH /docs/:id: the renamed document, plus the documents whose relative links
 * or image sources were rewritten to follow the move (each got one `edit` revision by the
 * author of the rename; may include the moved document itself). Empty when none.
 */
export interface RenameDocResponse extends DocInfo {
  relinked?: DocInfo[];
  /** Documents whose links could not be checked (file unreadable or unparseable); their links were left as they are. */
  relinkSkipped?: RelinkSkipped[];
  /** Links that pointed at a missing file before the rename and now reach the renamed file. */
  capturedLinks?: CapturedLink[];
}

/** A document skipped by link rewriting after a rename, with the reason (also in {@link DocInfo.error}). */
export interface RelinkSkipped {
  path: string;
  reason: string;
}

/**
 * A link (or image source) in document `path`, written as `href`, that did not resolve before a
 * rename and resolves to the renamed file (or into the renamed folder) now.
 */
export interface CapturedLink {
  path: string;
  href: string;
}

/** POST /dirs: creates an empty folder (409 `conflict` if it exists). Response: {@link DirResponse}. */
export interface CreateDirRequest {
  path: string;
}

/**
 * PATCH /dirs: renames/moves a folder with every document below it. Document ids, history
 * and threads are kept (one `rename` revision per document). Response: {@link RenameDirResponse}.
 */
export interface RenameDirRequest {
  from: string;
  to: string;
}

/** DELETE /dirs: removes an empty folder (409 `conflict` if it is not empty). Response: {@link DirResponse}. */
export interface DeleteDirRequest {
  path: string;
}

export interface DirResponse {
  path: string;
}

export interface RenameDirResponse {
  from: string;
  to: string;
  /** The moved documents with their new paths. */
  docs: DocInfo[];
  /** Documents whose relative links/images were rewritten (see {@link RenameDocResponse}). */
  relinked?: DocInfo[];
  relinkSkipped?: RelinkSkipped[];
  capturedLinks?: CapturedLink[];
}

/**
 * POST /docs/:id/revert: sets the document to the content of revision `revId` (of the same
 * document), recorded as a `user` revision of kind `revert` (`revertedTo` = `revId`). Response: the resulting head {@link RevisionInfo}
 * (the current head if the content was already equal).
 */
export interface RevertRequest {
  revId: number;
}

export interface MarkdownResponse {
  docId: number;
  rev: number | null;
  markdown: string;
}

// ---------- history ----------

/**
 * `baseline`: the content of a file when the app first saw it (first scan of an existing
 * docs folder). Not a change by anyone; never "unseen", never reported to Claude. Its
 * author is meaningless.
 * `revert`: the user restored the content of an earlier revision (`RevisionInfo.revertedTo`).
 */
export type RevisionKind = 'create' | 'edit' | 'rename' | 'delete' | 'restore' | 'baseline' | 'revert';

export interface RevisionInfo {
  id: number;
  docId: number;
  /** Path of the document at the time of the response (not at the time of the revision). */
  path: string;
  author: Author;
  kind: RevisionKind;
  createdAt: string;
  updatedAt: string;
  added: number;
  removed: number;
  /** Only for kind 'rename'. */
  fromPath?: string;
  toPath?: string;
  /** Only for kind 'revert': id of the revision whose content was restored. */
  revertedTo?: number;
  /**
   * Only on a `claude` revision whose external change was merged with unsaved browser edits and
   * overlapped with them: the number of places where both versions were kept one after the other.
   */
  conflicts?: number;
}

export interface RevisionDetail extends RevisionInfo {
  /** Canonical Markdown after this revision. */
  content: string;
  /** Canonical Markdown before this revision ('' for the first one). */
  previousContent: string;
  previousRev: number | null;
}

export interface RevisionListResponse {
  revisions: RevisionInfo[];
  /** Pass as `before` to get the next page; null when exhausted. */
  nextBefore: number | null;
}

export interface SeenRequest {
  revId: number;
}

// ---------- threads ----------

/** JSON form of a Yjs RelativePosition (`Y.relativePositionToJSON`). */
export type RelPosJson = Record<string, unknown>;

export interface Anchor {
  relStart: RelPosJson | null;
  relEnd: RelPosJson | null;
  /** Selected text, at most 500 characters. */
  quote: string;
  /** Up to ~40 characters of text before / after the quote. */
  prefix: string;
  suffix: string;
  /** Texts of the headings above the anchor, outermost first. */
  headingPath: string[];
}

export type ThreadStatus = 'open' | 'resolved';

export interface Message {
  id: number;
  threadId: number;
  author: Author;
  /** Markdown. */
  body: string;
  createdAt: string;
  /** User messages: true while only collected (not yet sent to Claude). */
  collected: boolean;
  /** Claude messages: true until the user has read them. */
  unread: boolean;
}

export interface Thread {
  id: number;
  /** null = project-level thread. */
  docId: number | null;
  path: string | null;
  status: ThreadStatus;
  /** null = about the whole document. */
  anchor: Anchor | null;
  createdBy: Author;
  createdAt: string;
  resolvedAt: string | null;
  messages: Message[];
  /**
   * Only on Claude endpoints (`/claude/threads`, `/claude/threads/:id`): the anchor located in
   * the current document as one line, `…prefix[quote]suffix…` (context limited to the
   * enclosing block(s); `…` only where text was cut). Null for unanchored threads.
   */
  context?: string | null;
  /**
   * Only on Claude endpoints: true when the anchor can no longer be located in the current
   * document (`context` then shows the stored quote).
   */
  orphaned?: boolean;
}

export interface ThreadListResponse {
  threads: Thread[];
}

export interface CreateThreadRequest {
  docId: number | null;
  anchor: Anchor | null;
  body: string;
  /** true: wake Claude now; false: collect for the next trigger. */
  send: boolean;
}

export interface AddMessageRequest {
  body: string;
  send: boolean;
}

export interface UpdateThreadRequest {
  anchor: Anchor;
}

// ---------- triggers ----------

export interface TriggerResponse {
  /** null if there was nothing to report. */
  triggerId: number | null;
  messages: number;
  changedDocs: number;
  claude: ClaudeStatus;
}

// ---------- search ----------

/**
 * `snippet` is plain text (Markdown syntax, list/task markers, table pipes and heading hashes
 * removed; table cells joined with ` · `). `matches`: character ranges `[start, end)` of the
 * matched query terms within `snippet`.
 */
export type SearchHit =
  | {
      type: 'doc';
      docId: number;
      path: string;
      title: string | null;
      snippet: string;
      /** 1-based line of the hit in the file. */
      line: number;
      /** Texts of the headings above the hit, outermost first. */
      heading: string[];
      matches?: [number, number][];
    }
  | {
      type: 'message';
      threadId: number;
      messageId: number;
      docId: number | null;
      path: string | null;
      author: Author;
      snippet: string;
      createdAt: string;
      matches?: [number, number][];
    };

export interface SearchResponse {
  hits: SearchHit[];
}

// ---------- activity (global stream: revisions and messages interleaved, newest first) ----------

export type ActivityItem =
  | { type: 'revision'; at: string; revision: RevisionInfo }
  | { type: 'message'; at: string; message: Message; threadId: number; docId: number | null; path: string | null; quote: string | null };

export interface ActivityResponse {
  items: ActivityItem[];
  /**
   * Opaque cursor to pass as `before` for the next page; null when exhausted. (`before` also
   * accepts a plain ISO timestamp: items strictly older than it.)
   */
  nextBefore: string | null;
}

// ---------- server-sent events for the browser (GET /api/events) ----------

export type UiEvent =
  | { type: 'tree' }
  | { type: 'project'; project: ProjectInfo }
  | { type: 'thread'; thread: Thread }
  | { type: 'thread-deleted'; threadId: number }
  | { type: 'revision'; revision: RevisionInfo };

// ---------- errors ----------

export interface ApiError {
  error: string;
  /** Machine-readable code, e.g. 'not-found', 'conflict', 'invalid-path'. */
  code: string;
  /** `quote-not-found` / `quote-ambiguous` (POST /claude/ask): contexts `prefix[quote]suffix`, at most 5. */
  candidates?: string[];
}

// ---------- Claude side (CLI) ----------

export interface InboxMessage {
  threadId: number;
  messageId: number;
  path: string | null;
  headingPath: string[];
  quote: string | null;
  /** prefix + [quote] + suffix as one line, null for unanchored threads. */
  context: string | null;
  /** 1-based line of the quote in the file, null if not locatable. */
  line: number | null;
  /** True when the quote can no longer be found in the current document. */
  orphaned?: boolean;
  /** True if this is the first message of a new thread. */
  newThread: boolean;
  body: string;
  createdAt: string;
  /** Number of messages in the thread before this one. */
  earlierMessages: number;
  /** The message just before this one in the thread (null for the first message). */
  previous: { author: Author; body: string; createdAt: string } | null;
}

export interface InboxChangedDoc {
  docId: number;
  path: string;
  added: number;
  removed: number;
  /**
   * Diff of canonical Markdown, from what Claude last knew to now: unified diff, except that
   * changed lines longer than ~200 characters appear as compact word-level lines
   * (`~ …context [-old-]{+new+} context…`), see `compactDiff`.
   */
  diff: string;
  /** The document did not exist when Claude was last told about it (created by the user). */
  created?: boolean;
  /** The user moved the document to the trash. */
  deleted?: boolean;
  /** The user renamed/moved the document; its path when Claude was last told about it. */
  fromPath?: string;
}

export interface InboxResponse {
  triggerIds: number[];
  messages: InboxMessage[];
  changedDocs: InboxChangedDoc[];
  /**
   * Claude revisions with merge conflicts (see {@link RevisionInfo.conflicts}) not yet reported
   * in an inbox; each is reported once.
   */
  mergeConflicts?: { revId: number; path: string; conflicts: number }[];
  /** Empty inbox only: when the last trigger was delivered (to any `cmu inbox`), if ever. */
  lastDeliveredAt?: string;
  /** `?last=1` (the most recently delivered inbox, re-read): when it was delivered. */
  deliveredAt?: string;
}

export interface ClaudeReplyRequest {
  threadId: number;
  body: string;
  resolve?: boolean;
}

export interface ClaudeAskRequest {
  /** null = project-level thread. */
  path: string | null;
  quote?: string;
  body: string;
}

export interface ClaudeStatusRequest {
  statusLine: string | null;
}

export interface ClaudeResolveRequest {
  threadId: number;
}

export interface ClaudeDoneRequest {
  /** Omitted: all delivered, unhandled triggers. */
  triggerId?: number;
}

export interface ClaudeDoneResponse {
  handled: number[];
  claude: ClaudeStatus;
}

/** GET /claude/diff?rev=<id> (revision vs. its predecessor) or ?path=<docs-relative> (unreported changes). */
export interface ClaudeDiffResponse {
  path: string;
  fromRev: number | null;
  toRev: number | null;
  added: number;
  removed: number;
  /** Same format as {@link InboxChangedDoc.diff}. */
  diff: string;
}

/** GET /claude/overview (`cmu status` without -m). */
export interface ClaudeOverviewResponse {
  url: string;
  project: ProjectInfo;
  openThreads: number;
  /** Docs-relative paths of documents with user changes Claude has not been told about. */
  unreportedPaths: string[];
}

/** Events on GET /api/claude/watch (SSE). */
export type WatchEvent = { type: 'trigger'; triggerIds: number[]; messages: number; changedDocs: number };

// ---------- uploads (POST /api/uploads?kind=doc&docId=&name= | ?kind=message&name=, raw file as body) ----------

/**
 * `kind=doc`: an image stored next to the document in `<doc folder>/assets/`. Served at
 * `/files/<path>`; `relPath` is the link target relative to the document.
 */
export interface UploadDocResponse {
  /** Docs-root-relative path of the stored file. */
  path: string;
  /** e.g. `assets/screenshot.png`. */
  relPath: string;
  /** Stored file name (sanitised, extension from the sniffed type). */
  name: string;
  mime: string;
  size: number;
}

/**
 * `kind=message`: a thread attachment stored in `.claude-md-ui/attachments/<yyyy-mm>/`. Served
 * read-only at `url` (`/attachments/<yyyy-mm>/<name>`); message bodies link to it.
 */
export interface UploadMessageResponse {
  url: string;
  absPath: string;
  name: string;
  mime: string;
  size: number;
}
