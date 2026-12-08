# claude-md-ui

## Was das ist

Lokale Web-App, um die Markdown-Dokumente eines Projekts zusammen mit einer Claude-Code-Sitzung zu
bearbeiten. Du schreibst in einem Rich-Text-Editor im Browser; Claude ändert dieselben `.md`-Dateien mit
seinen normalen Datei-Werkzeugen, und du siehst die Änderungen live, als Claudes gekennzeichnet. Fragen und
Anmerkungen hängen als Threads an Textstellen in einer Seitenleiste. Ein Server bedient ein Projekt und
lauscht nur auf `127.0.0.1`. Die Datei auf der Platte ist die Quelle der Wahrheit; die App committet nie.

## Voraussetzungen

Node 24 (Server und CLI laufen direkt aus den `.ts`-Quellen, ohne Build-Schritt). Für `npm run e2e`
zusätzlich der von Playwright 1.64.1 erwartete Chromium im lokalen Playwright-Browser-Cache (`npx playwright install chromium`).

## Einrichten

```sh
cd claude-md-ui          # Clone-Verzeichnis
npm install
npm run build            # Web-Bundle nach dist/web (cmu start baut ein veraltetes Bundle selbst neu)
```

Optional, damit `cmu` überall im Pfad liegt: `npm link` (oder ein Shell-Alias auf `bin/cmu`).

Skill für Claude-Sitzungen installieren (im Clone-Verzeichnis):

```sh
ln -s "$PWD/skill/claude-md-ui" ~/.claude/skills/claude-md-ui
```

`cmu doctor` prüft das Setup (Versionen, Ordner, Datenmenge, Bundle, Server).

## Benutzen

**Starten.** In einer Claude-Sitzung den Skill laden oder sagen: „starte die Dokumenten-UI“. Claude führt
`cmu start` aus, nennt dir die URL und hängt `cmu wait` als Hintergrundbefehl an. `cmu start` startet den
Server losgelöst im Projekt (Dokumentordner `docs/`, mit `--docs <ordner>` ein anderer; der Port wird aus dem
Projektpfad abgeleitet, ab 4700), schreibt `.claude-md-ui/server.json` und gibt die URL aus. Ein zweiter Aufruf
ist harmlos und nennt dieselbe URL. Von Hand: `cmu start` im Projektverzeichnis.

**Arbeiten.** Links der Dokumentbaum (neu, umbenennen, verschieben, Papierkorb mit Wiederherstellen), in der
Mitte der Editor, rechts die Seitenleiste mit Threads, Verlauf und Gliederung. Der Editor schreibt die Datei
nach kurzer Ruhe; Änderungen von Claude erscheinen ohne Neuladen. `/` am Zeilenanfang oder nach einem Leerzeichen
öffnet ein Befehlsmenü (Überschriften, Listen, Tabelle, Codeblock, Verweis, Frage an Claude); Esc lässt den `/`
als Text stehen. Über dem Dokument kopieren „Link kopieren“ / „Pfad kopieren“ die App-Adresse bzw. den
Projektpfad (für das Claude-Terminal), die Markdown-Ansicht hat „Kopieren“. Beim Zurückkehren zu einem Dokument
steht es wieder an derselben Stelle. Ordner ohne Dokumente (etwa reine Bildordner) blendet der Baum aus.

**Fragen an Claude.** Text markieren, „Frage / Anmerkung“ wählen (oder `Cmd/Strg+Umschalt+M`). Zwei Wege:
- **Senden** weckt Claude sofort.
- **Sammeln** merkt die Nachricht vor; sie geht mit der nächsten Meldung mit. So lässt sich ein Dokument
  durchsehen und Claude einmal wecken.

Erledigt Claude einen Thread mit seiner Antwort, bleibt er unter „Offen“ (mit „erledigt“), bis du die Antwort
gelesen hast. Kommt eine Antwort an, während der Thread nicht zu sehen ist, meldet ein Hinweis „Claude hat
geantwortet“ mit „Anzeigen“.

**Änderungen an Claude melden.** Der Knopf oben meldet deine eigenen Änderungen an Dokumenten (als Diff)
zusammen mit allen gesammelten Nachrichten. Ohne diese Meldung erfährt Claude von deinem Tippen nichts.

**Änderungsmarken.** Was Claude seit deinem letzten „gesehen“ geändert hat, ist im Editor markiert (Balken
und Hintergrund, Entferntes als Marke mit Vorschau), mit Vor/Zurück und „Als gesehen markieren“. In Tabellen,
Listen und Zitaten wird nur die geänderte Zeile bzw. der geänderte Punkt markiert (in Tabellen zusätzlich die
geänderte Zelle); ein abgehakter Punkt heißt „abgehakt“. Der Verlauf zeigt Tabellen und Listen genauso. Im Baum
zeigt ein Punkt Dokumente mit ungesehenen Änderungen. Eigene Änderungen nach Claudes Stand sind gedämpft blau.
Ein Klick auf den Balken zeigt den alten Text und nimmt die einzelne Änderung zurück („Änderung zurücknehmen“,
„Zeile entfernen“, „Punkt entfernen“, „Block entfernen“, „Wieder einfügen“; mit `Cmd/Strg+Z` rückgängig); das Menü „…“ nimmt alle Änderungen von
Claude zurück. Musste der Server deine ungespeicherte Eingabe mit Claudes Änderung zusammenführen und hat
dabei beide Fassungen stehen lassen, steht über dem Dokument ein Hinweis mit Sprung zur Stelle (und im Verlauf
ein Konflikt-Chip).

**Verlauf und Aktivität.** „Verlauf“ in der Seitenleiste listet die Änderungen des Dokuments (du / Claude),
ein Klick zeigt den Unterschied Wort für Wort, „Diesen Stand wiederherstellen“ legt den Stand als deine
Änderung ab. „Aktivität“ oben zeigt alle Dokumente und Nachrichten in einem Strom. Die Suche oben
durchsucht Dokumente und Nachrichten. „Aufgaben“ oben listet alle offenen Aufgaben (`- [ ]`) aller Dokumente
nach Dokument und Überschrift; ein Klick springt zur Aufgabe, das Kästchen hakt sie direkt im Dokument ab.

**Verweise und Vorschau.** Relative Links auf andere Dokumente und Überschriften öffnen sich in der App
(`Cmd/Strg+Klick`; Zurück funktioniert); beim Überfahren erscheint eine Vorschau des Ziels. `[[` im Text
sucht Dokumente und Überschriften und fügt einen normalen Markdown-Link ein. Wird ein Dokument umbenannt oder
verschoben, passt die App relative Links in anderen Dokumenten an und sagt es an. Kennungen wie `E5` oder
`DEV-2222`, die ein Dokument einmal definiert, werden an anderen Stellen als Verweis behandelt (siehe
`docs/DECISIONS.md`).

**Tastenkürzel.** Das Fragezeichen-Symbol oben zeigt die Übersicht (oder `?`). Wichtigste: `Cmd/Strg+O`
Dokument öffnen (`#` sucht Überschriften), `Cmd/Strg+K` Link, `Cmd/Strg+Umschalt+M` Frage zur Markierung,
`Cmd/Strg+Alt+↓/↑` nächste/vorherige Änderung von Claude.

Unter ca. 1100 px Breite starten Baum und Seitenleiste eingeklappt; es ist immer nur eine von beiden offen.

## Wie Claude geweckt wird

Es gibt kein Polling und keinen automatischen Auslöser: Tippen im Browser weckt niemanden. Geweckt wird nur,
wenn du Senden drückst oder Änderungen meldest. Claude wartet mit `cmu wait` als Hintergrundbefehl
(`run_in_background`): der Befehl blockiert kostenlos, druckt bei einer Meldung genau eine Zeile
(`claude-md-ui: trigger #17 — 2 messages, 1 changed document. Run: cmu inbox`) und endet; Claude liest mit
`cmu inbox`, startet `cmu wait` neu und antwortet im Thread. Der Kopf der App zeigt den Zustand:

| Anzeige | Bedeutung |
|---|---|
| Claude hört zu | ein `cmu wait`/`cmu watch` ist verbunden (oder erst vor wenigen Sekunden getrennt) |
| Claude hört nicht zu | niemand wartet; Gesendetes bleibt liegen und wird gemeldet, sobald jemand wartet |
| Claude arbeitet … | eine Meldung wurde abgeholt, aber noch nicht beantwortet (plus Statuszeile aus `cmu status -m`) |

`cmu watch` ist die Dauerform (eine Zeile je Meldung, für das Monitor-Tool); der Skill nutzt `cmu wait`.

## Bilder und Anhänge

**Im Dokument.** Einen Screenshot mit `Cmd/Strg+V` einfügen, Bilddateien in den Editor ziehen oder in der
Werkzeugleiste „Bild einfügen“ wählen. Das Bild wird neben dem Dokument in `assets/` gespeichert
(`docs/notes/a.md` → `docs/notes/assets/screenshot.png`) und als relativer Link eingefügt
(`![Screenshot](assets/screenshot.png)`). Diese Dateien liegen in deinem Repo; ob sie committet werden,
entscheidest du. Ein Klick auf ein Bild zeigt den Alternativtext zum Bearbeiten und „Bild entfernen“ (entfernt nur
den Verweis, die Datei bleibt). Erlaubt: PNG, JPEG, GIF, WebP, SVG bis 10 MB. Eingefügtes HTML mit Bildern aus
dem Netz wird nicht hochgeladen, die Bilder bleiben externe Links.

**In Nachrichten.** Im Eingabefeld eines Threads Dateien einfügen, hineinziehen oder mit der Büroklammer
anhängen (Bilder, PDF, `txt`, `log`, `json`, `csv`, `md`; bis 10 MB). Langer Text aus der Zwischenablage (mehr als 10 Zeilen oder 1500 Zeichen)
wird beim Einfügen ins Nachrichtenfeld von selbst zum Anhang: an der Cursor-Position steht dann ein Platzhalter wie
`<paste-1b8695.json>`, der beim Senden an dieser Stelle zum Link auf den Anhang wird. Der Pfeil am Anhang fügt
den Inhalt stattdessen als Text ein. `Cmd/Strg+Alt+V` fügt unabhängig von der Länge als Anhang ein (der Browser fragt
dafür einmal nach dem Zugriff auf die Zwischenablage), `Cmd/Strg+Shift+V` unabhängig von der Länge als Text.
Anhänge werden sofort hochgeladen, erscheinen
als Kärtchen und lassen sich vor dem Senden entfernen; beim Senden hängt die App sie als Markdown-Link an die
Nachricht, soweit sie keinen Platzhalter im Text haben. Bilder erscheinen in der Seitenleiste als Vorschau (Klick öffnet die volle Größe), andere Dateien als
Download. Claude sieht in `cmu inbox`/`cmu thread` den absoluten Pfad jeder Datei
(`attachment 1: /…/.claude-md-ui/attachments/2026-12/screenshot.png (image/png, 184 KB)`) und kann sie lesen.
Umgekehrt hängt Claude mit `cmu reply <thread> --attach <datei>` ein Bild oder Diagramm an seine Antwort.

**Ablage.** Anhänge liegen unter `.claude-md-ui/attachments/<jahr-monat>/` und werden nie automatisch gelöscht,
auch nicht mit einem Thread. `cmu doctor` zeigt Anzahl und Größe; aufräumen von Hand (die Links in alten
Nachrichten zeigen danach ins Leere).

## Wo Daten liegen

Im Projekt unter `.claude-md-ui/`; die App trägt das Verzeichnis in `.git/info/exclude` ein (lokal, nicht
in der `.gitignore`). Darin: `db.sqlite` (Revisionen, Threads, Nachrichten, Yjs-Zustände, Suchindex),
`config.json` (Dokumentordner, Port), `server.json` (nur bei laufendem Server), `server.log`, `trash/` (gelöschte
Dokumente), `attachments/` (Anhänge von Nachrichten). Zurücksetzen: `cmu stop`, dann `.claude-md-ui/` löschen – Threads und Verlauf sind dann weg, die
Dokumente bleiben. Die App führt keine Git-Befehle aus und committet nie; Versionierung der Dokumente bleibt
Sache des Projekts.

## Markdown-Format

Die Datei bleibt Markdown; beim ersten Bearbeiten wird sie in eine kanonische Form gebracht (D1–D5, D15):

- ein Absatz je Zeile, hart umbrochene Absätze werden zusammengezogen (Zeilenumbruch → Leerzeichen);
- `-` als Aufzählungszeichen, `*`/`+` werden ersetzt; `_kursiv_` → `*kursiv*`, `__fett__` → `**fett**`;
- Überschriften als `#`, eingerückte und `~~~`-Codeblöcke als ```` ``` ````;
- Tabellen ohne Zellenauffüllung (`|---|:---:|`), zu kurze Zeilen werden aufgefüllt;
- zwei Leerzeichen am Zeilenende (harter Umbruch) → `\`; `<https://…>` → nacktes `https://…`.

Reines Ansehen verändert die Datei nie; geschrieben wird nur, wenn sich der Inhalt tatsächlich ändert.
Was der Editor nicht versteht, bleibt als roher Block erhalten und ist als Text bearbeitbar: YAML-Front-Matter,
HTML (Block und inline), Fußnoten, Linkreferenz-Definitionen, `[[Wiki-Links]]`, `[!note]`-Marker von Callouts
(der Callout-Text bleibt normaler Zitattext). Bekannte Eigenheit: Text, den GFM als Autolink erkennt
(`https://…`, `www.…`), wird nach dem Speichern zum Link.

## CLI-Referenz

Alle Befehle finden den Server über `.claude-md-ui/server.json` (von cwd aufwärts oder `--project <dir>`);
Dateiangaben dürfen relativ zum Projekt, zu cwd oder zum Dokumentordner sein.

| Befehl | Wirkung |
|---|---|
| `cmu start [--docs <dir>] [--port <n>]` | Server im Hintergrund starten (idempotent), URL ausgeben; baut ein veraltetes Bundle neu (`CMU_NO_BUILD=1` überspringt das) |
| `cmu stop` / `cmu url` | Server beenden / URL ausgeben |
| `cmu serve [--docs <dir>] [--port <n>]` | Server im Vordergrund |
| `cmu doctor` | Setup prüfen |
| `cmu wait [--timeout <s>]` | blockiert bis zur nächsten Meldung, druckt eine Zeile, endet (für `run_in_background`); mit `--timeout` nach n Sekunden Zeile `claude-md-ui: no trigger within <n>s` und Exit-Code 2; mehrere `wait`/`watch` parallel bekommen alle die Meldung |
| `cmu watch` | wie `wait`, bleibt aber laufen: eine Zeile je Meldung (Monitor-Tool) |
| `cmu inbox [--json] [--peek \| --last]` | Nachrichten mit Ort und Zitat, geänderte Dokumente mit Diff; markiert als abgeholt (`--peek`: nur ansehen; `--last`: die zuletzt abgeholte Inbox unverändert noch einmal, falls das Lesen abbrach); beginnt mit einer `note:`-Zeile, wenn Claudes Änderung mit ungespeicherten Browser-Edits des Nutzers kollidierte |
| `cmu reply <thread> [-m text \| stdin] [--resolve] [--attach <datei>]…` | im Thread antworten; `--attach` hängt ein Bild oder eine Datei an (wiederholbar) |
| `cmu ask [<datei>] [--quote text] [-m text \| stdin]` | selbst einen Thread eröffnen (am Zitat, ganzes Dokument, oder projektweit ohne Datei) |
| `cmu resolve <thread>` | Thread erledigen |
| `cmu done [<trigger>]` | Meldungen ohne Antwort als bearbeitet markieren |
| `cmu status [-m text \| --clear]` | Überblick; `-m` setzt die Statuszeile in der App |
| `cmu threads [--open] [--unanswered] [--file f]` / `cmu thread <id>` | Threads lesen; `--unanswered`: offen, mit einer abgeholten Nutzernachricht nach Claudes letzter Antwort (Claude schuldet eine Antwort) |
| `cmu search <query>` | Volltext über Nachrichten und Dokumente |
| `cmu log [--file f] [--limit n]` | Änderungsverlauf (Merge-Konflikte werden vermerkt) |
| `cmu open <datei>[#überschrift]` | App-URL eines Dokuments (und Abschnitts) ausgeben, als Link für den Nutzer |
| `cmu diff <rev>` / `cmu diff <datei> --unreported` | Diff einer Revision / der zuletzt gemeldeten Änderungen |

## Entwicklung

```sh
npm test            # vitest, einige Sekunden
npm run check       # tsc --noEmit + eslint
npm run e2e         # Playwright-Smoke-Test (baut dist/web bei Bedarf, startet einen Server auf Temp-Projekt)
# Fuzz-Test der Synchronisation, lange Variante (D36); mehrere Seed-Bereiche parallel möglich
CMU_FUZZ_SEEDS=1-200 CMU_FUZZ_OPS=100 npx vitest run test/server/fuzz-sync.test.ts --silent=false
CMU_DEV=1 bin/cmu serve --project <dir> --port 4791     # Server, akzeptiert den Vite-Origin (CMU_DEV_PORT, Standard 5173)
CMU_SERVER_URL=http://127.0.0.1:4791 npx vite           # Frontend mit Hot Reload, proxyt /api, /files, /collab
```

```
bin/cmu              Launcher
src/shared/          Editor-Schema, Markdown-Konvertierung, Yjs, Merge, API-Typen (Server und Web)
src/server/          HTTP-API, Hocuspocus, Dateispeicher, Watcher, SQLite, Trigger
src/cli/             dünner HTTP-Client, start/stop
src/web/             React-App (shell, editor, threads, history, tree, refs, links)
test/                vitest (shared, server, web) und e2e/ (Playwright)
skill/claude-md-ui/  SKILL.md für Claude-Sitzungen
docs/                SPEC.md (Vertrag), DECISIONS.md (Abweichungen)
```

## Grenzen und bekannte Lücken

- Ein Server, ein Projekt, nur `127.0.0.1`; keine Authentifizierung, kein Mehrbenutzerbetrieb über Rechner hinweg.
- Claude erfährt von deinem Tippen nur durch „Änderungen an Claude melden“ oder Senden.
- Formatierung wird beim ersten Bearbeiten normalisiert (siehe oben); Hartumbrüche in Absätzen gehen verloren.
- Autolink-Literale werden zu Links (D6). Ein führendes Leerzeichen in einer Überschrift wird als `&#x20;` geschrieben.
- Gleichzeitige Änderung desselben Absatzes durch dich und Claude: ein Wort-Merge versucht es, sonst bleiben
  beide Fassungen stehen (die externe nach deiner), ohne Konfliktmarken.
- Die Verbindung zum Server kann abreißen: die App zeigt „Verbindung zum Server verloren – wird neu verbunden“,
  getippter Text wird nachgereicht.
- Anker von Threads (Textzitat plus Yjs-Position) können bei starkem Umschreiben der Stelle verloren gehen;
  der Thread bleibt, wird aber als „Textstelle nicht mehr vorhanden“ geführt.
- Keine Dokumentvorlagen, keine Export-Funktion, kein Offline-Betrieb ohne Server.
