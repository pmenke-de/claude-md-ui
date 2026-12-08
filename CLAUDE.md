# Working notes for this repo

Local web app for editing a project's Markdown documents together with a Claude Code
session. Read `docs/SPEC.md` first — it is the contract. Deviations from it are recorded
in `docs/DECISIONS.md` with the reason (short entries).

- Code, identifiers, comments, CLI output, commit messages: English. UI texts: German.
- Server and CLI run from `.ts` sources with Node 24 type stripping: no enums, no
  parameter properties, no namespaces; relative imports carry the `.ts` extension.
- `src/shared` is imported by server and web: no Node-only or DOM-only APIs there.
  `src/shared/api.ts` is the HTTP contract; extend it, do not fork local copies.
- Commands: `npm test` (vitest, must stay < 30 s), `npm run check` (tsc + eslint),
  `npm run e2e` (Playwright smoke), `npm run build` (web bundle), `bin/cmu start`.
- Run tests once per work package, not after every edit. No long-running suites.
- Never copy documents from other repositories into this one (test corpora are read from
  `CMU_CORPUS_DIRS` at test time).
- Comments explain non-obvious current behaviour; change rationale goes into the commit.
