---
name: claude-md-ui
description: Work on a project's Markdown documents together with the user in the local claude-md-ui web app (rich-text editor in the browser, questions and annotations as threads on text passages). Load when the user asks to start or use the document UI ("Dokumenten-UI", "md-ui", "cmu"), when a line starting with "claude-md-ui: trigger" arrives from a background command, or before putting a longer plan, analysis or list of open questions into a document for the user.
---

# claude-md-ui

A local web app serves the project's Markdown documents (default folder `docs/`) in a
rich-text editor. The user reads and edits there; you keep editing the `.md` files with
your normal file tools and the user sees your changes live, marked as yours. Questions
and annotations are threads attached to text passages, shown in a sidebar. You are woken
only when the user sends something — never while they are just typing.

The CLI is `cmu` if installed with `npm link`, otherwise `bin/cmu` in the claude-md-ui
clone, i.e. `../../bin/cmu` relative to this skill's directory (resolve the symlink;
below: `cmu`). Run it from the project root. `cmu --help` lists every command.

## Start

1. `cmu start` (add `--docs <folder>` if the documents are not in `docs/`). It is
   idempotent and prints the URL. Tell the user the URL once.
2. Arm the wake-up: run `cmu wait` with the Bash tool and `run_in_background: true`.
   It blocks without any cost until the user sends a message or reports changes, then
   prints one line and exits. Do not use the Monitor tool for this (it expires and wakes
   you for nothing) and do not run it in the foreground.

## When `claude-md-ui: trigger …` arrives

1. `cmu inbox` — prints the messages (file, heading path, quoted passage with context,
   line number) and a diff of what the user changed in the documents since you last
   looked. Reading marks it delivered.
2. Re-arm immediately: `cmu wait` in the background again, before you start working.
3. Handle every message:
   - A question: answer in the thread. Pass the text on stdin with a quoted heredoc —
     `cmu reply <thread> <<'EOF'` … `EOF` — so backticks and `$` in Markdown are not
     interpreted by the shell; `-m "…"` only for plain one-liners without them. Answer
     in the user's language.
   - A change request: edit the file, then `cmu reply <thread> -m "<what you changed>"
     --resolve`. Leave a thread open only if you asked something back.
   - A note that needs no answer: nothing, or `cmu done` when the whole trigger needs no
     reply.
   - Longer work: `cmu status -m "<what you are doing>"` shows a status line in the app.
   - Attachments (screenshots, logs) are listed under the message as
     `attachment n: <absolute path> (type, size)` — open them with the Read tool. A
     `[attachment n]` inside the message text marks where the user placed it (pasted query
     results, logs). To show the user an image or file yourself, add `--attach <file>` to
     `cmu reply` (repeatable).
4. In the terminal write one line per handled trigger at most. The conversation lives in
   the document's threads, not in the chat.

## Writing

- Plans, analyses, option lists, anything longer than a few lines: write it into a
  document, and say in the terminal only where it is. Update the document in place when
  things change instead of repeating content.
- Your own open questions go into the document as threads at the passage they concern:
  `cmu ask <file> --quote "<exact text from the document>" -m "<question>"` (without
  `--quote` for the whole document, without a file for a project-level thread; stdin
  with a quoted heredoc works here too). Do not repeat them in the terminal. The user's
  answer wakes you. `cmu open <file>#<heading>` prints a link to a place in a document
  if you need to point the user somewhere.
- Edit only what changes. Rewriting or reformatting a whole file floods the user's
  change marks.
- Never write markers, comments or thread text into the Markdown itself.
- Rename or move a document with a plain `mv` / `git mv` and change its content in a
  separate step. A moved file with unchanged content keeps its history and threads, and
  Markdown links to it in other documents are rewritten (bare file names in text are
  not, so link documents as `[title](file.md#heading)`); a file that is moved and changed at once
  counts as a new document, and the old one goes to the trash with its history.
- The app writes canonical Markdown when the user edits: one paragraph per line (no hard
  wrapping), `-` bullets, fenced code. Write new text in that form. Always re-read a file
  before editing it — the user may have changed it; if an edit fails because the file
  changed, read again and retry.
- The app never commits. Committing documents follows the project's own rules.

## Looking things up (on demand, compact)

| Need | Command |
|---|---|
| Overview: URL, state, open threads, unreported changes | `cmu status` |
| Open threads, one thread in full | `cmu threads --open [--file f]`, `cmu thread <id>` |
| Threads you still owe an answer (after a restart) | `cmu threads --unanswered` |
| The last inbox again, if a read was interrupted | `cmu inbox --last` |
| Find an earlier message or passage | `cmu search <words>` |
| Who changed what | `cmu log [--file f] [--limit n]`, `cmu diff <rev>` |

Do not load history "to be safe"; the inbox already contains what is new.

## End

The server may keep running between sessions (`cmu stop` ends it). A new session starts
with `cmu start` (prints the URL of the running server) and `cmu wait` in the background;
undelivered triggers are announced immediately. If something does not work: `cmu doctor`.
