# Mitmachen bei Kraken

Danke, dass du Kraken verbessern willst! Issues und Pull Requests sind willkommen – auf **Deutsch oder Englisch**.

*English: see [Contributing (English)](#contributing-english) below.*

## Bevor du anfängst

- **Sicherheitslücken** bitte nicht als Issue melden, sondern vertraulich wie in [SECURITY.md](SECURITY.md) beschrieben.
- **Fehler und Wünsche:** zuerst in den [Issues](../../issues) suchen, dann über die Vorlagen ein neues anlegen.
- **Größere Änderungen** (neues Modul, neue Abhängigkeit, Änderung am Datenmodell) bitte vorher in einem Issue
  abstimmen – das spart doppelte Arbeit.
- **Keine echten Daten:** keine Kundendaten, Namen, Adressen, Zugangsdaten oder Firmeninterna in Code, Tests,
  Screenshots oder Issues. Beispieldaten sind erfunden (`example.com`, „Muster GmbH“).

## Entwicklungsumgebung

Voraussetzungen: Node.js 22, PostgreSQL 16, für den kompletten Testlauf Python 3 und für `scripts/smoke.sh` Docker.
Einrichtung und Aufbau des Codes: [docs/entwicklung.md](docs/entwicklung.md).

```bash
cd apps/api && npm install && npm run dev     # API auf Port 3000
cd apps/web && npm install && npm run dev     # Oberfläche auf http://localhost:5173
```

## Tests

```bash
scripts/test.sh          # alles wie in der CI (braucht eine leere Datenbank erp_test)
scripts/test.sh api      # nur die API-Tests
scripts/e2e.sh           # Browser-Tests (braucht eine Datenbank erp_e2e, siehe docs/entwicklung.md)
cd apps/web && npm run build   # Typprüfung und Build der Oberfläche
```

Jeder Pull Request läuft durch die CI (API-Tests mit PostgreSQL, Web-Build, Container-Stapel, CodeQL). Ein Pull Request
wird nur zusammengeführt, wenn alle Prüfungen grün sind.

## Regeln für Code

- **Sprache:** Code-Bezeichner wie im bestehenden Code; Kommentare, Oberfläche und Dokumentation auf **Deutsch**.
  Neue Texte in der Oberfläche bitte auf Deutsch (eine englische Übersetzung im Pull Request hilft beim Prüfen).
- **Branchenneutral:** Begriffe einer bestimmten Branche gehören in Vorlagenpakete (`apps/api/packages/`), nicht in den
  Code – ein Test prüft das ([docs/module/branchenneutral.md](docs/module/branchenneutral.md)).
- **Datenbank:** Schema in `apps/api/src/db/schema.ts` ändern, dann `npm run db:generate` – die erzeugte Migration in
  `drizzle/` mit einchecken. Bestehende Migrationen nie ändern.
- **Rechte und Mandanten:** neue Endpunkte prüfen Rechte und Unternehmen wie die vorhandenen (`core/`); dafür gibt es
  Tests in `apps/api/test/`.
- **Tests:** neue Funktionen und behobene Fehler bekommen einen Test.
- **Eingaben von außen** (Mails, Importe, Abfrageparameter, SQL der Dashboards): keine Suchmuster, die bei langen
  Texten zurückverfolgen müssen (z. B. `.*?` direkt vor `[\w.]+`) – solche Texte mit `indexOf` zerlegen. HTML mit
  `htmlToText`/`cleanHtml` aus `core/html.ts` umwandeln, nicht mit eigenen Suchmustern. Fehler ins Protokoll nur über
  `errText` bzw. auf der Kommandozeile `errLine` (`core/logsafe.ts`), damit keine Datenwerte darin landen.
- **Abhängigkeiten:** nur mit Begründung, mit freier Lizenz, die zur AGPL-3.0 passt; in
  [BIBLIOTHEKEN.md](BIBLIOTHEKEN.md) eintragen.
- **Dokumentation:** sichtbare Änderungen in `docs/` beschreiben.

## Commits und Pull Requests

- Ein Pull Request pro Thema, möglichst klein.
- Commit-Nachricht: kurze Zusammenfassung in der ersten Zeile (z. B. „Lager: Inventur sperrt neue Artikel“), bei Bedarf
  Details darunter; Issue-Nummer als `(#12)` oder `Fixes #12`.
- Die Checkliste in der Pull-Request-Vorlage ausfüllen.

## Lizenz

Kraken steht unter der [GNU AGPL-3.0](LICENSE). Mit einem Pull Request erklärst du, dass du das Recht hast, den Beitrag
einzureichen, und dass er unter derselben Lizenz veröffentlicht wird.

## Verhalten

Für alle Beteiligten gilt der [Verhaltenskodex](CODE_OF_CONDUCT.md).

---

## Contributing (English)

Thanks for helping! Issues and pull requests are welcome in **English or German**.

- **Security issues:** do not open a public issue – report them privately as described in [SECURITY.md](SECURITY.md).
- **Bigger changes** (new module, new dependency, data model changes): please discuss them in an issue first.
- **No real data:** no customer data, names, credentials or company internals in code, tests, screenshots or issues.
- **Setup:** Node.js 22 and PostgreSQL 16, see [docs/entwicklung.md](docs/entwicklung.md).
- **Tests:** `scripts/test.sh` runs everything like the CI (needs an empty database `erp_test`), `scripts/e2e.sh` the browser tests (database `erp_e2e`); the web app is checked
  with `cd apps/web && npm run build`. All CI checks must pass before a pull request is merged.
- **Code:** comments, user interface and docs are **German** – please keep new user-facing text in German. Industry-specific
  terms belong in template packages, not in the code (a test enforces this). Schema changes go through
  `npm run db:generate`; never edit existing migrations. New features and bug fixes need a test.
- **Untrusted input** (mail, imports, query parameters, dashboard SQL): no regular expressions that backtrack on long input;
  convert HTML with `core/html.ts`; log errors only through `errText`/`errLine` (`core/logsafe.ts`).
- **Dependencies:** only with a reason and a license compatible with AGPL-3.0; list them in [BIBLIOTHEKEN.md](BIBLIOTHEKEN.md).
- **License:** by opening a pull request you confirm you have the right to submit it and that it is published under the
  [GNU AGPL-3.0](LICENSE).
- **Conduct:** see the [Code of Conduct](CODE_OF_CONDUCT.md).
