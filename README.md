# ERP

Eigenes ERP als Ablösung für Odoo 18. Stand: **Fundament & Stammdaten** – Unternehmen, Benutzer/Rollen/Rechte, Kontakte mit Ansprechpartnern und Bankverbindungen, Mitarbeiter und Abteilungen, Produkte mit Kategorien und Einheiten, Nummernkreise, Änderungsprotokoll.

## Starten mit Docker

```bash
cp .env.example .env        # Passwörter und Schlüssel eintragen
docker compose up -d --build
```

Danach ist die Oberfläche unter `http://<server>:8080` erreichbar. Beim ersten Start legt das System das Unternehmen und den Administrator aus der `.env` an. Datenbank-Migrationen laufen bei jedem Start automatisch.

| Dienst | Inhalt |
| --- | --- |
| `db` | PostgreSQL 16, Daten im Volume `pgdata` |
| `api` | Backend (Node.js/NestJS), nur intern erreichbar |
| `web` | Oberfläche (React) hinter nginx, leitet `/api` an das Backend weiter |

**Backup:** `docker compose exec db pg_dump -U erp erp > backup_$(date +%F).sql`
**Zurückspielen:** `docker compose exec -T db psql -U erp erp < backup.sql`

Für den Betrieb im Internet gehört ein Reverse-Proxy mit HTTPS davor (z. B. Caddy oder Traefik).

## Daten aus Odoo übernehmen

Der Import übernimmt Kontakte (mit Ansprechpartnern und Bankkonten), Abteilungen, Mitarbeiter, Produktkategorien, Produkte, Fahrzeuge, Aufgabenphasen, Projekte, Aufgaben und die Einsatzplanung (Studio-Objekt `x_assignment`). Jeder Datensatz durchläuft dieselbe Prüfung wie eine Eingabe in der Oberfläche; im Verlauf steht „Odoo-Import“. Ein erneuter Lauf aktualisiert nur, was sich in Odoo geändert hat – Odoo und ERP können also eine Weile parallel laufen.

```bash
# Demodaten (fiktiver Netzbau-Betrieb: 44 Kontakte, 21 Mitarbeiter, 30 Produkte, 6 Projekte, 30 Aufgaben,
# 145 Einsätze über zwei Wochen – Termine werden in die aktuelle Woche verschoben)
docker compose exec api node dist/importer/cli.js --demo

# Live aus Odoo (API-Schlüssel: in Odoo unter Mein Profil › Kontosicherheit › Neuer API-Schlüssel)
docker compose exec -e ODOO_URL=https://firma.odoo.com -e ODOO_DB=firma \
  -e ODOO_USER=import@firma.de -e ODOO_API_KEY=… api node dist/importer/cli.js --odoo

# Aus CSV-Exporten (Odoo: Liste › Exportieren › „Importkompatibler Export“, Datei je Modell, z. B. res.partner.csv)
docker compose cp ./odoo-export api:/tmp/odoo-export
docker compose exec api node dist/importer/cli.js --csv /tmp/odoo-export
```

Am Ende steht ein Bericht: neu, geändert, unverändert, Fehler – und für jeden nicht übernommenen Datensatz der Grund (z. B. ungültige IBAN). Die Demodaten enthalten absichtlich eine falsche IBAN, damit man das sieht. `--report bericht.json` speichert den Bericht, `--strict` beendet mit Fehlercode, sobald etwas nicht übernommen wurde.

Abbildung der Odoo-Felder (u. a.):

| Odoo | ERP |
| --- | --- |
| `l10n_de_datev_identifier_customer` / `l10n_de_datev_identifier` | Debitoren- / Kreditorennummer |
| `customer_rank`, `supplier_rank` | Kunde, Lieferant |
| `property_payment_term_id` | Zahlungsziel in Tagen |
| `x_studio_personnel_number` (sonst `registration_number`) | Personalnummer |
| `private_street_name` + `private_street_number` (sonst aus `private_street` getrennt) | Straße, Hausnummer |
| `employee_type`, `x_studio_weekly_hours` | Beschäftigungsart |
| `type` + `is_storable` | Produktart |
| `project.task.user_ids` (Benutzer) | Ausführende (Mitarbeiter mit diesem Benutzer) |
| `x_studio_grid_operator`, `x_studio_voucher_number`, `x_studio_object_ref`, `x_studio_nvp_*` … | Hausanschluss-Felder der Aufgabe |
| `x_assignment`: Mitarbeiter, Projekt, Fahrzeug, Start/Ende (sonst Datum → 7–16 Uhr), Label | Einsatz |
| `taxes_id` | Umsatzsteuersatz |

Nummernkreise laufen nach dem Import hinter den höchsten Odoo-Nummern weiter. Benutzerkonten werden bewusst nicht übernommen.

## Entwickeln ohne Docker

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

## Aufbau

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

### Das Prinzip: Modelle beschreiben, nicht programmieren

Wie in Odoo wird jedes Fachobjekt einmal beschrieben. API, Validierung, Rechte, Mandantentrennung, Änderungsprotokoll, Listen- und Formularansicht entstehen daraus automatisch. Fachlogik steckt in `hooks` (vor dem Anlegen, vor dem Ändern, nach dem Anlegen) – das ist der Ersatz für Odoo-Automatisierungsregeln und Serveraktionen.

**Neues Modell anlegen** (Beispiel: Fahrzeuge):

1. Tabelle in `apps/api/src/db/schema.ts` ergänzen
2. Definition in `apps/api/src/models/fleet.ts` schreiben (Vorlage: `models/hr.ts`)
3. In `apps/api/src/models/index.ts` registrieren
4. `cd apps/api && npm run db:generate` erzeugt die Migration in `drizzle/`
5. Neu starten – Menüpunkt, Liste, Formular und Rechte sind da

Feldtypen: `char`, `text`, `email`, `phone`, `url`, `int`, `money`, `bool`, `date`, `datetime`, `selection`, `multiselect`, `many2one`, `many2many`, `one2many`, `password`.

### Was schon eingebaut ist

- **Rechte:** Rollen mit Rechten je Modell (Lesen/Anlegen/Bearbeiten/Löschen); wirken sofort ohne Neuanmeldung
- **Mehrere Unternehmen:** Datensätze mit `company_id` sind nur für Benutzer dieses Unternehmens sichtbar; leer = für alle
- **Archivieren statt Löschen** für Stammdaten; Löschen nur, wenn nichts mehr darauf verweist
- **Änderungsprotokoll** jeder Anlage/Änderung mit Benutzer, Zeit, alt → neu (Grundlage für GoBD)
- **Nummernkreise** atomar vergeben: Kontaktnummer, Personalnummer, DATEV-Debitoren (ab 10000) und -Kreditoren (ab 70000)
- **IBAN-Prüfung** (Prüfziffer), Straße und Hausnummer getrennt beim Mitarbeiter (für LODAS)
- Anmeldung mit Schutz gegen Passwort-Raten, Passwörter mit scrypt gehasht
- **Listen:** Spalten ein-/ausblenden (jedes Feld), Breite ziehen (Doppelklick setzt zurück), Einstellungen bleiben im Browser gespeichert
- **Mehrfachauswahl:** markierte Datensätze exportieren, archivieren, wiederherstellen oder löschen
- **Export** jeder Liste nach Excel oder CSV (für deutsches Excel: Semikolon, Komma, Umlaute) mit aktueller Suche und Spaltenauswahl
- **Drucken:** Stammdatenblatt jedes Datensatzes als PDF nach DIN 5008 mit Firmenbriefkopf. Register, Geschäftsführung und Bank pflegt man unter Einstellungen › Unternehmen

Welche Bibliotheken unter welchen Lizenzen verwendet werden: [BIBLIOTHEKEN.md](BIBLIOTHEKEN.md).

### Projekte, Aufgaben, Einsatzplanung (Stufe 3)

- **Projekte** mit Auftraggeber, Projektleitung, Status, Kostenstelle und optionaler Kurzbezeichnung für die Plantafel.
- **Aufgaben** als Board nach Phasen (Karten ziehen oder Alt + ← / →) oder als Liste. Neue Aufgaben bekommen eine Nummer (A-00001), die erste Phase, den Kunden des Projekts und die Baustellenadresse des Kunden. Felder für Hausanschlüsse wie in Odoo: Netzbetreiber, Belegnummer, EQ_NA, NVP-Status, Anschlusszusage, Angebotsdaten, Besuchsdauer, Ankunftsfenster.
- **Plantafel:** Mitarbeiter als Zeilen, Einsätze als Balken, Woche/Tag/2 bzw. 4 Wochen, Filter nach Abteilung. Ziehen verschiebt (auch zu einem anderen Mitarbeiter), am Rand ziehen ändert die Dauer, Doppelklick legt einen Einsatz 7–16 Uhr an. Überschneidungen werden rot markiert: dieselbe Person doppelt oder ein Fahrzeug gleichzeitig auf zwei verschiedenen Projekten (eine Kolonne im selben Fahrzeug ist kein Konflikt).
- Wie die Odoo-Automatisierungen: Ein Einsatz übernimmt das Projekt seiner Aufgabe und die Kurzbezeichnung des Projekts als Label; wird das Projekt gewechselt, zieht ein automatisches Label mit, ein selbst eingetragenes bleibt.
- **Fahrzeuge** als Grundlage; Wartung, Karten und Übergaben folgen in Stufe 7.
- Rolle **Disposition**: plant Projekte, Aufgaben und Einsätze, sieht Stammdaten nur lesend.

### Außendienst (Stufe 4, erster Teil)

- **Mein Tag** (mobil zuerst): eigene Einsätze des Tages mit Kolonne, Fahrzeug, Baustellen, Route und direktem Weg zum Bautagesbericht. Disposition kann jeden Mitarbeiter auswählen.
- **Bautagesbericht** zur Aufgabe: Kolonne, Arbeitszeit, Pause, Wetter, ausgeführte Arbeiten, Behinderungen, Leistungen und Material (Grundlage fürs Aufmaß), Fotos. **Unterschreiben** mit Finger oder Stift; danach ist der Bericht gesperrt – keine Änderung, keine neuen Fotos, kein Löschen. PDF nach DIN 5008 mit Fotos und Unterschrift.
- Rolle **Monteur**: Berichte erfassen, Aufgaben und Einsätze nur lesen.

### Für alle Bereiche

- **Fotos und Dateien** an jedem Datensatz; Fotos werden vor dem Hochladen auf 1600 px verkleinert. Kaputte Bilddateien verhindern keinen Ausdruck; HTML/SVG werden nie im Browser angezeigt, nur heruntergeladen.
- **Notizen** im Verlauf jedes Datensatzes (Ersatz für den Odoo-Chatter).
- **Aktionen** als Knopf mit Eingabedialog (z. B. „Unterschreiben“), mit Rechteprüfung und Verlaufseintrag; Datensätze können sich nach einer Aktion sperren.

## Fahrplan zur Odoo-Ablösung

Reihenfolge so gewählt, dass jede Stufe für sich nutzbar ist und Odoo schrittweise abgeschaltet werden kann.

| Stufe | Inhalt | Ersetzt in Odoo |
| --- | --- | --- |
| 1 ✔ | Fundament, Stammdaten, Export, DIN-5008-PDF | Kontakte, Mitarbeiter-Stamm, Produkte, Benutzer |
| 2 | ✔ Odoo-Import für Stammdaten (API und CSV) · offen: Dateianhänge, Notizen/Aktivitäten | Chatter, Dokumente (Grundfunktion) |
| 3 ✔ | Projekte, Aufgaben (Board), Einsatzplanung (Plantafel), Fahrzeuge · offen: Abwesenheiten auf der Plantafel, Kartenansicht | Projekt, Planung, Einsatzplanung (Studio) |
| 4 ◐ | ✔ Mein Tag, Bautagesbericht mit Fotos und Unterschrift · offen: Hausanschlusskontrolle, Netzbetreiber-Beleg, PSA, Risikoanalyse, offline | Studio-Worksheets |
| 5 | Aufmaß → Prüfung → Auftrag → Rechnung, Angebote, Aufträge, PDF nach DIN 5008 | Verkauf, LHInvoice |
| 6 | Einkauf mit Freigabegrenzen, Lager mit Barcode, Großhändler-Schnittstelle | Einkauf, Lager, Approvals |
| 7 | Fuhrpark, Übergabeprotokolle, Tank-/Servicekarten, Arbeitssicherheit, Unfälle | Fuhrpark, Studio-Objekte |
| 8 | Zeiterfassung, Anwesenheit, Urlaub, Spesen/Verpflegungspauschalen | HR-Module |
| 9 | Rechnungsausgang/-eingang, E-Rechnung (XRechnung/ZUGFeRD), DATEV-Export, Mahnwesen | Buchhaltung (Belegseite) |
| 10 | Lohn: Export nach DATEV LODAS statt eigener Lohnabrechnung | Payroll |

Empfehlung: Finanzbuchhaltung und Lohnabrechnung nicht selbst nachbauen, sondern sauber an DATEV übergeben (Stufen 9 und 10). Das erspart Zertifizierungs- und Haftungsfragen.
