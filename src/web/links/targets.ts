import type { HeadingInfo } from '../../shared/anchors.ts';
import type { DocInfo } from '../../shared/api.ts';
import { docLabel } from './paths.ts';

export interface LinkCandidate {
  key: string;
  doc: DocInfo;
  heading: HeadingInfo | null;
  /** Text inserted as link text. */
  label: string;
  score: number;
}

function scoreText(text: string, query: string): number {
  const lower = text.toLowerCase();
  if (!query) return 1;
  if (lower === query) return 100;
  if (lower.startsWith(query)) return 60;
  const words = lower.split(/[\s/_.-]+/);
  if (words.some((word) => word.startsWith(query))) return 40;
  if (lower.includes(query)) return 20;
  const tokens = query.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((token) => lower.includes(token))) return 10;
  return 0;
}

/**
 * Documents and headings matching `query`, best first. `headingsByDoc` may be partial
 * (headings still loading); the current document's headings should come from the editor.
 */
export function searchLinkTargets(
  query: string,
  docs: DocInfo[],
  headingsByDoc: Map<number, HeadingInfo[]>,
  currentDocId: number | null,
  limit = 30,
): LinkCandidate[] {
  const q = query.trim().toLowerCase();
  const out: LinkCandidate[] = [];
  for (const doc of docs) {
    const label = docLabel(doc);
    const docScore = Math.max(scoreText(label, q), scoreText(doc.path, q) * 0.8);
    if (docScore > 0) out.push({ key: `d${doc.id}`, doc, heading: null, label, score: docScore + (doc.id === currentDocId ? -5 : 5) });
    if (!q) continue;
    for (const heading of headingsByDoc.get(doc.id) ?? []) {
      if (heading.level === 1 && heading.text === doc.title) continue;
      const headingScore = scoreText(heading.text, q);
      if (headingScore > 0) {
        out.push({ key: `h${doc.id}:${heading.slug}`, doc, heading, label: heading.text, score: headingScore + (doc.id === currentDocId ? 3 : 0) });
      }
    }
  }
  out.sort((a, b) => b.score - a.score || a.doc.path.localeCompare(b.doc.path) || (a.heading?.pos ?? -1) - (b.heading?.pos ?? -1));
  return out.slice(0, limit);
}
