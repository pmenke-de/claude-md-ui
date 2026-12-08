import { afterEach, describe, expect, it } from 'vitest';
import type { ActivityItem, ActivityResponse, ApiError, RevisionListResponse, SearchHit, SearchResponse } from '../../src/shared/api.ts';
import { cleanup, startServer, tempProject } from './helpers.ts';

afterEach(cleanup);

const key = (item: ActivityItem) => `${item.type}:${item.type === 'revision' ? item.revision.id : item.message.id}`;

describe('activity paging', () => {
  it('pages through items sharing one timestamp without skipping or repeating', async () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= 5; i++) files[`docs/d${i}.md`] = `# D${i}\n`;
    const dir = tempProject(files);
    const server = await startServer(dir);
    for (let i = 1; i <= 4; i++) await server.api('POST', '/api/threads', { docId: i, anchor: null, body: `Frage ${i}`, send: false });
    const same = '2026-12-08T10:00:00.000Z';
    server.docs.db.run('UPDATE revisions SET created_at = ?, updated_at = ?', same, same);
    server.docs.db.run('UPDATE messages SET created_at = ?', same);
    server.docs.db.run("INSERT INTO messages (thread_id, author, body, created_at) VALUES (1, 'claude', 'older', '2026-12-08T09:00:00.000Z')");

    const all = (await server.api<ActivityResponse>('GET', '/api/activity?limit=100')).body.items.map(key);
    expect(all).toHaveLength(10);
    for (const limit of [1, 2, 3, 4]) {
      const seen: string[] = [];
      let before: string | null = null;
      for (let page = 0; page < 20; page++) {
        const query = new URLSearchParams({ limit: String(limit), ...(before ? { before } : {}) });
        const response: ActivityResponse = (await server.api<ActivityResponse>('GET', `/api/activity?${query}`)).body;
        seen.push(...response.items.map(key));
        before = response.nextBefore;
        if (!before) break;
      }
      expect(seen, `limit ${limit}`).toEqual(all);
    }

    // a plain timestamp still works: strictly older items
    const older = (await server.api<ActivityResponse>('GET', `/api/activity?before=${encodeURIComponent(same)}`)).body.items;
    expect(older.map((item) => item.type === 'message' && item.message.body)).toEqual(['older']);
    expect((await server.api<ApiError>('GET', '/api/activity?before=nonsense')).status).toBe(400);
  });

  it('pages revisions by id', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n', 'docs/b.md': '# B\n', 'docs/c.md': '# C\n' });
    const server = await startServer(dir);
    server.docs.db.run("UPDATE revisions SET created_at = '2026-12-08T10:00:00.000Z', updated_at = '2026-12-08T10:00:00.000Z'");
    const first = (await server.api<RevisionListResponse>('GET', '/api/revisions?limit=2')).body;
    const second = (await server.api<RevisionListResponse>('GET', `/api/revisions?limit=2&before=${first.nextBefore}`)).body;
    expect([...first.revisions, ...second.revisions].map((rev) => rev.id)).toEqual([3, 2, 1]);
    expect(second.nextBefore).toBeNull();
  });
});

describe('search', () => {
  const DOC = [
    '# Projekt',
    '',
    '## Aufgaben',
    '',
    '- [x] Die **Priorität** festlegen, siehe [Plan](plan.md)',
    '',
    '| Spalte | Wert |',
    '|---|---|',
    '| `Prio` | *hoch* |',
    '',
    '### Café',
    '',
    'Ein snake\\_case Wort im Café.',
    '',
  ].join('\n');

  const docHit = (hits: SearchHit[]) => hits.find((hit) => hit.type === 'doc') as Extract<SearchHit, { type: 'doc' }> | undefined;
  const marked = (hit: { snippet: string; matches?: [number, number][] }) => (hit.matches ?? []).map(([a, b]) => hit.snippet.slice(a, b));

  it('returns plain-text snippets with heading path and match ranges', async () => {
    const dir = tempProject({ 'docs/a.md': DOC });
    const server = await startServer(dir);
    const query = async (q: string) => (await server.api<SearchResponse>('GET', `/api/search?q=${encodeURIComponent(q)}`)).body.hits;

    const task = docHit(await query('Priorität'))!;
    expect(task).toMatchObject({ line: 5, snippet: 'Die Priorität festlegen, siehe Plan', heading: ['Projekt', 'Aufgaben'] });
    expect(marked(task)).toEqual(['Priorität']);
    expect(docHit(await query('prioritat'))).toMatchObject({ line: 5 });
    const prefix = docHit(await query('festl'))!;
    expect(marked(prefix)).toEqual(['festl']);

    const table = docHit(await query('hoch'))!;
    expect(table).toMatchObject({ line: 9, snippet: 'Prio · hoch' });
    expect(docHit(await query('cafe'))).toMatchObject({ line: 11, snippet: 'Café', heading: ['Projekt', 'Aufgaben', 'Café'] });
    expect(docHit(await query('snake'))).toMatchObject({ line: 13, snippet: 'Ein snake_case Wort im Café.' });
  });

  it('returns plain-text message snippets', async () => {
    const dir = tempProject({ 'docs/a.md': '# A\n' });
    const server = await startServer(dir);
    await server.api('POST', '/api/threads', { docId: 1, anchor: null, body: 'Bitte die **Priorität** in `config.yaml`\n\n- prüfen\n- [x] erledigt', send: false });
    const hits = (await server.api<SearchResponse>('GET', `/api/search?q=${encodeURIComponent('PRIOR')}`)).body.hits;
    const message = hits.find((hit) => hit.type === 'message')!;
    expect(message.snippet).toBe('Bitte die Priorität in config.yaml prüfen erledigt');
    expect(marked(message)).toEqual(['Prior']);
  });
});
