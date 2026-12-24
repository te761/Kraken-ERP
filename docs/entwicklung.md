# Entwickeln ohne Docker

Voraussetzungen: Node.js 22, PostgreSQL 16 mit Datenbank `erp` (Benutzer/Passwort `erp`).

```bash
cd apps/api && npm install && npm run dev     # API auf Port 3000
cd apps/web && npm install && npm run dev     # Oberfläche auf http://localhost:5173
```

Anmeldung lokal: `admin@example.com` / `admin1234`.

Tests (brauchen eine leere Datenbank `erp_test`, die bei jedem Lauf zurückgesetzt wird):

```bash
cd apps/api && npm test
```

Alles auf einmal wie in der CI (API mit Datenbank, Automatisierungen, Import, Betrieb, E-Rechnungsprüfung mit Python): `scripts/test.sh`
(`scripts/test.sh api` nur die API-Tests). Den ganzen Container-Stapel mit Zufallsgeheimnissen starten und von außen prüfen
(Gesundheit, Startseite mit CSP, WebAssembly des Barcode-Scanners komprimiert, Webformulare der Automatisierungen kommen bei der API an), danach wieder entfernen: `scripts/smoke.sh` (braucht Docker).
Browser-Tests (Anmelden, Anlegen in jedem Bereich, Auftrag bis Rechnung, Editoren, dazu fünf Rollen mit ihren echten Rechten – Baustelle am Handy, Büro am Rechner): `scripts/e2e.sh` – braucht eine Datenbank `erp_e2e`,
die bei jedem Lauf geleert und mit den Demodaten gefüllt wird, und einmalig `npx playwright install chromium` in `apps/web`.
`e2e/funkloch.spec.ts` prüft schlechte Verbindung: ohne Netz, Antwort verloren, Server startet neu, Seite neu geladen.
Neue Bereiche sind beim Anlegen automatisch dabei, neue Menüpunkte bei den Rollen (`e2e/rollen.spec.ts`: nichts Angebotenes darf der
Server ablehnen, am Handy ragt nichts über den Rand); einzelne Tests mit `scripts/e2e.sh rechnung`.
Alles läuft bei jedem Push auf `main` und bei Pull Requests (`.github/workflows/test.yml`); `npm audit` ist dort nur ein Hinweis.

# Aufbau

```
apps/api/src
  db/schema.ts        Tabellen (Drizzle ORM) – eine Quelle für Datenbank und Typen
  db/seed.ts          Grunddaten: Rollen, Nummernkreise, Einheiten, Administrator
  models/*.ts         Modell-Definitionen: Felder, Beschriftungen, Geschäftsregeln
  core/               generische API, Validierung, Rechte, Mandanten, Verlauf
  auth/               Anmeldung, Token, Passwort-Hashing
apps/web/src
  pages/              Startseite, Liste, Formular, Anmeldung
  components/         Felder, Verknüpfungen, Verlauf, Navigation
```

## Das Prinzip: Modelle beschreiben, nicht programmieren

Wie in Odoo wird jedes Fachobjekt einmal beschrieben. API, Validierung, Rechte, Mandantentrennung, Änderungsprotokoll, Listen- und Formularansicht entstehen daraus automatisch. Fachlogik steckt in `hooks` (vor dem Anlegen, vor dem Ändern, nach dem Anlegen) – das ist der Ersatz für Odoo-Automatisierungsregeln und Serveraktionen.

**Neues Modell anlegen** (Beispiel: Fahrzeuge):

1. Tabelle in `apps/api/src/db/schema.ts` ergänzen
2. Definition in `apps/api/src/models/fleet.ts` schreiben (Vorlage: `models/hr.ts`)
3. In `apps/api/src/models/index.ts` registrieren
4. `cd apps/api && npm run db:generate` erzeugt die Migration in `drizzle/`
5. Neu starten – Menüpunkt, Liste, Formular und Rechte sind da

Feldtypen: `char`, `text`, `email`, `phone`, `url`, `int`, `money`, `bool`, `date`, `datetime`, `selection`, `multiselect`, `many2one`, `many2many`, `one2many`, `password`.

## Was schon eingebaut ist

- **Rechte:** Rollen mit Rechten je Modell (Lesen/Anlegen/Bearbeiten/Löschen); wirken sofort ohne Neuanmeldung
- **Mehrere Unternehmen:** Datensätze mit `company_id` sind nur für Benutzer dieses Unternehmens sichtbar; leer = für alle
- **Archivieren statt Löschen** für Stammdaten; Löschen nur, wenn nichts mehr darauf verweist
- **Änderungsprotokoll** jeder Anlage/Änderung mit Benutzer, Zeit, alt → neu (Grundlage für GoBD)
- **Nummernkreise** atomar vergeben: Kontaktnummer, Personalnummer, DATEV-Debitoren (ab 10000) und -Kreditoren (ab 70000)
- **IBAN-Prüfung** (Prüfziffer), Straße und Hausnummer getrennt beim Mitarbeiter (für LODAS)
- Anmeldung mit Schutz gegen Passwort-Raten, Passwörter mit scrypt gehasht
- **Listen:** Spalten ein-/ausblenden (jedes Feld), Breite ziehen (Doppelklick setzt zurück), Einstellungen bleiben im Browser gespeichert
- **Mehrfachauswahl:** markierte Datensätze exportieren, archivieren, wiederherstellen oder löschen
- **Export** jeder Liste (unter „Mehr“) nach Excel oder CSV (für deutsches Excel: Semikolon, Komma, Umlaute) mit aktueller Suche und Spaltenauswahl. Einheitspreise und Mengen behalten alle gespeicherten Nachkommastellen, Zeitpunkte stehen in deutscher Zeit. Über 20.000 Datensätze meldet der Export, statt still abzuschneiden: dann filtern und in Teilen exportieren
- **Listen auf dem Handy:** je Datensatz eine Karte mit den ersten ausgefüllten Spalten, Sortierung über das Feld darüber
- **Ungespeicherte Eingaben:** Das Formular fragt nach, bevor man es verlässt. Was während des Speicherns weiter eingegeben wird, bleibt stehen
- **Störungen:** Antwortet der Server kurz nicht (z. B. beim Update), bleibt die Sitzung bestehen und die Oberfläche macht von selbst weiter. Lässt sich eine Seite nicht anzeigen, bleibt das Menü bedienbar
- **Drucken:** Stammdatenblatt jedes Datensatzes als PDF nach DIN 5008 mit Firmenbriefkopf. Register, Geschäftsführung und Bank pflegt man unter Einstellungen › Unternehmen

Welche Bibliotheken unter welchen Lizenzen verwendet werden: [BIBLIOTHEKEN.md](../BIBLIOTHEKEN.md).

