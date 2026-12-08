/** German text for a server's `DocInfo.error` reason; unknown reasons are shown verbatim in parentheses. */
export function docErrorText(reason: string): string {
  if (reason.startsWith('file missing')) return 'Die Datei fehlt auf der Festplatte. Deine Änderungen bleiben gesichert, bis sie wieder da ist.';
  const nesting = /^nesting too deep \(more than (\d+) levels/.exec(reason);
  if (nesting) return `Die Datei ist gerade nicht lesbar (mehr als ${nesting[1]} Ebenen verschachtelter Zitate oder Listen).`;
  const size = /^document too large \(([\d.]+) MB, limit ([\d.]+) MB\)/.exec(reason);
  if (size) return `Die Datei ist gerade nicht lesbar (zu groß: ${size[1]} MB, höchstens ${size[2]} MB).`;
  return `Die Datei ist gerade nicht lesbar (${reason}).`;
}
