import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SKIP = new Set(['node_modules', 'target', 'dist']);

/** All `.md` files below the directories in `CMU_CORPUS_DIRS` (colon-separated, `~` allowed). */
export function corpusFiles(dirs = process.env.CMU_CORPUS_DIRS): string[] {
  if (!dirs) return [];
  const files = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith('.') || SKIP.has(entry)) continue;
      const path = join(dir, entry);
      const stat = statSync(path);
      if (stat.isDirectory()) walk(path);
      else if (entry.endsWith('.md')) files.add(path);
    }
  };
  for (const dir of dirs.split(':').filter(Boolean)) walk(dir.replace(/^~(?=\/|$)/, homedir()));
  return [...files].sort();
}
