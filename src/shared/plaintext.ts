// Plain text of Markdown source lines and accent/case-tolerant term matching, for search
// snippets. Line-based on purpose: a hit must keep its line number in the file.

const ESCAPABLE = /\\([!-/:-@[-`{-~])/g;

/** Inline Markdown of one line as readable text (links → their text, images → alt, no emphasis/code markers). */
export function plainInline(text: string): string {
  // Escaped characters are parked in the private use area so the rules below ignore them.
  return (
    text
      .replace(ESCAPABLE, (_, ch: string) => String.fromCharCode(0xe000 + ch.charCodeAt(0)))
      // images and links (innermost first, so linked images work)
      .replace(/!\[([^\]]*)\]\((?:[^()\s]|\([^()]*\))*(?:\s+(?:"[^"]*"|'[^']*'))?\)/g, '$1')
      .replace(/\[([^\]]*)\]\((?:[^()\s]|\([^()]*\))*(?:\s+(?:"[^"]*"|'[^']*'))?\)/g, '$1')
      .replace(/!?\[\[([^\]|#]*)(?:#([^\]|]*))?(?:\|([^\]]*))?\]\]/g, (_, target: string, heading: string | undefined, alias: string | undefined) =>
        alias ?? ([target, heading].filter(Boolean).join(' › ') || ''),
      )
      .replace(/<((?:https?|mailto):[^>\s]+)>/g, '$1')
      .replace(/<\/?[a-zA-Z][^>]*>/g, '')
      // reference links `[text][ref]` / `[text][]`
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
      .replace(/`+/g, '')
      .replace(/\*\*|~~|\*/g, '')
      .replace(/(^|[^\p{L}\p{N}])_+|_+(?=[^\p{L}\p{N}]|$)/gu, '$1')
      .replace(/[\ue021-\ue07e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xe000))
  );
}

const TABLE_DELIMITER = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

/** Splits a table row at unescaped pipes outside code spans and `[[…]]`. */
function tableCells(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let code = false;
  let wiki = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && line[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '`') {
      code = !code;
      current += ch;
    } else if (!code && line.startsWith('[[', i)) {
      wiki++;
      current += '[[';
      i++;
    } else if (!code && wiki > 0 && line.startsWith(']]', i)) {
      wiki--;
      current += ']]';
      i++;
    } else if (ch === '|' && !code && wiki === 0) {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  const trimmed = line.trim();
  if (trimmed.startsWith('|')) cells.shift();
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) cells.pop();
  return cells;
}

/**
 * Readable text of one Markdown source line: heading hashes, blockquote markers, list and
 * task markers and table pipes removed (cells joined with ` · `), inline syntax stripped.
 */
export function plainLine(line: string): string {
  if (TABLE_DELIMITER.test(line) && line.includes('-') && line.includes('|')) return '';
  let text = line.replace(/^\s*(?:>\s?)+/, '');
  if (/^\s*\|/.test(text)) {
    return tableCells(text)
      .map((cell) => plainInline(cell).trim())
      .filter(Boolean)
      .join(' · ');
  }
  text = text
    .replace(/^\s*#{1,6}(?=\s|$)\s*/, '')
    .replace(/\s+#+\s*$/, '')
    .replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/^\s*\[![\w-]+\][+-]?\s*/, '');
  if (/^\s*(?:[-*_]\s*){3,}$/.test(text) || /^\s*=+\s*$/.test(text)) return '';
  return plainInline(text).replace(/\s+/g, ' ').trim();
}

/** Case- and accent-folded text plus, for every folded character, its index in the original. */
export function foldWithMap(text: string): { folded: string; map: number[] } {
  let folded = '';
  const map: number[] = [];
  let index = 0;
  for (const ch of text) {
    const f = ch.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    for (let k = 0; k < f.length; k++) map.push(index);
    folded += f;
    index += ch.length;
  }
  map.push(index);
  return { folded, map };
}

export const foldText = (text: string) => foldWithMap(text).folded;

/** Query terms as typed (search syntax characters removed), folded. */
export function searchTerms(q: string): string[] {
  return q
    .split(/\s+/)
    .map((word) => foldText(word.replace(/["*^():]/g, '')))
    .filter(Boolean);
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * Ranges `[start, end)` in `text` where a term starts a word (prefix match; every term is
 * treated as a prefix, which covers the exact tokens of the full-text index). Sorted, merged.
 */
export function termMatches(text: string, terms: string[]): [number, number][] {
  const { folded, map } = foldWithMap(text);
  const ranges: [number, number][] = [];
  for (const term of terms) {
    let from = 0;
    for (;;) {
      const at = folded.indexOf(term, from);
      if (at === -1) break;
      from = at + 1;
      if (at > 0 && WORD_CHAR.test(folded[at - 1]) && WORD_CHAR.test(term[0])) continue;
      ranges.push([map[at], map[at + term.length]]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}

/** Terms of `terms` that occur in `text` (word-prefix). */
export function matchedTerms(text: string, terms: string[]): number {
  return terms.filter((term) => termMatches(text, [term]).length > 0).length;
}

/**
 * Cuts `text` to about `max` characters around the first match (at word boundaries, `…` where
 * cut) and returns the ranges shifted into the result.
 */
export function snippetAround(text: string, ranges: [number, number][], max = 160): { snippet: string; matches: [number, number][] } {
  if (text.length <= max) return { snippet: text, matches: ranges };
  const first = ranges[0]?.[0] ?? 0;
  let start = Math.max(0, first - Math.floor(max / 3));
  if (start > 0) {
    const space = text.indexOf(' ', start);
    start = space !== -1 && space < first ? space + 1 : start;
  }
  let end = Math.min(text.length, start + max);
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end);
    if (space > first && space > start) end = space;
  }
  const prefix = start > 0 ? '…' : '';
  const snippet = `${prefix}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
  const shift = prefix.length - start;
  const matches = ranges
    .filter(([a, b]) => a >= start && b <= end)
    .map(([a, b]): [number, number] => [a + shift, b + shift]);
  return { snippet, matches };
}
