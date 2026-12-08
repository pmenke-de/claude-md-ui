import { describe, expect, it } from 'vitest';
import { composeBody, orphanTokens, PASTE_ATTACH_CHARS, PASTE_ATTACH_LINES, pastedAttachment, pasteToken } from '../../src/web/threads/pasteText.ts';

describe('pasted text as attachment', () => {
  it('keeps short text in the message', () => {
    expect(pastedAttachment('eine Zeile')).toBeNull();
    expect(pastedAttachment(Array.from({ length: PASTE_ATTACH_LINES }, (_, i) => `Zeile ${i}`).join('\n') + '\n')).toBeNull();
    expect(pastedAttachment('x'.repeat(PASTE_ATTACH_CHARS))).toBeNull();
  });

  it('attaches text with many lines or one very long line', () => {
    const rows = Array.from({ length: 120 }, (_, i) => `${i};service-${i};42`).join('\r\n');
    expect(pastedAttachment(rows, { id: '1b8695' })).toEqual({ fileName: 'paste-1b8695.txt', detail: '120 Zeilen', type: 'text/plain' });
    expect(pastedAttachment('x'.repeat(PASTE_ATTACH_CHARS + 1))?.detail).toBe(`${PASTE_ATTACH_CHARS + 1} Zeichen`);
  });

  it('recognises JSON', () => {
    const json = JSON.stringify(Array.from({ length: 30 }, (_, id) => ({ id, name: `service-${id}` })), null, 2);
    expect(pastedAttachment(json, { id: 'abc123' })).toMatchObject({ fileName: 'paste-abc123.json', type: 'application/json' });
    expect(pastedAttachment('{ not json\n'.repeat(20))?.fileName).toMatch(/^paste-[0-9a-f]{6}\.txt$/);
  });

  it('attaches short text on request, but never empty text', () => {
    expect(pastedAttachment('kurz', { force: true, id: '000001' })).toEqual({ fileName: 'paste-000001.txt', detail: '4 Zeichen', type: 'text/plain' });
    expect(pastedAttachment('', { force: true })).toBeNull();
  });
});

describe('message body with pasted attachments', () => {
  const token = pasteToken('paste-1b8695.json');
  const link = '[paste-1b8695.json](/attachments/2026-12/paste-1b8695.json)';

  it('puts the link where the placeholder stands', () => {
    expect(composeBody(`Antwort des Service: ${token} – passt das?`, [{ token, markdown: link }])).toBe(`Antwort des Service: ${link} – passt das?`);
  });

  it('appends attachments without a placeholder in the text', () => {
    const image = '![Screenshot.png](/attachments/2026-12/screenshot.png)';
    expect(composeBody('Siehe Anhang', [{ token, markdown: link }, { token: null, markdown: image }])).toBe(`Siehe Anhang\n\n${link}\n${image}`);
    expect(composeBody('', [{ token: null, markdown: image }])).toBe(image);
  });

  it('drops the placeholder of a failed upload', () => {
    expect(composeBody(`Daten: ${token}`, [{ token, markdown: null }])).toBe('Daten:');
  });

  it('finds placeholders without an attachment', () => {
    expect(orphanTokens(`${token} und <paste-ffffff.txt>, aber <kein-platzhalter>`, [{ token, markdown: link }])).toEqual(['<paste-ffffff.txt>']);
    expect(orphanTokens('nichts', [])).toEqual([]);
  });
});
