import type { Node as PmNode } from '@tiptap/pm/model';
import { type HeadingInfo, headings } from '../../shared/anchors.ts';
import type { DocInfo } from '../../shared/api.ts';
import { markdownToPmNode } from '../../shared/ydoc.ts';
import { api } from '../lib/api.ts';

export interface ParsedDoc {
  doc: PmNode;
  headings: HeadingInfo[];
}

const cache = new Map<number, { version: string; promise: Promise<ParsedDoc> }>();

/** Parsed content of a document (canonical Markdown from the server), cached per `updatedAt`. */
export function loadParsedDoc(info: DocInfo): Promise<ParsedDoc> {
  const existing = cache.get(info.id);
  if (existing && existing.version === info.updatedAt) return existing.promise;
  const promise = api.markdown(info.id).then((response) => {
    const doc = markdownToPmNode(response.markdown);
    return { doc, headings: headings(doc) };
  });
  promise.catch(() => cache.delete(info.id));
  cache.set(info.id, { version: info.updatedAt, promise });
  return promise;
}

let indexKey = '';
let indexPromise: Promise<Map<number, HeadingInfo[]>> | null = null;

/** Headings of all documents (for link search), loaded with limited concurrency and memoised per tree state. */
export function loadHeadingIndex(docs: DocInfo[]): Promise<Map<number, HeadingInfo[]>> {
  const key = docs.map((doc) => `${doc.id}@${doc.updatedAt}`).join(',');
  if (indexPromise && key === indexKey) return indexPromise;
  indexKey = key;
  indexPromise = (async () => {
    const result = new Map<number, HeadingInfo[]>();
    const queue = [...docs];
    const worker = async () => {
      for (let info = queue.shift(); info; info = queue.shift()) {
        try {
          result.set(info.id, (await loadParsedDoc(info)).headings);
        } catch {
          result.set(info.id, []);
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    return result;
  })();
  return indexPromise;
}
