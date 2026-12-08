/** Entries of the slash menu and their fuzzy filter (pure; the editor actions live in the extension). */

export type SlashCommandId = 'h1' | 'h2' | 'h3' | 'bulletList' | 'orderedList' | 'taskList' | 'blockquote' | 'codeBlock' | 'table' | 'rule' | 'docLink' | 'askClaude';

export interface SlashCommand {
  id: SlashCommandId;
  title: string;
  hint: string;
  /** Extra words the filter matches (English and Markdown names). */
  keywords: string[];
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { id: 'h1', title: 'Überschrift 1', hint: '#', keywords: ['h1', 'heading', 'titel'] },
  { id: 'h2', title: 'Überschrift 2', hint: '##', keywords: ['h2', 'heading'] },
  { id: 'h3', title: 'Überschrift 3', hint: '###', keywords: ['h3', 'heading'] },
  { id: 'bulletList', title: 'Liste', hint: '-', keywords: ['aufzählung', 'bullet', 'ul', 'list'] },
  { id: 'orderedList', title: 'Nummerierte Liste', hint: '1.', keywords: ['ordered', 'ol', 'zahlen', 'numbered'] },
  { id: 'taskList', title: 'Aufgabenliste', hint: '- [ ]', keywords: ['todo', 'task', 'checkbox', 'aufgabe'] },
  { id: 'blockquote', title: 'Zitat', hint: '>', keywords: ['quote', 'blockquote'] },
  { id: 'codeBlock', title: 'Codeblock', hint: '```', keywords: ['code', 'pre'] },
  { id: 'table', title: 'Tabelle', hint: '3 × 3', keywords: ['table'] },
  { id: 'rule', title: 'Trennlinie', hint: '---', keywords: ['hr', 'linie', 'divider', 'rule'] },
  { id: 'docLink', title: 'Verweis auf Dokument', hint: 'Link', keywords: ['link', 'verweis', 'dokument', 'doc'] },
  { id: 'askClaude', title: 'Frage an Claude', hint: 'Thread', keywords: ['claude', 'frage', 'ask', 'anmerkung', 'thread'] },
];

function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * Score of `query` against `text`: the initials of the words ("nl") beat a word prefix, which
 * beats a substring, which beats a subsequence
 * (letters in order from a word start, gaps allowed); null if it does not match at all.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = fold(query).replace(/\s+/g, '');
  const t = fold(text);
  if (!q) return 0;
  const words = t.split(/[\s\-.]+/).filter(Boolean);
  if (words.length > 1 && words.map((word) => word[0]).join('') === q) return 4;
  if (words.some((word) => word.startsWith(q))) return 3;
  if (t.replace(/\s+/g, '').includes(q)) return 2;
  // A subsequence must start at the beginning of a word ("nl" → "Nummerierte Liste").
  const start = words.filter((word) => word.startsWith(q[0])).map((word) => t.indexOf(word)).sort((a, b) => a - b)[0];
  if (start === undefined) return null;
  let at = 0;
  for (const char of t.slice(start)) {
    if (char === q[at]) at++;
    if (at === q.length) return 1;
  }
  return null;
}

/** Commands matching `query`, best first (stable within equal scores). */
export function filterSlashCommands(query: string, commands: SlashCommand[] = SLASH_COMMANDS): SlashCommand[] {
  const scored: Array<{ command: SlashCommand; score: number; index: number }> = [];
  commands.forEach((command, index) => {
    const scores = [command.title, ...command.keywords].map((text) => fuzzyScore(query, text)).filter((score): score is number => score !== null);
    if (scores.length) scored.push({ command, score: Math.max(...scores), index });
  });
  return scored.sort((a, b) => b.score - a.score || a.index - b.index).map((item) => item.command);
}
