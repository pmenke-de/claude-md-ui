import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type RunningServer } from '../../src/server/server.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function newestMtime(dir: string): number {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(full) : fs.statSync(full).mtimeMs);
  }
  return newest;
}

/** Builds `dist/web` unless it is newer than every web and shared source. */
function ensureBuild(): void {
  const index = path.join(ROOT, 'dist/web/index.html');
  const built = fs.existsSync(index) ? fs.statSync(index).mtimeMs : 0;
  const sources = Math.max(newestMtime(path.join(ROOT, 'src/web')), newestMtime(path.join(ROOT, 'src/shared')), fs.statSync(path.join(ROOT, 'vite.config.ts')).mtimeMs);
  if (built > sources) return;
  execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'pipe' });
}

/** Canonical Markdown, so the app never rewrites the files by itself. */
export const SEED: Record<string, string> = {
  'handbuch.md': `# Handbuch

Dieses Handbuch beschreibt die Parameter. Details stehen im [Anhang](anhang.md#details).

## Parameter

| Name | Wert |
|---|---|
| Boost | 2.0 |
| Limit | 265 |

## Aufgaben

- [ ] Werte prüfen
- [x] Entwurf schreiben

## Beispiel

\`\`\`ts
const boost = 2.0;
\`\`\`

Zum Schluss ein Absatz mit dem Stichwort Zebrastreifen.
`,
  'anhang.md': `# Anhang

Hinweise zum Handbuch.

## Details

Hier stehen die Details zum Boost-Faktor. Zurück zum [Handbuch](handbuch.md).
`,
  'notizen/ideen.md': `# Ideen

Eine kurze Notiz über Warteschlangen.
`,
};

let server: RunningServer | null = null;
let tmp = '';

export default async function globalSetup(): Promise<() => Promise<void>> {
  ensureBuild();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cmu-e2e-'));
  for (const [name, content] of Object.entries(SEED)) {
    const file = path.join(tmp, 'docs', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  server = await createServer({
    projectDir: tmp,
    port: 0,
    writeServerJson: true,
    timings: { storeDebounceMs: 150, storeMaxDebounceMs: 600, watchDebounceMs: 30, renameWindowMs: 200, listeningGraceMs: 300, eventCoalesceMs: 10 },
  });
  process.env.CMU_E2E_PROJECT = server.projectDir;
  process.env.CMU_E2E_URL = server.url.replace(/\/$/, '');
  return async () => {
    await server?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  };
}
