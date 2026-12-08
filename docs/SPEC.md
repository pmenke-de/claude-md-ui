# claude-md-ui — specification

A local web application for working on a project's Markdown documents together with a
Claude Code session. The user edits in a rich-text editor in the browser; Claude edits the
same `.md` files on disk with its normal file tools. Questions, annotations and chat live
in a sidebar next to the document, not in the terminal chat. Nothing triggers Claude
automatically: Claude is woken only when the user sends a message or reports changes.

One server instance serves one project. It is started from a Claude session via the `cmu`
CLI and binds to `127.0.0.1` only.

## 1. Principles

1. **The `.md` file on disk is the source of truth.** Yjs state, history and threads are
   derived/side data in `<project>/.claude-md-ui/` (never committed; the server adds the
   directory to `.git/info/exclude`). The app never runs git commands that change the repo.
2. **Never lose content.** Markdown the editor does not understand is preserved as an
   opaque raw block, never dropped. Formatting may be normalised on the first edit of a
   file (list markers, table alignment, blank lines) — that is accepted.
3. **A file is rewritten only when its content changed semantically** (canonical form
   differs). Opening or viewing a document never touches the file.
4. **No automatic LLM triggers.** Editing in the browser produces no event for Claude.
5. **Claude reads compact text.** Everything Claude consumes comes from `cmu` subcommands
   with terse plain-text output; messages are searchable without loading edit history.
6. UI language German, code/identifiers/comments/CLI output English.

## 2. Stack

- Node ≥ 24, TypeScript, ESM, one npm package (no workspaces).
- Server and CLI run directly from `.ts` sources via Node's built-in type stripping (no
  build step; `erasableSyntaxOnly`, imports with `.ts` extension). Fall back to `tsx` only
  if type stripping proves unworkable — note the reason in `CLAUDE.md`.
- Editor: Tiptap 3 (`@tiptap/core`, `@tiptap/react`, StarterKit, table, task list, link,
  image, code-block-lowlight …) + `@tiptap/markdown` for Markdown conversion.
- Collaboration: Yjs + Hocuspocus 4 (`@hocuspocus/server`, `@hocuspocus/provider`),
  `y-prosemirror` for Y.Doc ↔ ProseMirror.
- Storage: SQLite through `node:sqlite` (FTS5 for message/document search).
- Web: React + Vite, plain CSS with custom properties (light/dark), no UI framework.
  `vite build` → `dist/web`, served by the server. `cmu start` builds if `dist/web` is
  missing.
- Tests: vitest (unit/integration, whole suite well under 30 s), Playwright smoke test
  using the Chromium already in the local Playwright browser cache (pin the matching
  `@playwright/test` version; do not download browsers if avoidable).

Layout:

```
bin/cmu                 CLI launcher (node, runs src/cli/main.ts)
src/shared/             editor schema, markdown conversion, api types — used by server AND web
src/server/             http api, hocuspocus, file store, watcher, db, triggers
src/cli/                thin HTTP client for the server + start/stop
src/web/                React app
test/                   vitest tests (test/shared, test/server), test/e2e (Playwright)
skill/claude-md-ui/     SKILL.md for Claude sessions
docs/                   this spec; later user docs
```

## 3. Markdown core (`src/shared`)

- `extensions.ts`: the single list of Tiptap extensions that defines the document schema
  (headless-safe; node views and UI-only plugins are added by the web app on top).
- `markdown.ts`: `parseMarkdown(md) → PM JSON`, `serializeMarkdown(json) → md`,
  `canonicalize(md) = serialize(parse(md))`.
- Supported constructs: headings, paragraphs, bold/italic/strike/inline code, links
  (incl. relative links and `#anchors`), images, blockquotes, bullet/ordered/nested
  lists, GFM task lists, GFM tables (with inline formatting in cells), fenced code blocks
  with language, horizontal rules, hard breaks.
- Preserved opaquely (rendered as an editable raw block, round-trips byte-identical in its
  body): YAML front matter, raw HTML blocks/inline HTML, footnotes, and anything else the
  parser cannot map. Obsidian wiki links `[[x]]` and callouts `> [!note]` must survive.
- Guarantees (tested against synthetic fixtures and, if present, external corpora given
  via `CMU_CORPUS_DIRS`, e.g. `~/notes:~/projects/foo/docs`;
  external documents are never copied into this repo):
  - idempotence: `canonicalize(canonicalize(md)) === canonicalize(md)`;
  - no content loss: the visible text of `md` and `canonicalize(md)` is equal after
    whitespace normalisation; link targets, code block bodies and table cell texts are
    equal.
- `ydoc.ts`: `markdownToYDoc`, `yDocToMarkdown`, and
  `applyMarkdownToYDoc(ydoc, md)` which updates an existing Y.Doc to the new content with
  a **minimal diff** (`updateYFragment` from y-prosemirror or equivalent), so cursors and
  comment anchors in untouched regions stay valid.
- `merge.ts`: `mergeMarkdown(base, ours, theirs)` — three-way merge on canonical
  Markdown (line-based diff3). On conflict keep both sides, `theirs` (the external
  writer) after `ours`, no conflict markers in the file; return `{ merged, conflicts }`.
- `anchors.ts`: text-quote anchors: find a quote (+ optional prefix/suffix) in a PM doc →
  positions; heading path for a position; GitHub-compatible heading slugs.
- `blockdiff.ts`: compare two PM docs at top-level-block granularity (LCS over block
  equality) → changed/added block indices in the new doc and removed blocks with their
  position; plus a text diff helper (jsdiff) for unified/word diffs of canonical Markdown.

## 4. Server

### 4.1 Project, files

- `cmu start [--project <dir>] [--docs <relative dir>] [--port <n>]`: project defaults to
  cwd, docs root defaults to `docs` (created if missing). Config is remembered in
  `.claude-md-ui/config.json`. Default port is derived from the project path
  (4700 + hash mod 200), next free port if taken. The server detaches, writes
  `.claude-md-ui/server.json` `{pid, port, url, startedAt}` and logs to
  `.claude-md-ui/server.log`. `start` is idempotent and prints the URL.
- Documents are the `.md` files below the docs root (recursive; skip dot-directories,
  `node_modules`, `target`, `dist`). Non-Markdown files below the root (images) are served
  read-only at `/files/<path>` so relative image links render.
- Create, rename/move (incl. into new sub-directories) and delete from the UI. Delete
  moves the file to `.claude-md-ui/trash/<timestamp>-<name>` and is restorable.
- Every path coming from a client is resolved and rejected if it leaves the docs root.

### 4.2 Collaboration and persistence

- One Y.Doc per document, Hocuspocus document name `doc:<docId>`.
- Load: if a stored Y state exists and its recorded Markdown hash equals the hash of the
  file on disk, use the stored state (anchors stay valid). Otherwise build/patch the Y.Doc
  from the file with `applyMarkdownToYDoc` and treat the difference as an external change.
- Store (debounced ≈ 1 s after the last change, max wait ≈ 5 s): serialise; if the
  canonical Markdown differs from the last known canonical content, write the file
  atomically (temp file + rename), remember its hash, persist the Y state, and record the
  change in the history as authored by `user`.
- External change (file watcher, chokidar): if the file's hash equals the hash the server
  wrote last → ignore. Otherwise:
  1. `theirs` = canonical(file). If equal to the last known canonical content → pure
     formatting change, no revision, nothing else.
  2. If the document is loaded and has unsaved browser edits (`ours` ≠ base), first record
     them as a `user` revision, then `mergeMarkdown(base, ours, theirs)`; else merged =
     theirs.
  3. Apply merged to the Y.Doc (minimal diff) so open browsers update immediately.
  4. Record a revision authored by `claude`. The file is **not** rewritten after an
     external change unless a merge happened (so Claude's next edit does not hit a
     "file changed" guard for no reason).
- Files created/deleted/renamed outside the app are picked up by the watcher (a delete +
  create with identical content within a short window is a rename and keeps doc id,
  history and threads). At start-up all files are scanned and differences to the last
  known content are recorded as `claude` revisions.

### 4.3 History

- `revisions`: `id, doc_id, author ('user'|'claude'), kind ('create'|'edit'|'rename'|
  'delete'|'restore'), created_at, updated_at, content` (full canonical Markdown after the
  change; `rename` stores old/new path), `added`, `removed` (line stats vs. previous
  revision).
- Consecutive `user` edits are coalesced into the open user revision of that document
  until it is closed. It is closed by: a `claude` revision on the document, a trigger
  (see 4.5), or 10 minutes without edits.
- Markers per document: `user_seen_rev` (what the user has acknowledged of Claude's
  changes) and `claude_reported_rev` (what Claude has been told of the user's changes).

### 4.4 Threads and messages

- `threads`: `id, doc_id (null = project-level), status ('open'|'resolved'), anchor JSON
  (null = whole document), created_by, created_at, resolved_at`.
- `anchor`: `{ relStart, relEnd, quote, prefix, suffix, headingPath }` — Yjs relative
  positions (JSON) for exact tracking plus a text quote (≤ 500 chars) with ≈ 40 chars of
  context for re-location and for showing Claude where it is. Anchors are side data;
  nothing is written into the Markdown file. If neither relative positions nor the quote
  can be resolved, the thread is shown as orphaned ("Textstelle nicht mehr vorhanden").
- `messages`: `id, thread_id, author ('user'|'claude'), body (Markdown), created_at,
  trigger_id (null while a user message is only collected), read_at (user has seen a
  Claude message)`. FTS5 index over message bodies.
- A user message is either **sent** (creates a trigger immediately) or **collected**
  (stays pending and is delivered with the next trigger). This allows reviewing a document
  with several annotations and waking Claude once.

### 4.5 Triggers (waking Claude)

- A trigger is created by: sending a message, or the button "Änderungen an Claude melden"
  (also delivers all collected messages). `triggers`: `id, created_at, delivered_at,
  handled_at`.
- The trigger's content is computed when Claude reads it: all user messages bound to
  pending triggers, plus for every document with user revisions after
  `claude_reported_rev` a diff (canonical Markdown at marker → now). Reading the inbox
  sets `delivered_at`, closes open user revisions and advances `claude_reported_rev`.
- `handled_at` is set by `cmu done` or implicitly once Claude has replied to every thread
  contained in the trigger. Between delivered and handled the UI shows "Claude arbeitet …"
  (plus the optional status line set with `cmu status`).
- The server knows whether a Claude session is listening (an open `cmu watch` stream).
  The UI shows this state permanently; sending while nobody listens is allowed, the
  trigger stays pending and is announced as soon as a watcher connects.

### 4.6 HTTP API (JSON, prefix `/api`; types in `src/shared/api.ts`)

Browser:

| Method, path | Purpose |
|---|---|
| `GET /project` | name, docs root, listening state, Claude status line, pending counts |
| `GET /tree` | all documents: id, path, title (first H1), unseen Claude changes, open threads, unread Claude messages |
| `POST /docs` `{path, content?}` | create |
| `PATCH /docs/:id` `{path}` | rename/move |
| `DELETE /docs/:id`, `POST /docs/:id/restore` | trash / restore |
| `GET /docs/:id/markdown[?rev=]` | canonical Markdown (current or of a revision) |
| `GET /docs/:id/revisions`, `GET /revisions?before=&limit=` | history per document / across all |
| `GET /revisions/:id` | revision with content and previous content |
| `POST /docs/:id/seen` `{revId}` | advance `user_seen_rev` |
| `GET /threads?docId=&status=`, `GET /threads/:id` | threads with messages |
| `POST /threads` `{docId, anchor, body, send}` | new thread with first message |
| `POST /threads/:id/messages` `{body, send}` | add message |
| `POST /threads/:id/resolve`, `/reopen`, `/read` | status, mark Claude messages read |
| `PATCH /threads/:id` `{anchor}` | client re-anchors after resolving positions |
| `POST /trigger` | report changes + collected messages to Claude |
| `GET /search?q=` | full-text over documents and messages |
| `GET /activity?before=&limit=` | global stream: revisions and messages interleaved, newest first |
| `GET /events` | SSE for the UI: tree, thread, revision, claude-state changes |
| `WS /collab` | Hocuspocus |

Claude (used by the CLI only): `GET /claude/watch` (SSE; presence + one event per pending
trigger), `GET /claude/inbox`, `POST /claude/reply`, `/claude/ask`, `/claude/resolve`,
`/claude/done`, `/claude/status`, `GET /claude/threads`, `/claude/log`, `/claude/diff`,
`/claude/search`.

Security: bind `127.0.0.1`; reject requests whose `Host` is not `localhost:<port>` /
`127.0.0.1:<port>`; reject state-changing requests and WebSocket upgrades with a foreign
`Origin`. (Messages end up in a Claude session — a web page must not be able to post one.)

## 5. CLI (`cmu`)

All commands find the server through `.claude-md-ui/server.json` (searching upwards from
cwd, or `--project`). Output is terse plain text, no colours, no decoration.

| Command | Effect |
|---|---|
| `cmu start`, `cmu stop`, `cmu url` | lifecycle |
| `cmu watch` | long-running; prints **one line per trigger** (`claude-md-ui: trigger #17 — 2 messages, 1 changed document. Run: cmu inbox`), pending ones immediately on connect. For the Monitor tool. `cmu wait` = same, exits after the first line (for `run_in_background`). |
| `cmu inbox` | prints all undelivered trigger content (messages with file, heading path, quote with context, line number in the file; changed documents with `+a −b` and the diff inline if ≤ 60 lines, else the `cmu diff` command) and marks it delivered |
| `cmu reply <thread> [-m text \| stdin] [--resolve]` | Claude's answer in a thread |
| `cmu ask <file> [--quote text] -m text` | Claude opens a thread (anchored at the quote; fails with candidates if the quote is not found or ambiguous) |
| `cmu resolve <thread>`, `cmu done [trigger]`, `cmu status [-m text]` | bookkeeping |
| `cmu threads [--open] [--file f]`, `cmu thread <id>` | read threads |
| `cmu search <query>` | messages (and documents) full-text, one hit per line with ids |
| `cmu log [--file f] [--limit n]`, `cmu diff <rev>` / `cmu diff <file> --unreported` | edit history on demand |

## 6. Web UI

Three columns: document tree (left), editor (centre), sidebar (right); both side columns
collapsible. Header shows project name, Claude state ("hört zu" / "hört nicht zu" /
"arbeitet …" + status line), count of collected messages and the button
"Änderungen an Claude melden".

- **Tree**: nested folders; new document/folder, rename, move, delete, restore from trash;
  badges for unseen Claude changes, unread Claude messages and open threads.
- **Editor**: rich text, directly editable (no separate preview). Toolbar + bubble menu +
  Markdown input rules. Task-list checkboxes clickable. Tables editable. Code blocks with
  syntax highlighting. Raw blocks (front matter, HTML) editable as text.
- **Links**: relative links to other documents/headings navigate inside the app
  (history/back works, URL reflects document and heading). Hovering a link shows a preview
  card of the target section; external links open in a new tab. Link dialog and `[[`
  autocompletion search documents and headings and insert a normal Markdown link.
- **Selection → Claude**: selecting text shows "Frage / Anmerkung" in the bubble menu;
  it opens a composer in the sidebar with the quote; buttons "Senden" (wakes Claude) and
  "Sammeln" (delivered later). Anchored threads are highlighted in the text; clicking a
  highlight focuses the thread, clicking a thread scrolls to the text.
- **Sidebar tabs**: Threads (this document; open/resolved filter; a composer for messages
  about the whole document), Verlauf (revisions of this document), Gliederung (outline).
- **Seeing Claude's changes**: blocks changed by Claude since `user_seen_rev` are marked
  in the editor (gutter bar + subtle background; removed blocks as a marker with the old
  text on hover), with next/previous navigation and "Als gesehen markieren". Updates
  arrive live while the document is open.
- **Verlauf / Aktivität**: per document and a global activity page across all documents:
  revision list (author, time, file, +/−), diff view of a revision against its
  predecessor (word-level highlighting), "Im Dokument zeigen" jumps to the first changed
  block. Messages appear in the global activity stream, too.
- **Search** across documents and messages.
- Design: calm, document-centric, good typography, light and dark via
  `prefers-color-scheme`. Not a corporate design, not Windows 2000 either.

## 7. Skill

`skill/claude-md-ui/SKILL.md` tells a Claude session how to work with the app: start it,
give the user the URL, keep `cmu watch` running under the Monitor tool, on a wake-up run
`cmu inbox`, answer in the thread (`cmu reply`), make requested changes directly in the
file, put its own open questions into the document as threads (`cmu ask`) instead of the
terminal, and keep terminal output to one line per handled trigger.

## 8. Tests and budget

- `npm test`: vitest, everything in-process with temp directories, < 30 s total.
- `npm run e2e`: one Playwright spec covering the core loop (open document, type, file on
  disk changes; change file on disk, editor updates; create thread on a selection and send,
  `cmu inbox` shows it; reply via CLI appears in the sidebar; history shows both authors).
- `npm run check`: `tsc --noEmit` + eslint (unused imports/variables are errors).
- Run the fast suite per work package, not per edit.
