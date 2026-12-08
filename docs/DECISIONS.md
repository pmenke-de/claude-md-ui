# Decisions and deviations from the spec

Short entries: what was decided and why.

## D1 — Markdown conversion via mdast (micromark / mdast-util-to-markdown), not `@tiptap/markdown`

Spec §2/§3 names `@tiptap/markdown`. Evaluated on a synthetic sample covering the §3
constructs (`@tiptap/markdown` 3.35.2, marked-based), it failed in ways that
change content or meaning, not just formatting:

- YAML front matter became a horizontal rule plus a `## title:` heading;
- a fenced code block containing ```` ``` ```` was written with a too-short fence (breaks the document);
- sibling task items in a nested list were re-nested one level deeper;
- raw HTML (block and inline) and `<` in text were entity-escaped (`&lt;div&gt;`);
- `[[wiki links]]`, `[!note]` and footnotes got escaped brackets (`\[\[…\]\]`);
- `snake_case` became `snake\_case`; the output was not idempotent;
- its HTML path uses `generateJSON`, which needs a DOM (not usable headless in Node).

`src/shared/markdown.ts` therefore parses with `mdast-util-from-markdown` (micromark +
GFM + front matter) and maps mdast ↔ ProseMirror JSON itself; serialisation goes through
`mdast-util-to-markdown` with custom handlers. Public functions are as specified
(`parseMarkdown`, `serializeMarkdown`, `canonicalize`). `@tiptap/markdown` is not a
dependency. All of it is DOM-free and bundles for the browser.

## D2 — Escaping is verified per block, not guessed

`mdast-util-to-markdown` escapes conservatively (`snake\_case`, `\[x]`, `a \* b`), which
would turn every first edit into a noisy diff. The serialiser renders each top-level block
three times (aggressive: no optional backslash escapes; heuristic; conservative) and keeps
the least-escaped variant whose re-parse equals the re-parse of the conservative one
(link reference definitions of the document are included as context). Correctness thus
rests on the reference serialiser; minimality on verification.

## D3 — Opaque content

- `rawBlock` (block node, text content = Markdown source, attr `kind`: `frontmatter`,
  `html`, `footnote`, `definition`, `other`): front matter, HTML blocks, footnote and link
  reference definitions, anything unmapped. Serialised verbatim (re-indented inside
  containers).
- `rawInline` (inline atom, attrs `source`, `kind`: `html`, `wikilink`, `callout`,
  `footnote`, `reference`, `other`): inline HTML, `[[wiki links]]`/`![[embeds]]`, the
  `[!type]` marker of callouts, footnote references, reference links/images.
  Callouts stay normal blockquotes, so their body is editable rich text.
- Obsidian `[[target|alias]]` inside table rows contains an unescaped `|`; the parser
  protects it so the cell is not split (Obsidian semantics, GitHub would split it).

## D4 — Schema details beyond StarterKit defaults (`src/shared/extensions.ts`)

- `bulletList`/`orderedList` accept `taskItem` as well as `listItem`, so Markdown lists that
  mix plain and task items survive unchanged; a list consisting only of tasks is a
  `taskList`. Lists carry `spread` (loose/tight); table cells carry `align`; code blocks
  carry `meta` (info string after the language).
- `code` mark only excludes itself (Tiptap default excludes all marks), so
  ``[`code`](link)`` and `**`code`**` keep their link/bold.
- `image` is inline (Markdown images are inline). Underline is disabled (no Markdown form).
- Table cell content: several paragraphs/hard breaks in a cell are written as `<br>`.

## D5 — Accepted normalisations on first write

Setext → ATX headings, `*`/`+` bullets → `-` (`*` for an adjacent list), `_em_` →
`*em*`, `__strong__` → `**strong**`, indented code → fenced, `~~~` → ```` ``` ````,
two-space hard break → `\`, `<https://x>` → bare URL, table delimiter row → `|---|:---:|`
without cell padding (`tablePipeAlign: false`, keeps line diffs and merges local), short
table rows padded with empty cells, lazy continuation lines indented, blank line between
link definitions, order of nested marks. Corpus check (460 files): 321 files
are already canonical; the others change 155 lines in total, mostly table delimiter rows.

## D6 — Known limitation: autolink literals

Plain text that GFM recognises as an autolink literal (`https://…`, `www.…`, e-mail
addresses) becomes a link after a round trip even when the editor had no link mark on it;
no backslash escape prevents GFM from linking it. The text itself is unchanged.

## D7 — Tooling

- Node 24 type stripping works for `src/**/*.ts` and for vitest; no `tsx`.
- TypeScript is held at 6.0.x because `typescript-eslint` 8.75 supports `<6.1`.
- `@playwright/test` pinned to 1.64.1 (Chromium revision 1248, already cached).

## D8 — Loading a Y.Doc: always reconcile instead of comparing a stored hash

Spec §4.2 loads the stored Y state only if its recorded Markdown hash matches the file. The
server instead first brings the database in line with the file (an external change is recorded
as a `claude` revision as usual), then applies the stored Y state and patches it to the known
content with `applyMarkdownToYDoc` (a no-op when nothing changed). Result is the same, but the
stored state is never thrown away, so anchors survive changes made while the document was
closed. For the same reason an external change to a closed document also patches its stored
Y state.

## D9 — External changes to a loaded document bypass DirectConnection

The merged content is applied directly to the loaded Hocuspocus `Document` in a transaction
with a local origin and `skipStoreHooks` (what `DirectConnection.transact` does internally).
`DirectConnection.disconnect()` would run the store hook synchronously, which deadlocks with
the per-document lock held during the external-change handling. Open browsers still receive
the update at once. `cmu ask` does use `openDirectConnection` (outside the lock) to load a
closed document and compute real relative positions.

## D10 — Claude endpoints require a CLI header; Origin rule details

- `/api/claude/*` (including the GET endpoints, since reading the inbox marks it delivered)
  require the header `X-CMU-Client: cli`. A cross-site page cannot send a custom header
  without a CORS preflight, which the server never grants. Browsers do not always send
  `Origin` on GET, so an Origin check alone would not protect `GET /claude/inbox`.
- State-changing requests and WebSocket upgrades are rejected if `Origin` is present and not
  `http://localhost:<port>` / `http://127.0.0.1:<port>` (plus `:5173` with `CMU_DEV=1`), or if
  `Sec-Fetch-Site: cross-site`. Requests without `Origin` (CLI, tests) are allowed; the Host
  check still applies.
- `/files/*` responses carry `Content-Security-Policy: sandbox`, so an HTML file in the docs
  folder cannot run scripts with the app's origin.

## D11 — Trigger bookkeeping

- Every new trigger binds all collected messages, also when it is created by sending a single
  message.
- A trigger without messages (only "Änderungen melden") is handled implicitly once every
  trigger with messages delivered together with or after it has been answered; otherwise
  `cmu done`. When no trigger is left unhandled the status line is cleared.
- The state is `working` while a delivered trigger is unhandled, even if no watcher is
  connected (Claude may have run `cmu inbox` by hand); else `listening` while a watcher is
  connected or within the grace period (default 20 s) after the last one disconnected.
- When Claude itself changes a document, `claude_reported_rev` moves along unless user changes
  are still unreported; then the next inbox diff also contains Claude's own change.
- `cmu diff <file> --unreported` shows exactly the diff the last inbox read announced for that
  file (kept per document until the next inbox read with content); for a file the last read did
  not announce it shows the changes since Claude was last told.

## D12 — Revision content and deleted documents

All revisions store the full canonical content, including `rename` (plus old/new path),
`delete` and `restore`. A document deleted outside the app is listed in the trash like one
deleted in the UI; restoring it writes the last known content back.

## D13 — Web: node views via a plugin, not by extending shared nodes

The editor uses exactly `createExtensions({ starterKit: { undoRedo: false } })` plus
`Collaboration`. Node views for `codeBlock` (language selector), `rawBlock`, `rawInline`
and `image` (relative `src` → `/files/…`) come from a UI plugin's `nodeViews` prop, so no
shared node is re-declared or replaced. UI-only additions: Placeholder, link status
decorations, Mod-click link following, Markdown paste, `[[` completion (inserts a normal
relative Markdown link), Mod-k link dialog.

## D14 — Web: folders and editor behaviour

- There is no folder endpoint. "Neuer Ordner" creates the folder client-side and
  immediately asks for the first document in it (rename/create into new sub-directories is
  allowed by the API). "Ordner umbenennen" renames every document below it one by one.
- A new document is created with `content: "# <file name>\n"`.
- The editor is mounted only after the Hocuspocus provider reports `synced`, so an empty
  pre-sync document never reaches the Y.Doc.
- StarterKit's `trailingNode` may append an empty paragraph after a final list/table/code
  block on open; it serialises to nothing, so the canonical Markdown is unchanged.
- Pasted plain text is parsed as Markdown; clipboard HTML with structure (or from
  ProseMirror) wins, HTML from code editors (only styled spans) is ignored.

## D15 — Soft line breaks become spaces

A soft line break inside a paragraph or heading is mapped to a single space (spaces/tabs around
it collapse into that one space), also inside inline code (CommonMark renders it as a space).
Hard breaks (`\` or two trailing spaces) stay `hardBreak`; code blocks, raw blocks, front matter
and HTML are untouched. Consequence: the canonical form of a paragraph is one line, so
hard-wrapped files are unwrapped on their first write (accepted normalisation, extends D5).
Exception: in a callout (`> [!note] Title`), the first line break ends the title and is kept.
Raw inline nodes (inline HTML, reference links) keep a line break inside their own source.
Joined lines need no extra escaping (`a 2) b`, `a - b`, `a # b`); the per-block verification of
D2 keeps it correct. Corpus (460 files): all round-trip; 164 files change on
canonicalisation (before: 139).

## D16 — Word-level merge and compact diffs for long lines

- `mergeMarkdown`: a conflict region where base, ours and theirs are one line each (both sides
  edited the same paragraph) is retried as a three-way merge over word/whitespace/punctuation
  tokens; only if that conflicts too are both versions kept. Not for table rows and fences.
- `compactDiff` (`src/shared/blockdiff.ts`) is what Claude reads (`cmu inbox`, `cmu diff`,
  `InboxChangedDoc.diff`, `ClaudeDiffResponse.diff`): a unified diff in which a long changed
  line (> 200 chars) that replaces another line is printed as `~ ` lines, one per changed
  region, with ≈ 40 chars of context cut at word boundaries. Regions closer than 80 chars are
  one line. `unifiedDiff` is unchanged for the web app. `added`/`removed` come from
  `lineStats`, so they still count lines.

## D17 — Revision kind `baseline`

Files found on the very first scan of a project are recorded as `baseline` (author stored as
`claude`, meaningless). Baselines never count as unseen and are never reported to Claude.
Files appearing later (while running or between runs) stay `create` by `claude`. No schema
change (kind is free text), so the schema version stays at 1. `cmu log` shows `-` as author.

## D18 — Folder and revert endpoints

- `POST/PATCH/DELETE /api/dirs` (supersedes the first point of D14): create empty folder,
  rename/move a folder with its documents (one `user` `rename` revision per document, ids,
  threads and open editor connections kept; moving a folder into itself → 400 `invalid-path`),
  delete an empty folder. A folder containing only `.DS_Store` counts as empty.
  `DELETE /api/dirs` also accepts `?path=` instead of a body.
- `POST /api/docs/:id/revert {revId}` applies the (re-canonicalised) revision content like a
  browser edit: unsaved browser edits are stored first, then the Y.Doc is patched with a
  minimal diff, the file written and a `user` `edit` recorded (coalesced with an open user
  revision like any browser edit). Returns the head `RevisionInfo`.

## D19 — Quote context and the CLI

- Anchor prefix/suffix (`quoteAt`) stay within the textblock(s) containing the quote: a quote
  that is a whole block has empty context. `findQuote` still scores prefix/suffix; identical
  whole blocks are then only told apart by the Yjs relative positions.
- Context lines carry `…` only where text was cut (`InboxMessage.context`, `Thread.context` on
  `/claude/threads[/:id]`, `cmu ask` candidates).
- `cmu inbox` prints, for a message whose predecessor in the thread is not part of the same
  inbox, `previous (<author>, N earlier messages): <first 200 chars>`.
- `cmu status` without `-m` prints an overview (`GET /api/claude/overview`); the status line is
  removed with `cmu status --clear`. Without a server, client commands, `cmu url` and
  `cmu stop` fail with `no claude-md-ui server for <project> — run: cmu start`.

## D20 — Web: threads and anchors

- Anchors are built and resolved with `@tiptap/y-tiptap` (the y-prosemirror fork the Tiptap
  `Collaboration` extension uses; its `ySyncPluginKey` holds the binding), not `y-prosemirror`
  directly. The relative-position JSON is the same, so anchors from `cmu ask` resolve unchanged.
- An anchor counts as resolved through its relative positions only if they give a non-empty,
  non-collapsed range; otherwise the quote (with prefix/suffix) is searched. A hit found that way is
  re-anchored once per thread and stale anchor (`PATCH /threads/:id`, ~0.8 s later) and only if the new
  relative positions map back to the same range.
- Highlights are decorations from a plugin registered at runtime (`editor.registerPlugin`) by an
  always-mounted `ThreadsEffects` component, so they also exist while another sidebar tab is shown.
  Clicks are taken from the DOM `click` event (with a collapsed selection): the plugin's
  `handleClick` prop was observed not to fire for clicks on highlights, presumably because an
  earlier plugin's click handler takes them.
- Read state: focusing a thread (click, highlight click, `?thread=<id>`) marks its Claude messages read;
  a reply that arrives in the focused thread while the tab is visible and the Threads tab is open is
  marked read after 2.5 s (the "neu" marker is visible meanwhile). The document title counter counts
  Claude messages that arrived while the tab was hidden and resets when it becomes visible.
- All threads of the project are loaded once and kept current via `thread` events (local projects
  have few threads); the Threads tab filters per scope (Dokument | Projekt | Alle offen).
- Drafts live in `localStorage` (`cmu.draft.<key>`); a pending anchored thread lives in memory per document.

## D21 — Web: folder actions use the folder endpoints

Replaces the first bullet of D14: "Neuer Ordner" creates an empty folder via `POST /api/dirs`,
"Ordner umbenennen / verschieben" uses `PATCH /api/dirs`, "Ordner löschen" `DELETE /api/dirs` (only
empty folders; a 409 is shown as "Der Ordner ist nicht leer"). The client-side folder list is gone.

## D22 — Web: history, change marks, activity, search

- Change marks compare the seen revision (`userSeenRev`, else the oldest revision) with the
  live editor document. Blocks that also differ from Claude's latest revision count as the
  user's own edits since then: shown in a muted blue, not counted, not navigated ("N
  Änderungen von Claude … · M eigene Änderungen"). Edits the user made *before* Claude's
  latest revision are attributed to Claude. Marks appear only while the server reports
  unseen Claude changes. Recomputation is debounced (250 ms); equal leading/trailing blocks
  are matched with ProseMirror `eq` before the LCS of `diffBlocks`, measured 4–14 ms on an
  836-block document (2000 lines) with 1–85 changes.
- A changed pair of blocks of different node types (paragraph → heading) is shown as
  removed + added. Word diffs join changes separated by ≤ 3 non-space characters
  (`1.5 → 2.0` instead of interleaved digits). A changed block is shown merged (removed
  words inline) unless more than 55 % of its characters changed; then old and new stacked.
- URLs: `/d/<path>?rev=<id>` shows a revision against its predecessor in the main area
  (editor stays mounted, hidden), `&compare=current` against the current state;
  `/d/<path>?thread=<id>` (project-level: `/?thread=<id>`) opens a thread — handled by the
  Threads tab. "Im Dokument zeigen" and search hits pass the place to reveal in memory
  (texts of the changed blocks / query + line), not in the URL.
- `baseline` revisions are shown as "Ausgangsstand" without author and without a diff; the
  activity page leaves them out.
- Shortcuts: Cmd/Ctrl+Alt+↓/↑ next/previous change in the document; `n`/`p` and Esc in
  the revision view; ↑/↓/Enter on the search page.

## D23 — Relative links follow renames and moves

- After `PATCH /api/docs/:id`, `PATCH /api/dirs` and renames detected on disk (watcher and
  start-up scan), every document is checked: link-mark hrefs and image srcs are rewritten on the
  parsed document (Markdown → PM JSON → rewrite → serialise), not by regex. A target is followed
  only if it is a relative path (no scheme, not absolute, not anchor-only) and exists at its new
  place; `#fragment`/`?query`, link title, a leading `./`, a trailing `/` and percent-encoding are
  kept. Targets outside the docs root (`../src/x.ts`) are followed too.
- Not rewritten: reference-style links and link definitions (raw blocks/inlines), wiki links,
  inline HTML.
- Per affected document, under its lock: unsaved browser edits are stored first (as `user`), then
  the Y.Doc is patched with a minimal diff, the file written and one `edit` revision recorded by
  the author of the rename (`user` from the UI, `claude` on disk). This revision never coalesces
  with an open user revision and is not left open.
- A folder moved on disk arrives as single-file renames; links between files that moved together
  then point at files that no longer exist at the old place and are left alone (still correct).
- `relinked: DocInfo[]` is always present in both rename responses (empty when nothing changed).

## D24 — Revision kind `revert`; schema version 2

Reverts are recorded as kind `revert` with `revertedTo` (new column `revisions.reverted_to`,
migration 2; D17's "schema version stays at 1" no longer holds). A revert is a revision of its own
and does not coalesce with an open user edit (supersedes "recorded as a `user` edit" in D18).
`cmu log` prints `revert … (to rev N)`.

## D25 — Activity cursor, search snippets

- `/api/activity` orders by (`at`, type, id) descending; `nextBefore` is `<at>|<type>|<id>` of the
  last item. A plain ISO timestamp still means "strictly older"; anything else is 400. The
  revision lists page by id and needed no change (covered by a test).
- Search keeps the FTS index on canonical Markdown (`unicode61 remove_diacritics 2`, last term as
  prefix): it already finds `**Priorität**`, `Prioritat` and `Prior`. Snippets are computed per
  source line of the file (so `line` stays exact): inline syntax, heading hashes, quote, list and
  task markers removed, table cells joined with ` · `, code block lines as written. `heading` is
  the heading path of the top-level block containing the line (a hit in a heading includes that
  heading). `matches` mark every query term as a word prefix. If the terms occur only in syntax
  (e.g. a link target), the line is shown anyway. Message snippets: the plain body on one line,
  cut to ~160 characters around the first match.

## D26 — CLI follow-ups: orphaned quotes, `cmu ask` on fresh files, `cmu doctor`

- `Thread.orphaned` (Claude endpoints) and `InboxMessage.orphaned`: the anchor cannot be located
  in the current document (also when the document is in the trash). `cmu thread`, `cmu threads`
  and `cmu inbox` append `(text gone)` to the quote.
- `cmu ask <file>` makes the server reconcile that file with the disk first (`DocStore.syncFile`:
  a known document is synced under its lock, a new file is registered or completes a rename), so
  a quote Claude has just written is found before the watcher fires. A missing file is a 404
  `<path> does not exist`; the CLI says `… does not exist — write the file first, then ask about
  it`. Non-`.md` paths are rejected with 400.
- `cmu doctor`: node/app version, project, docs root, data dir size, counts (read-only SQLite
  access, works without a running server), web bundle state, server state. The bundle counts as
  stale when any file in `src/web` **or `src/shared`** (both are bundled) is newer than
  `dist/web/index.html`; `cmu start` then rebuilds. `CMU_NO_BUILD=1` skips the build (CLI tests).
- `@tiptap/y-tiptap` is an explicit dependency (`^3.3.2`, the installed version); the lock file
  only lost the package's `peer` flag.

## D27 — Web polish, shortcuts, e2e

- Word diffs in the web (`inlineDiff.ts`) tokenise first (numbers with `.`/`,`/`'` and no-break-space separators, words/identifiers joined by `.-/'`, white space, single characters) and diff the token list with `diffArrays`; a changed token is shown as old struck through followed by new, never interleaved. Plain spaces are not thousand separators (ambiguous: `80 123`).
- Below 1100 px both side columns start collapsed and only one is open at a time (the one opened last, also when opened by a thread/ask request); the tree closes after navigating. Header labels collapse to icons with tooltips below 1100 px, the Claude state always stays.
- `/?thread=<id>` is resolved by `ThreadsEffects` (project thread: scope "Projekt", then `/` opens the last document; document thread: redirect to `/d/<path>?thread=<id>`); `HomePage` does not redirect while the parameter is present.
- Connection loss: a banner under the header while the event stream is down (after 0.8 s); the stream is re-created manually after an HTTP error (proxy answering while the server is down), because `EventSource` does not retry those.
- Shortcuts: Cmd/Ctrl+P and +O quick open (fuzzy on title/path, `#` searches headings of all documents), Cmd/Ctrl+Shift+M asks about the selection, `?` opens the overview.
- e2e (`test/e2e`): global setup builds `dist/web` if stale and starts the server in-process (short timings, ephemeral port, temp project); the spec spawns `bin/cmu` for the Claude side.

## D28 — Identifier references (`src/shared/refs.ts`, `src/web/refs/`)

- Token (`ID_PATTERN`): 1–5 uppercase ASCII letters, optional `-`, digits, optionally one
  lowercase letter or a dotted sub-number (`E5`, `A11`, `DEV-2222`, `P2a`, `F3.1`). Not inside
  a longer word: no letter/digit/`_` or letter+`-` before, no letter/digit/`_` after, and no `-`
  followed by a word (`A4-Format`); `E1-E3`, `E5/E6`, `E1–E3` give two tokens each.
- Definitions: a top-level heading starting with a token followed by end, space or one of
  `: . ) - – —` (section = up to the next heading of the same or a higher level); a table row
  (not the header row) whose first cell is only a token (bold/code allowed, no link); a list
  item or paragraph (not in a table cell) starting with a bold token **plus an explicit
  separator** (`**A3:** …`, `**P2** – …`). A bold token followed only by a space is emphasis of a
  reference, not a definition (`**E5** ist wichtig`).
- References: a token is marked only if it is defined somewhere in the project. Not in code
  blocks, raw blocks, link text, URLs; inline code counts only if it is exactly the token
  (`` `E5` ``). The identifier at its defining position is not a reference. File mentions:
  plain text or inline code ending in `.md` (optional `#fragment`) that resolves relative to the
  document, from the docs root, or by path suffix in either direction (`docs/05-technik.md` →
  `05-technik.md`); among several the one in the same folder, then the shortest path.
- Several definitions: the current document first, then heading definitions, then by path;
  the hover card shows the preferred one and lists the others.
- Index: per document scan (definitions + candidate mentions + links), built from all
  documents through the document cache, scanned in idle callbacks, refreshed per `updatedAt`;
  the open document comes from the editor (debounced 250 ms). Measured: 50 documents
  incl. a 2000-line one, first build 150–160 ms wall time, scanning 5–7 ms in total; the
  2000-line document parses in ~40 ms (one task, during the build) and scans in ~5 ms; no long
  tasks while typing in it. Nothing is written into documents.
- Hover cards (links and references) render through a portal and nest up to two levels (an
  identifier inside a preview); read-only content outside the editor is served by one host in
  its own React root, where a plain click follows the reference; in the editor Cmd/Ctrl+click.

## D29 — Review fixes: marks on inline atoms, load never writes, input limits, conflicts, serialisation cache

- **Marks on inline atoms** (supersedes the implicit "marks on any inline node"): y-prosemirror
  stores marks only on text, so a link or emphasis around an `image` or `rawInline` was lost on
  the first trip through the Y.Doc. The parser never puts marks on atoms; it keeps them as node
  attributes: `linkHref`/`linkTitle` (enclosing link) and `formatting` (`bold italic strike`,
  space-separated). The serialiser treats these attributes as marks, so runs merge as before:
  `[![CI](b.svg)](u)`, `[text ![a](b) more](u)`, `**see [[Other]]**`, `**a <br> b**` serialise
  byte-identically to before. Invariant, tested for fixtures, property/fuzz inputs and the
  corpus: `yDocToMarkdown(markdownToYDoc(md)) === canonicalize(md)`. The web editor renders a
  linked atom inside `<a href>` (node view), so Mod-click and hover cards work; the link dialog,
  toolbar state and link-status decorations still only know link marks, and a link mark the user
  puts on an image in the editor is not stored (Yjs drops it).
- New normalisations (only reached by unusual nesting; the 460 corpus files serialise exactly as
  before): emphasis nested in the same emphasis collapses (`*a *b* c*` → `*a b c*`,
  `****x****` → `**x**`; before, three nested emphases came out as `***x***`, i.e. bold);
  adjacent links to the same target are one link (`[a](u)[b](u)` → `[ab](u)`, also for linked
  images); whitespace opens no emphasis, and a mark opened inside others is nested by the run
  length it can actually have. Together these make crossing/nested emphasis idempotent.
- **Load never writes** (SPEC §1.3, defence in depth): the store path writes the file and
  records a `user` revision only if the loaded Y.Doc received an update from a client since the
  last store (any transaction origin except the server's own external-change origin). Without
  one, a differing serialisation is logged as `round-trip mismatch for <path>` and the file is
  left alone. The same flag decides whether "unsaved browser edits" exist when an external change
  is merged or a document is deleted.
- **Input limits** (`MARKDOWN_LIMITS` in `src/shared/markdown.ts`, checked in one linear pass
  before parsing; `MarkdownLimitError`): 2 MB; 50 levels of block quotes/lists (estimated per
  line from container markers and indentation, fenced code excluded); per run of non-blank lines
  markup characters × tokens ≤ 1e9 — micromark's text resolver is quadratic in that product
  within one paragraph (171 KB of markup-dense prose: 3.3 s), while long prose or data URLs stay
  linear and far below the limit. Serialising never fails on these limits: editor content beyond
  them is written with conservative escaping (the file is then refused on the next load).
- **Unavailable files**: a file that cannot be read (EACCES) or parsed (limits) is logged once
  per reason and marked with `DocInfo.error`; scan, watcher and load continue with the other
  files; opening it in the editor fails in `onLoadDocument` (connection refused). A file that is
  unavailable before it ever became a document is not listed until it can be read. A later
  successful read clears the error.
- **Merge conflicts keep the structure**: adjacent table rows stay in the table (no blank line),
  items of a tight list stay adjacent, a loose list keeps its blank line, inside a block quote
  the separator is `>`; elsewhere a blank line as before.
- **Serialisation cache**: serialised top-level blocks are cached (LRU, ≤ 32 M chars) by the
  definitions context, the block's JSON and its predecessor (plus the lists before it, which
  decide alternating bullets); only changed blocks are rendered. A block is rendered three times
  (D2) only if its conservative form contains a backslash escape, `<` or a link to an
  `http(s):`/`mailto:` target; the verification itself is unchanged. 2000-line document
  (148 KB): serialise 126 ms → 5 ms warm (first call after load ~140 ms), one store cycle after
  an edit 126 ms → 8–16 ms.

## D30 — Small server/CLI items (S3)

- **Merge conflicts are reported.** `revisions.conflicts` (schema version 3, `ALTER TABLE`) holds the
  number of places where an external change overlapped unsaved browser edits and both versions were
  kept; set only on that `claude` revision, exposed as `RevisionInfo.conflicts` (also in the
  `revision` UI event). `cmu log` appends `(N merge conflicts: both versions kept)`; `cmu inbox`
  starts with one `note:` line per such revision (`InboxResponse.mergeConflicts`). Told-once is
  tracked by the meta key `conflicts_told_rev` (highest reported revision id), advanced only by a
  non-peek inbox; notes ride on the next delivered inbox (an empty inbox prints none).
- **Edge whitespace is trimmed on serialisation** for headings, paragraphs and table cells
  (plain text at the very start/end of the inline content, not inside code): the serialiser wrote
  `&#x20;` for it and Markdown ignores it there. Round trip and idempotence unchanged (corpus run).
- **Backlinks** also see links around images/raw inline (`linkHref` attribute, D29).
- **CLI**: `cmu open <file>[#heading]` (slug via `headingSlug`, fails if not a document), `wait
  --timeout <s>` (exit 2), `inbox --peek` (`GET /api/claude/inbox?peek=1`), `threads --unanswered`
  (`?unanswered=1`: open, last message by the user, its trigger delivered). Several `wait`/`watch`
  processes all receive a trigger (every registered watcher is notified); tested.
- **Log**: `cmu start` trims `server.log` to its last 1 MB (whole lines) when it exceeds 5 MB. One
  line each for start (version, URL, docs root), stop, external change, merge with conflicts,
  round-trip mismatch, unavailable file, trigger created/delivered/handled; nothing per edit.
- **Large docs roots**: `build` joins the ignored directory names (`node_modules`, `target`, `dist`,
  `build`, dot-directories); the watcher uses the same predicate and additionally ignores every
  non-`.md` file, so it holds only directories and Markdown files. Measured (docs root = project
  root, 3300 files: 300 Markdown, 1500 in `node_modules`, 500 in `build`, 1000 sources): server
  start incl. scan 41 ms warm (370 ms cold), 300 documents, 283 watched directories, 581 watched
  entries, nothing below `node_modules`/`build`.

## D31 — Images in documents, attachments in messages (`src/server/uploads.ts`)

- One endpoint, raw body: `POST /api/uploads?kind=doc&docId=&name=` (image next to the document in
  `<doc folder>/assets/`, response `{path, relPath, name, mime, size}`) and `?kind=message&name=`
  (`.claude-md-ui/attachments/<yyyy-mm>/`, response `{url, absPath, name, mime, size}`). It is a
  state-changing request, so the Host/Origin/`Sec-Fetch-Site` checks of SPEC §4.6 apply unchanged.
- **Type by content**: PNG, JPEG, GIF, WebP and PDF by magic bytes; SVG by its root element (after BOM,
  XML declaration, comments, doctype); text (`txt log json csv md`, messages only) must be valid UTF-8
  without NUL bytes, the name's extension then picks which (none → `txt`, others → 415). The
  `Content-Type` header is ignored. The stored extension is the sniffed one (`shot.jpg` holding a PNG
  becomes `shot.png`). Documents accept images only.
- **Size**: 10 MB; a larger `Content-Length` is refused with 413 before the body is read, a chunked body
  as soon as it crosses the limit (nothing is written).
- **Names**: base name only, diacritics folded, lower case, everything but `a-z 0-9 _ -` (dots included)
  becomes `-`, ≤ 60 characters; the extension comes from the sniffed type. Taken names get a 6-hex
  suffix; files are created exclusively (`wx`), never overwritten. The `assets/` and month folders must
  resolve (real path) inside the docs root / attachments folder.
- **Serving**: document images through the existing `/files/*` (CSP `sandbox`, `nosniff`). Attachments
  at `/attachments/<yyyy-mm>/<name>` (only that shape, real path confined) with
  `Content-Security-Policy: sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'`,
  `nosniff`, `Cross-Origin-Resource-Policy: same-origin`; SVG scripts therefore never run, also when the
  file is opened directly. Text types are served as `text/plain`/`application/json`/`text/csv`.
- **Messages keep their schema**: the composer appends `![name](/attachments/…)` (images) or
  `[name](/attachments/…)` lines on send. The CLI (`cmu inbox`, `thread`, `threads`) replaces these links
  by `[attachment n]` and lists `attachment n: <absolute path> (type, size)` under the message
  (resolved and stat'ed locally; `missing` when the file is gone). `cmu reply --attach <file>` (repeatable)
  copies a local file with the same checks directly into the attachments folder (the CLI runs on the same
  machine) and appends the link; the message text may then be empty.
- **Editor**: paste and drop of files upload via `kind=doc` with a placeholder widget, then insert an inline
  image (in its own paragraph where inline images are not allowed); alt text = file name without
  extension (clipboard `image.png` → `Screenshot`). A paste counts as files only if it has no plain text or
  the text is the file's name (office apps add a picture of copied text; Finder adds the name); HTML
  containing `<img>` is never uploaded, remote images stay links. Higher priority than the Markdown paste
  plugin. Selecting an image shows a popover (alt text, "Bild entfernen" — the file stays).
- Attachments are never deleted automatically (not with a thread either); `cmu doctor` reports count and
  size. Document images are files in the user's repo; the app does not commit or delete them.
- Known gaps: an `assets/` folder appears in the document tree like any folder; drafts keep the text but not
  pending attachments; a PDF opened from a message may not render inline because of the CSP sandbox
  (the chip downloads it).

## D32 — Second review (R2): unparseable files, rename detection, case-insensitive file systems

- **Unparseable documents never stop link rewriting or start-up.** `relink` handles each document
  on its own: one that is already unavailable or fails to sync/parse is marked (`DocInfo.error`),
  skipped and reported; the rename itself succeeds. Both rename responses carry
  `relinkSkipped: {path, reason}[]` (omitted when empty). `finishDelete` (watcher timer) catches
  per document, too; scan, watcher events and load already did.
- **Edits while the file is unparseable are kept.** A store whose sync with the disk fails leaves
  the file alone (Claude may be writing it), records the editor content as a `user` revision,
  saves the Y state and marks the document unavailable; the edits stay "unsaved". The next
  successful sync merges them (base = last good content, ours = editor content, theirs = file).
  Without a loaded Y.Doc (tab closed, restart) the edits are recognised by the head revision: a
  `user` `edit` whose content differs from the last synced content. If the file returns to exactly
  the last good version, the stored edits are written as they are. `revert` answers 409 while the
  file cannot be read.
- **Rename detection is conservative.** A delete + create (watcher and start-up scan) is a rename
  only if the content has at least 40 non-white characters (`RENAME_MIN_CONTENT`) and the match is
  unique on both sides (one disappeared document, one new file with that content). Otherwise:
  delete (to the trash) and create. Documents involved in an ambiguous match are not paired later
  in the same rename window.
- **Case-insensitive file systems** are detected once per server from the docs root (the same
  directory reached with the case of a path segment flipped; nothing is written) and exposed as
  `ProjectInfo.caseInsensitive`. Then: a case-only rename of a document or folder is allowed (the
  "target exists" check ignores the source itself, compared by device/inode) and done with a
  direct `rename`; the watcher and the scan go by the exact name on disk, and a new file whose path
  equals a vanished document's path except for case is always that document (whatever its size);
  link rewriting compares paths case-insensitively (`[Foo](foo.md)` follows `Foo.md`).
  `resolveFileMention(…, { caseInsensitive })` does the same for the web app.
- **Captured links** (a dangling link that a rename makes live) are only reported:
  `capturedLinks: {path, href}[]` in both rename responses. Renaming back rewrites them like any
  other link to the moved file; provenance is not remembered.
- **Identifier references in paths**: a token preceded by one of `/ . \ ~ @ # = & ? % :`, followed by
  `/` or by `.` + word character, or inside a whitespace-delimited run that contains `/` or `\` or
  looks like a file name (extension starting with a letter, so `F3.1` stays an identifier), is not a
  reference. A run made only of identifiers joined by `/`, `-` or `–` (`E5/E6`, `E1–E3`) still
  gives one reference per identifier.
- **CLI**: everything `cmu inbox`, `thread`, `threads`, `search` and `log` print passes through
  `terminalSafe` (ANSI escape sequences and C0/C1 controls except newline and tab removed). An
  empty inbox says `inbox empty (already read by another cmu inbox)` when the last trigger was
  delivered less than 10 s ago (`InboxResponse.lastDeliveredAt`).

## D33 — Web round 3 (W3): unread resolved threads, linked atoms, rejecting changes, slash menu, tasks

- **Resolved with an unread reply counts as open.** `needsAttention(thread)` = open, or resolved with
  unread Claude messages; the "Offen" filter, the "Alle offen" overview, the scope counts, the Threads tab
  badge and the tree badge all use it (tab and tree badges are computed from the thread store, no longer
  from `DocInfo.openThreads`; the server count is the fallback until threads are loaded). Such a thread
  shows an "erledigt" chip. Once read it *lingers* in "Offen" (`lingeringStore`) until the list is shown
  anew: other scope or filter, another document (the focused thread survives a document change, so
  "Anzeigen" in the reply toast works), or the Threads tab is closed.
- **Reply toast**: a Claude message for a thread that is not in the visible list (other document, other
  tab, sidebar closed, other scope) shows "Claude hat geantwortet (in …)" / "Neue Frage von Claude" with
  "Anzeigen" (opens the document and focuses the thread). Background tabs keep the title counter and the
  optional notification. Toasts accept actions (several are listed one per line).
- **Marks on inline atoms in the editor** (follow-up to D29): an `appendTransaction` plugin
  (`editor/atomFormatting.ts`) turns every `AddMarkStep`/`RemoveMarkStep` covering an image or raw inline
  into its `formatting`/`linkHref`/`linkTitle` attributes and strips marks from atoms (also pasted
  ones); `code` cannot be represented on an atom and is dropped there. `removeMark` creates no step for
  nodes without the mark, so unset commands (toolbar, Mod-b/i/Shift-s, "Link entfernen") also clear the
  attributes in the selection. Toolbar/bubble state counts atoms by their attributes. The link dialog
  edits `linkHref` of a selected atom; with a cursor in a link it works on the whole link run including
  linked atoms (`linkRangeAt`). Link-status decorations cover linked atoms; a plain click on a linked
  atom selects it instead of following the `<a>` (Cmd/Ctrl+click follows). Message bodies render links
  and emphasis around images and raw inlines.
- **Rejecting Claude's changes** is done with editor transactions (undoable, synced like typing), using
  the blocks of the comparison base: changed → old block, added → deleted (an only block becomes an empty
  paragraph), removed marker → old blocks re-inserted. Positions are checked against the live document
  (marks are recomputed with a delay); stale ones are skipped with a toast. A block that also differs from
  Claude's latest revision (the user typed in it, or only the user changed it) offers "Auf gesehenen Stand
  zurücksetzen". "Alle Änderungen zurücknehmen" (change bar menu, with confirmation) applies all marks
  attributed to Claude in one transaction and leaves blocks with own edits alone. It deliberately does
  **not** use `POST /docs/:id/revert` to `userSeenRev`: that would also discard the user's own later edits
  and is not undoable with Cmd+Z in the editor.
- **Slash menu**: Tiptap suggestion on `/` after start of block, space or no-break space, not in code or
  raw blocks. Filter: word initials ("nl") > word prefix > substring > subsequence starting at a word.
  No match hides the menu and Enter types a new line; Esc leaves the text. "Frage an Claude" anchors the
  question to the current block's text when it has any, else opens the whole-document composer.
- **Open tasks** (`/tasks`): the project index (`refs/store.ts`) also keeps the unchecked task items per
  document (scanned with the definitions; the open document from the editor, cached per document node).
  Ticking on the page always goes through a temporary Hocuspocus provider: on `/tasks` no editor is
  mounted, so there is no "open document" to edit. The item is located by position and must still be an
  unchecked task with the same text, `checked` is set on its `Y.XmlElement`, and the provider disconnects
  once the server has the update (the server writes the file as for any browser edit). Clicking an item
  opens its document and flashes it. The header shows the count.
- **Merge conflicts** (`RevisionInfo.conflicts`): a chip in the Verlauf list and the activity stream, and a
  dismissible notice above the document (sticky together with the change bar) for conflict revisions that
  arrived while the app was open or are newer than `userSeenRev`; "Zur Stelle" jumps to the first block
  the newest one changed. Dismissals are remembered per revision in `localStorage`.
- **Small items**: copy buttons (Markdown source, app link, project-relative path = docs root + path);
  scroll position per document for the browser session (not when the URL names a heading, thread or
  revision); folders without any document below them are hidden in the tree unless created in this
  session (non-Markdown files are not listed, so an assets folder would look empty); `window.__cmuRefs`
  only in Vite dev mode; rename warnings for `relinkSkipped` and a notice listing `capturedLinks`; a
  banner while the open document's file is unreadable (`DocInfo.error`), revert's 409 shown as text;
  `ProjectInfo.caseInsensitive` makes web link resolution and file mentions case-insensitive (module
  setting in `links/paths.ts`).

## D34 — Third review (R3): pending edits as explicit state, atomic document operations

- **Pending edits are a column** (supersedes the head-revision rule of D32): `docs.pending_rev`
  (schema version 4) names the revision holding user edits that are not in the file yet; `content`
  stays the base they were made on. Set when a store cannot sync with the disk (file unparseable,
  or gone while edits are pending); cleared whenever the content is synced with the file
  (`setContent`: merge, edits written, revert, relink) or the editor content equals the base. The
  migration marks a document pending if its head revision is a `user` `edit` differing from
  `content` (the old rule), once. The merge (base = `content`, ours = pending edits or the loaded
  editor, theirs = file) runs in `syncFromDisk` on the first successful read, whatever happened
  in between; afterwards nothing is pending, so a later change by Claude is taken as it is.
- **Operations keep pending edits pending**: rename (app, folder, on disk) moves the document
  and its unavailable mark; the `rename`/`restore`/`delete` revisions carry the text the user
  sees (the pending edits), so the history ends with it. Delete keeps base and pending revision;
  restore puts the file back and merges (or stays unavailable). Revert answers 409 until the file
  is readable. `GET /docs/:id/markdown` and anchor lookups use the pending text. Opening a
  document with pending edits whose file is still unparseable or gone is refused, as for any
  unavailable file.
- **A file that disappears while edits are pending is not trashed** (watcher and start-up scan):
  the document stays listed with `DocInfo.error` = "file missing; edits made while it could not
  be read are kept until the file is back". A file reappearing at the path is merged; deleting
  and restoring the document writes the base and merges the edits into it, i.e. writes them.
- **Moves of an unparseable file on disk**: the hash of each document's unparseable file is kept
  in memory; a new unparseable file with exactly those bytes, where that document's file is gone
  and no other new file has them, is that document (renamed, still unavailable, links in other
  documents rewritten). Across a restart the hash is unknown: the fallback above applies (the old
  document stays listed with its edits, the new file becomes a document once it parses).
- **Restore is all or nothing and works for unparseable files**: the trash file is read and
  parsed before anything moves; the move is undone if the database step fails. An unparseable
  file is restored as it is, the document (id, threads, history, pending edits) is marked
  unavailable. Delete, rename, folder rename and revert undo their file-system step when the
  database step after it fails (revert now writes the file before touching the loaded Y.Doc).
- **Errors in the log**: Hocuspocus logs every failed `onLoadDocument` with its stack; a refusal
  for an unavailable or deleted document is passed on without a message (the reason is already
  logged once as `unavailable: <path>: <reason>`). `cmu ask` on an unparseable file answers 409
  `unavailable`; content beyond the input limits in `POST /docs` or a revert target answers 400.
  `cmu start`'s server process logs unhandled rejections and uncaught exceptions and keeps
  running (only the process entry, not `createServer`, so tests still see them).
- **`threads --unanswered`**: an open thread counts when a user message after Claude's last
  message was delivered, also if later messages are only collected.
- **`cmu inbox --last`** (`GET /api/claude/inbox?last=1`): the response of the most recent
  delivery is stored (`meta.last_inbox`, written in the delivering transaction) and returned
  unchanged with `deliveredAt`; nothing is marked. The recovery path when the CLI died before
  printing, e.g. a conflict note that is reported only once.
- **`DocInfo.openThreads`** also counts resolved threads with unread Claude messages, like the
  "Offen" list in the web app.

## D35 — Web round 4 (W4): change marks inside tables, lists and quotes; verified rejections

- **Finer units.** A changed table, list (bullet, ordered, task) or blockquote is compared child by
  child (`history/childRows.ts`): an LCS over equal children, then within each gap children are paired
  by key (table: first cell text; list item: first line; quote child: type + text), the rest in order
  with the next *similar* child (rows: at least one equal cell; others: same type and ≥ 30 % shared
  words; a lone 1:1 pair of the same type is paired anyway, except table rows). Unpaired children are
  removed + added, so a reordered row shows as removed at its old place and added at its new one.
  Header row changes, column additions/removals and other container attributes fall back to marking
  the whole table/list. A list item whose own text is unchanged but whose nested list changed recurses
  one level at a time. The same pairing is used for top-level blocks (an inserted paragraph no longer
  pairs with the following table as "changed"). Above 4 M LCS cells a container is marked whole.
- **Marks** carry `unit` (`block` | `row` | `item`), the node they were computed for, the container
  (for popovers), changed cell indices for rows and `task: checked | unchecked` for ticked/unticked task
  items ("abgehakt" / "wieder geöffnet" in the popover). Removed rows render as a zero-height `<tr>`
  widget (valid table DOM), removed items as a marker between items; tables with row marks get a gutter
  (`cm-has-rows`) for the bars. The popover of a row shows a small table with the header row and only
  that row. Hunks, counting, next/previous and the flash work on these units. A unit is the user's when
  it overlaps any difference between Claude's latest revision and the current document (same
  computation, same granularity).
- **Rejections are verified right before they are applied**: restore/remove require
  `doc.nodeAt(pos)?.eq(node)` with the node captured with the mark; an insertion requires the same
  siblings around `pos` and a valid insertion point. If any target does not match (remote edit within
  the 250 ms recompute delay), the marks are recomputed synchronously and the stale targets are looked
  up again by content (same kind, same nodes, exactly one match); otherwise nothing is applied and a
  toast says „Das Dokument hat sich gerade geändert — bitte noch einmal“. Removing the only row/item of
  a container is skipped (cannot happen with the pairing above).
- **Diff view** (Verlauf, activity): changed tables and lists are rendered row by row / item by item
  (changed with word marks, added/removed coloured); with more than 10 children unchanged runs fold to
  „… n unveränderte Zeilen/Punkte“ (header row stays, one row of context). Changed blockquotes show their
  child blocks one by one. "n geänderte Stellen" counts these units.
- Measured (dev build, Chromium): 2000-line/837-block document 4–8 ms per recompute; a document with a
  300-row table and a 300-item list 8–12 ms.
- `DocInfo.error` reasons from the server are shown in German (`lib/docError.ts`: file missing, nesting
  too deep, too large; unknown reasons verbatim). Ticking a task of an unreadable document says
  „Abhaken nicht möglich: das Dokument ist gerade nicht lesbar“.
- "Clear formatting": the editor has no such command (no toolbar button, no shortcut, no
  `unsetAllMarks` call), so there is nothing that could leave image attributes behind.

## D36 — Model-based fuzz test of the synchronisation core

`test/server/fuzz-sync.test.ts` with the harness `test/helpers/fuzzSync.ts`: an in-process server on
a temp project, a seeded PRNG and a random sequence of operations — browsers (Hocuspocus clients,
up to two per document, online, offline with later reconnect, also across restarts: insert a unique
token as a paragraph or into a paragraph, list item or table cell, delete a token, tick a task),
Claude on disk (insert/delete tokens, re-wrap a paragraph, change bullet markers, two writes in a
row, create, `mv`, `rm`, make a file unparseable and restore it), the user via the API (create,
rename, folder rename, delete/restore, revert to a random revision), restarts with and without
clients, `cmu inbox` and `cmu ask`. Between checkpoints operations overlap deliberately; a
checkpoint waits until the server is quiescent (no watcher timers, pending deletes, held locks or
debounced stores; clients in sync; no watcher event for 120 ms). Checked at every checkpoint and at
the end (after restoring broken files, reconnecting offline clients, and once more after a restart):

1. No lost text: every token the model expects in a document is in its file exactly once — for
   trashed documents and documents whose file is missing (edits pending) in `GET /docs/:id/markdown`.
2. No resurrection or leak: no other token of the run is in the file.
3. Convergence: `canonicalize(file)` = `GET /docs/:id/markdown` = every connected client's
   `yDocToMarkdown`.
4. History: the head revision equals the canonical file; a `user` revision only after a user action
   on that document (browser edit, API operation) or a rename (which relinks other documents); a
   view phase (open, read, `cmu ask`, inbox, close) changes no file (content and mtime) and adds no
   revision.
5. Structure: the file parses; tokens put into list items or table cells are still inside one.
6. No 5xx, no unhandled rejection, no `console.error`, no store/watcher failure in the server log.

The model follows the server where a documented heuristic decides: a move on disk must keep the
document only if the moved bytes are the ones the server last read (D32/D34; otherwise old document
trashed or kept with pending edits, the moved file a new document); a removed file is trashed or kept
listed with pending edits (D34); Claude's writes the server never read before the file went are not
expected in the trash. Relaxed exactly where the design says so: tokens inside a merge conflict
region (reported by a wrapped `mergeMarkdown`) may appear twice or survive a deletion, because both
versions are kept; a token an offline client typed into a block that was removed concurrently (no
line of the server's text keeps most of the block's words) may be lost (CRDT semantics); D5/D6
normalisations are covered by comparing canonical forms.

`npm test` runs a few short seeds. Long run (one process per seed range; several in parallel):
`CMU_FUZZ_SEEDS=1-200 CMU_FUZZ_OPS=100 npx vitest run test/server/fuzz-sync.test.ts --silent=false`
(`CMU_FUZZ_CHECK`: operations between checkpoints, default 15; `CMU_FUZZ_TRACE=1` prints every
operation; `CMU_FUZZ_LOG_TAIL`: server log lines in a failure report, default 60; `CMU_FUZZ_RAW=1`
adds chokidar's raw events to that log). A failure prints the seed, the operation log (one line per operation, enough to replay
by hand), the server log tail and the shortest failing prefix found by re-running the same seed.
The interleaving depends on timing, so a seed is a strong hint, not an exact replay.

Fixes from the first runs:

- Edits typed right before Claude removes or moves a file were lost when the document was unloaded
  (tab closed, server stopped) before the watcher decided: the store skipped a missing file. They
  become pending edits now (D34 applies: kept with "file missing", merged into a moved file).
- Link rewriting after a rename rewrote a document whose file had just been removed, bringing the
  file back and overwriting pending edits; such a document is skipped now.
- `DELETE /docs/:id` of a closed document reads Claude's latest write first, so the `delete` revision
  and the trash view match the trashed file.
- `applyMarkdownToYDoc` paired changed blocks inside a gap by position; a changed block whose
  position shifted (blocks before it removed, e.g. by a revert) was replaced instead of patched, and
  concurrent edits inside it (offline client) were lost. Blocks are now paired by type and shared
  words (DP over the gap; above 40 000 candidate pairs by position as before).
- Deleting a document whose browser edits had been stored as pending edits earlier and then typed
  away again trashed the stale pending text (the head revision) instead of the editor's text; the
  trash now holds the pending edits, else the unsaved editor text, else the file.

- chokidar reports nothing for a file it never saw. A file the server wrote (create, rename,
  link rewrite) and Claude removed or moved before the file system event arrived stayed listed
  without a file, and its move was not followed. The watcher now also reads chokidar's `raw` event:
  a listed document whose file is gone is processed like an `unlink`.
- The start-up scan paired a moved file with its document only by file hash, the running watcher by
  hash or canonical text (D32). A move after a pure reformat (e.g. `*` bullets) while the server was
  down lost the document's id, history and threads. The scan now matches like the watcher.
- A folder renamed via the API right after Claude removed a file in it moved the document's path; the
  watcher's late `unlink` named the old path and the document stayed listed without a file. Moved
  documents whose file is missing are checked again.

Further model rules: an API revert counts as a user action and the reverting user's own client is
waited for until it shows the reverted text, so a browser edit racing the revert is attributed to
the browser; a document whose id the model learns late (a moved file the server kept) has its
history checked from that point on; offline edits merged while a removal or move is still
undecided are part of what the server keeps (trash or pending edits); the move of an unparseable
file the server has not processed before a restart may go either way (its bytes are only known to
the running server, not stored); a client goes offline, or the server restarts, only after the
client's last online edit reached the server (edits still in flight are resent on reconnect, which
the model does not track); the "block removed concurrently" relaxation needs the block's own id word
(`p12`, `c21`) to be gone, since generated paragraphs differ only there. Browser tokens are never typed directly in front of another token:
the editor turns an insertion into a common-prefix/suffix text diff (y-prosemirror), so `qx00014q `
typed before `qx00006q` is stored as `14q qx000` after `two qx000`, and a concurrent removal of
`qx00006q` by Claude takes half of the new token with it. Real text has the same property where
typed text starts like the neighbouring word that is removed concurrently; this is library
behaviour, not fixed here. Right after an in-process server restart, the harness waits until a
probe folder created in every folder is reported, so the next operations do not race the new
watcher's set-up; on macOS a watcher created right after the previous one closed in the same
process occasionally reports nothing at all (2 of roughly 1 000 restarts in one batch under load), and the harness
then restarts once more (logged). A real restart is a new process.

## D37 — When a thread resolved by Claude leaves "Offen"

A thread that Claude resolved together with a reply is listed under "Offen" (chip "erledigt")
until the reply is read, and stays there while the user is with it. It moves to "Erledigt"
when the user focuses another thread or clicks into the document text (toast with "Anzeigen"),
or at once when the user clicks the chip. Before, it stayed until the list was rebuilt (other
filter, scope, document or sidebar tab), which looked like a thread stuck in the wrong list.
