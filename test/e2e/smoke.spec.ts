import { type ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page, test, type TestInfo } from '@playwright/test';
import { SEED } from './global-setup.ts';

const CMU = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/cmu');
const MOD = 'ControlOrMeta';
const END_OF_LINE = process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End';

const project = () => process.env.CMU_E2E_PROJECT!;
const baseUrl = () => process.env.CMU_E2E_URL!;
const docFile = (name: string) => path.join(project(), 'docs', name);
const readDoc = (name: string) => fs.readFileSync(docFile(name), 'utf8');

/** Runs `cmu` against the test project; resolves with stdout. */
function cmu(...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(CMU, [...args, '--project', project()], { timeout: 15_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`cmu ${args.join(' ')} failed: ${stderr || error.message}`));
      else resolve(stdout);
    });
  });
}

/** Starts `cmu wait` in the background; `line` resolves with its single output line once it exits. */
function startWait(): { line: Promise<string>; process: ChildProcess } {
  const child = spawn(CMU, ['wait', '--project', project()], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout!.on('data', (chunk: Buffer) => (out += chunk.toString()));
  const line = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('cmu wait did not report a trigger within 15 s'));
    }, 15_000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve(out.trim());
    });
  });
  return { line, process: child };
}

const treeDoc = (page: Page, name: string) => page.getByTestId('tree-doc').and(page.locator(`[data-path="${name}"]`));

async function openDoc(page: Page, name: string): Promise<void> {
  await treeDoc(page, name).click();
  await expect(page).toHaveURL(new RegExp(`/d/${name}`));
  await expect(page.locator('.ProseMirror')).toBeVisible();
}

/** Selects the paragraph containing `text` and opens the "Frage / Anmerkung" composer. */
async function askAbout(page: Page, text: string): Promise<void> {
  await page.locator('.ProseMirror p', { hasText: text }).first().click({ clickCount: 3 });
  await page.getByRole('button', { name: 'Frage / Anmerkung' }).click();
  await expect(page.getByTestId('new-thread')).toBeVisible();
}

test.describe.configure({ mode: 'serial' });

test.describe('claude-md-ui smoke', () => {
  let page: Page;
  const consoleErrors: string[] = [];

  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage({ viewport: { width: 1400, height: 900 }, locale: 'de-DE' });
    page.on('console', (message) => {
      if (message.type() === 'error' && !/favicon/.test(message.text() + message.location().url)) consoleErrors.push(message.text());
    });
    page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));
    page.on('dialog', (dialog) => void dialog.accept());
    await page.goto(baseUrl());
  });

  test.afterEach(async ({ browserName: _browser }, testInfo: TestInfo) => {
    if (testInfo.status === testInfo.expectedStatus) return;
    const file = testInfo.outputPath('failure.png');
    await page.screenshot({ path: file }).catch(() => {});
    await testInfo.attach('failure', { path: file, contentType: 'image/png' }).catch(() => {});
    console.log(`\n[e2e] "${testInfo.title}" failed at ${page.url()}\n[e2e] screenshot: ${file}\n[e2e] console errors: ${consoleErrors.join(' | ') || 'none'}`);
  });

  test.afterAll(async () => {
    await page.close();
  });

  test('1 tree lists documents; a document renders its blocks without console errors', async () => {
    const paths = await page.getByTestId('tree-doc').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-path')));
    expect(paths.sort()).toEqual(['anhang.md', 'handbuch.md', 'notizen/ideen.md']);
    await openDoc(page, 'handbuch.md');
    const editor = page.locator('.ProseMirror');
    await expect(editor.locator('h1')).toHaveText('Handbuch');
    await expect(editor.locator('h2')).toHaveCount(3);
    await expect(editor.locator('table tr')).toHaveCount(3);
    await expect(editor.locator('ul[data-type="taskList"] li')).toHaveCount(2);
    await expect(editor.locator('pre code')).toContainText('const boost');
    expect(consoleErrors).toEqual([]);
  });

  test('2 typing in the editor writes the file', async () => {
    await page.locator('.ProseMirror p', { hasText: 'Zebrastreifen' }).click();
    await page.keyboard.press(END_OF_LINE);
    await page.keyboard.type(' Getippt im Browser.');
    await expect.poll(() => readDoc('handbuch.md'), { message: 'typed text reaches the file' }).toContain('Zebrastreifen. Getippt im Browser.');
  });

  test('3 a change on disk shows up live with change marks; "gesehen" clears them', async () => {
    await expect(page.getByTestId('change-bar')).toHaveCount(0);
    const current = readDoc('handbuch.md');
    fs.writeFileSync(docFile('handbuch.md'), current.replace('beschreibt die Parameter.', 'beschreibt die Parameter und Grenzwerte.') + '\nVon Claude ergänzt.\n');
    await expect(page.locator('.ProseMirror')).toContainText('Parameter und Grenzwerte.');
    await expect(page.locator('.ProseMirror')).toContainText('Von Claude ergänzt.');
    await expect(page.getByTestId('change-bar')).toBeVisible();
    await expect(page.locator('.cm-mark').first()).toBeVisible();
    await expect(treeDoc(page, 'handbuch.md')).toHaveAttribute('data-unseen', 'true');
    await page.getByRole('button', { name: 'Als gesehen markieren' }).click();
    await expect(page.getByTestId('change-bar')).toHaveCount(0);
    await expect(page.locator('.cm-mark')).toHaveCount(0);
    await expect(treeDoc(page, 'handbuch.md')).not.toHaveAttribute('data-unseen', 'true');
  });

  test('4 a question on a selection wakes `cmu wait`; inbox shows it; the reply appears', async () => {
    await page.getByRole('tab', { name: /Threads/ }).click();
    const wait = startWait();
    await expect(page.getByTestId('claude-state')).toHaveAttribute('data-state', 'listening');
    await askAbout(page, 'Zebrastreifen');
    await page.getByTestId('new-thread').getByRole('textbox').fill('Was ist mit dem Zebrastreifen gemeint?');
    await page.getByTestId('new-thread').getByRole('button', { name: 'Senden' }).click();
    expect(await wait.line).toMatch(/^claude-md-ui: trigger #\d+ — 1 message/);
    const inbox = await cmu('inbox');
    expect(inbox).toContain('Was ist mit dem Zebrastreifen gemeint?');
    expect(inbox).toContain('Zebrastreifen');
    const thread = /\[thread (\d+), new\]/.exec(inbox)?.[1];
    expect(thread, 'inbox names the thread').toBeTruthy();
    await cmu('reply', thread!, '-m', 'Gemeint ist der Fußgängerüberweg.');
    await expect(page.getByTestId('thread-message').filter({ hasText: 'Gemeint ist der Fußgängerüberweg.' })).toBeVisible();
    await cmu('done');

    // A reply that resolves the thread stays under "Offen" while it is read, then moves to "Erledigt".
    await cmu('reply', thread!, '--resolve', '-m', 'Damit ist die Frage erledigt.');
    const card = page.getByTestId('thread-card').filter({ hasText: 'Damit ist die Frage erledigt.' });
    await expect(card).toBeVisible();
    await card.getByText('Damit ist die Frage erledigt.').click();
    await expect(card.getByTestId('thread-resolved-chip')).toBeVisible();
    await expect(card).not.toHaveClass(/has-unread/);
    await page.locator('.ProseMirror h1').first().click();
    await expect(card).toHaveCount(0);
    await expect(page.getByText('Der erledigte Thread steht jetzt unter „Erledigt“.')).toBeVisible();
    await page.getByRole('radio', { name: 'Erledigt', exact: true }).click();
    await expect(card).toBeVisible();
    await page.getByRole('radio', { name: 'Offen', exact: true }).click();
  });

  test('5 collected messages and user changes are delivered by "Änderungen an Claude melden"', async () => {
    await askAbout(page, 'Details stehen im');
    await page.getByTestId('new-thread').getByRole('textbox').fill('Bitte den Anhang prüfen.');
    await page.getByTestId('new-thread').getByRole('button', { name: 'Sammeln' }).click();
    await expect(page.getByTestId('thread-message').filter({ hasText: 'Bitte den Anhang prüfen.' })).toBeVisible();
    await page.locator('.ProseMirror p', { hasText: 'Von Claude ergänzt.' }).click();
    await page.keyboard.press(END_OF_LINE);
    await page.keyboard.type(' Eigene Ergänzung.');
    await expect.poll(() => readDoc('handbuch.md')).toContain('Eigene Ergänzung.');
    const wait = startWait();
    await expect(page.getByTestId('claude-state')).toHaveAttribute('data-state', 'listening');
    await page.getByTestId('trigger-button').click();
    expect(await wait.line).toMatch(/trigger #\d+ — 1 message, 1 changed document/);
    const inbox = await cmu('inbox');
    expect(inbox).toContain('Bitte den Anhang prüfen.');
    expect(inbox).toMatch(/changed by user: docs\/handbuch\.md/);
    expect(inbox).toContain('Eigene Ergänzung.');
    await cmu('done');
  });

  test('6 `cmu ask --quote` creates a highlighted thread in the open document', async () => {
    await cmu('ask', 'handbuch.md', '--quote', 'Entwurf schreiben', '-m', 'Ist der Entwurf schon abgestimmt?');
    const highlight = page.locator('.ProseMirror .thread-hl', { hasText: 'Entwurf schreiben' });
    await expect(highlight).toBeVisible();
    await highlight.click();
    await expect(page.getByTestId('thread-card').filter({ hasText: 'Ist der Entwurf schon abgestimmt?' })).toBeVisible();
  });

  test('7 history lists both authors, shows a diff and restores a state', async () => {
    await page.getByRole('tab', { name: 'Verlauf' }).click();
    const panel = page.getByTestId('history-panel');
    await expect(panel.locator('.author-chip.author-claude').first()).toBeVisible();
    await expect(panel.locator('.author-chip.author-user').first()).toBeVisible();
    await panel.locator('.revision-line', { has: page.locator('.author-claude') }).first().click();
    await expect(page.getByTestId('revision-view')).toBeVisible();
    await expect(page.getByTestId('diff-view').locator('ins, del').first()).toBeVisible();
    await panel.locator('.revision-line').last().click();
    await expect(page.getByTestId('revision-view').locator('.revision-kind')).toHaveText('Ausgangsstand');
    await page.getByRole('button', { name: 'Diesen Stand wiederherstellen' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Wiederherstellen' }).click();
    await expect.poll(() => readDoc('handbuch.md').trim()).toBe(SEED['handbuch.md'].trim());
    await expect(page.getByTestId('revision-view')).toHaveCount(0);
  });

  test('8 a relative link navigates on Cmd/Ctrl+click, back returns; hover shows a card', async () => {
    const link = page.locator('.ProseMirror a', { hasText: 'Anhang' }).first();
    await link.hover();
    await expect(page.getByTestId('hover-card')).toContainText('Details');
    await page.mouse.move(5, 300);
    await link.click({ modifiers: [MOD] });
    await expect(page).toHaveURL(/\/d\/anhang\.md#details$/);
    await expect(page.locator('.ProseMirror h1')).toHaveText('Anhang');
    await page.goBack();
    await expect(page).toHaveURL(/\/d\/handbuch\.md/);
    await expect(page.locator('.ProseMirror h1')).toHaveText('Handbuch');
  });

  test('9 create, rename, delete and restore a document through the tree', async () => {
    await page.getByTestId('tree-new-doc').click();
    await page.getByLabel(/^Dateiname/).fill('entwurf.md');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/d\/entwurf\.md/);
    await expect(treeDoc(page, 'entwurf.md')).toBeVisible();
    expect(fs.existsSync(docFile('entwurf.md'))).toBe(true);

    await treeDoc(page, 'entwurf.md').click({ button: 'right' });
    await page.getByRole('menuitem', { name: /Umbenennen/ }).click();
    await page.getByLabel('Neuer Pfad').fill('archiv/entwurf-alt.md');
    await page.keyboard.press('Enter');
    await expect(treeDoc(page, 'archiv/entwurf-alt.md')).toBeVisible();
    expect(fs.existsSync(docFile('archiv/entwurf-alt.md'))).toBe(true);
    expect(fs.existsSync(docFile('entwurf.md'))).toBe(false);

    await treeDoc(page, 'archiv/entwurf-alt.md').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'In den Papierkorb' }).click();
    await expect(treeDoc(page, 'archiv/entwurf-alt.md')).toHaveCount(0);
    await expect.poll(() => fs.existsSync(docFile('archiv/entwurf-alt.md'))).toBe(false);

    await page.getByRole('button', { name: /Papierkorb/ }).click();
    await page.getByRole('button', { name: 'Wiederherstellen' }).click();
    await expect(treeDoc(page, 'archiv/entwurf-alt.md')).toBeVisible();
    await expect.poll(() => fs.existsSync(docFile('archiv/entwurf-alt.md'))).toBe(true);
  });

  test('10 activity page and search page show results', async () => {
    await page.getByRole('link', { name: /Aktivität/ }).click();
    const activity = page.getByTestId('activity-page');
    await expect(activity.getByTestId('activity-revision').first()).toBeVisible();
    await expect(activity.getByTestId('activity-message').first()).toBeVisible();

    await page.getByRole('searchbox', { name: /durchsuchen/ }).fill('Zebrastreifen');
    await page.keyboard.press('Enter');
    const search = page.getByTestId('search-page');
    await expect(search.locator('.search-hit').filter({ hasText: 'handbuch.md' }).first()).toBeVisible();
    await expect(search.locator('.search-hit').filter({ hasText: 'Was ist mit dem' })).toBeVisible();
    await page.getByRole('searchbox', { name: 'Suchbegriff' }).fill('gibtesnicht');
    await page.keyboard.press('Enter');
    await expect(search).toContainText('Keine Treffer');
  });

  test('11 jumps into a document that was open before scroll to their target', async () => {
    const filler = (label: string) => Array.from({ length: 40 }, (_, index) => `${label} ${index + 1}: ein Absatz, der nur Platz braucht.`).join('\n\n');
    fs.writeFileSync(docFile('annahmen.md'), `# Annahmen\n\nEinleitung der Annahmen.\n\n${filler('Vorspann')}\n\n| Nr. | Annahme |\n|---|---|\n| A9 | Neunte Annahme |\n| A10 | Zehnte Annahme |\n\n${filler('Nachspann')}\n\nSchlusswort mit dem Stichwort Leuchtturm.\n`);
    fs.writeFileSync(docFile('lauf.md'), '# Lauf\n\nDer Lauf stützt sich auf A10.\n');
    await openDoc(page, 'annahmen.md');
    const row = page.locator('.ProseMirror tr', { hasText: 'Zehnte Annahme' });
    await expect(row).toBeAttached();
    await page.locator('.ProseMirror h1').hover();
    await page.mouse.wheel(0, 300);
    await expect(row).not.toBeInViewport();

    // Cmd/Ctrl+click on an identifier whose definition is a table row in the other document.
    await openDoc(page, 'lauf.md');
    await page.locator('.ProseMirror .ref-mark', { hasText: 'A10' }).click({ modifiers: [MOD] });
    await expect(page).toHaveURL(/\/d\/annahmen\.md/);
    await expect(row).toBeInViewport();

    // A search hit far away from where the document is scrolled to now.
    await page.getByRole('searchbox', { name: /durchsuchen/ }).fill('Leuchtturm');
    await page.keyboard.press('Enter');
    await page.getByTestId('search-page').locator('.search-hit').filter({ hasText: 'Leuchtturm' }).first().click();
    await expect(page).toHaveURL(/\/d\/annahmen\.md/);
    await expect(page.locator('.ProseMirror p', { hasText: 'Leuchtturm' })).toBeInViewport();

    // "Im Dokument zeigen" for a change at the top, while the document is scrolled to its end.
    fs.writeFileSync(docFile('annahmen.md'), readDoc('annahmen.md').replace('Einleitung der Annahmen.', 'Einleitung der Annahmen, überarbeitet.'));
    await page.getByRole('tab', { name: /Verlauf/ }).click();
    const lines = page.getByTestId('history-panel').locator('.revision-line');
    await expect(lines).toHaveCount(2);
    await lines.first().click();
    await page.getByRole('button', { name: 'Im Dokument zeigen' }).click();
    await expect(page.locator('.ProseMirror p', { hasText: 'Einleitung der Annahmen, überarbeitet.' })).toBeInViewport();
  });

  test('12 pasted text becomes a named attachment Claude can read as a file', async () => {
    const pasted = Array.from({ length: 60 }, (_, index) => `${index + 1};service-${index + 1};wartend`).join('\n');
    /** Fires a paste event with `text`; resolves to whether the app left the paste to the browser. */
    const paste = (text: string) =>
      page.getByTestId('new-thread').getByRole('textbox').evaluate((element, value) => {
        const data = new DataTransfer();
        data.setData('text/plain', value);
        return element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      }, text);
    const copy = (text: string) => page.evaluate((value) => navigator.clipboard.writeText(value), text);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByRole('tab', { name: /Threads/ }).click();
    await page.getByTestId('thread-new').click();
    const composer = page.getByTestId('new-thread');
    const box = composer.getByRole('textbox');
    const chip = composer.getByTestId('attachment-chip');

    // Long text: a placeholder at the caret names the attachment; back to message text on request.
    await box.fill('Hier die Abfrage: ');
    await paste(pasted);
    await expect(chip).toContainText(/paste-[0-9a-f]{6}\.txt · 60 Zeilen/);
    await expect(box).toHaveValue(/^Hier die Abfrage: <paste-[0-9a-f]{6}\.txt>$/);
    await composer.getByTestId('attachment-inline').click();
    await expect(chip).toHaveCount(0);
    await expect(box).toHaveValue(`Hier die Abfrage: ${pasted}`);

    // Shortcuts decide regardless of the length: Shift keeps text, Alt attaches. (The test
    // driver maps no native paste to Shift+V, so the paste event is fired by hand.)
    await box.fill('');
    await box.press(`${MOD}+Shift+V`);
    expect(await paste(pasted), 'a paste after Shift+V is left to the browser').toBe(true);
    await expect(chip).toHaveCount(0);
    await box.fill('Kurz: ');
    await copy('nur ein Wert');
    await box.press(`${MOD}+Alt+V`);
    await expect(box).toHaveValue(/^Kurz: <paste-[0-9a-f]{6}\.txt>$/);
    await expect(chip).toContainText('12 Zeichen');
    await composer.getByRole('button', { name: /^paste-.* entfernen$/ }).click();
    await expect(chip).toHaveCount(0);
    await expect(box).toHaveValue('Kurz: ');

    await box.fill('Hier die Abfrage: ');
    await paste(pasted);
    await box.pressSequentially(' – passt das?');
    await expect(box).toHaveValue(/^Hier die Abfrage: <paste-[0-9a-f]{6}\.txt> – passt das\?$/);
    await expect(chip).toHaveClass(/is-ready/);
    await composer.getByRole('button', { name: 'Senden' }).click();
    const message = page.getByTestId('thread-message').filter({ hasText: 'Hier die Abfrage:' });
    await expect(message.getByRole('link', { name: /paste-[0-9a-f]{6}\.txt/ })).toBeVisible();
    await expect(message).toContainText('– passt das?');

    const inbox = await cmu('inbox');
    expect(inbox).toContain('Hier die Abfrage: [attachment 1] – passt das?');
    const file = /attachment 1: (\S+paste-[0-9a-f]{6}\.txt) \(text\/plain/.exec(inbox)?.[1];
    expect(file, 'inbox names the attachment file').toBeTruthy();
    expect(fs.readFileSync(file!, 'utf8')).toBe(pasted);
    await cmu('done');
    expect(consoleErrors.filter((text) => !/Failed to load resource/.test(text))).toEqual([]);
  });
});
