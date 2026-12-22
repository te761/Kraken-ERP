<p align="center">
  <img src="apps/web/public/favicon.svg" alt="Kraken-Logo: lila Krake" width="140">
</p>

<h1 align="center">Kraken</h1>

**Kraken** ist ein ERP für Handwerks- und Netzbaubetriebe – viele Arme, ein Kopf: Stammdaten, Projekte, Einsatzplanung, Außendienst und Faktura in einem System. Daten aus Odoo lassen sich übernehmen. Abläufe automatisieren Administratoren und Prozessverantwortliche ohne Programmierung mit **Automatisierungen** (Auslöser, Bedingungen, Aktionen – direkt in Kraken).

*English: see [About Kraken (English)](#about-kraken-english) below.*

## Einblicke

| Startseite | Dashboard „Geschäftsführung“ |
| --- | --- |
| ![Startseite mit allen Apps und offenen Aufgaben](docs/bilder/startseite.png) | ![Dashboard mit Umsatz, Auftragsbestand und Pipeline](docs/bilder/dashboard.png) |

| Automatisierung ohne Programmierung | „Mein Tag“ auf dem Handy |
| --- | --- |
| ![Regel: Bestellung bestellt – E-Mail mit PDF an den Lieferanten](docs/bilder/automatisierung.png) | <img src="docs/bilder/mein-tag.png" alt="Mein Tag: Stempeln und Einsätze des Tages auf dem Handy" width="260"> |

Alle Bilder zeigen die erfundenen [Demodaten](docs/demodaten.md).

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
| `gotenberg` | Umwandlung Word/Excel/PowerPoint → PDF für QM-Dokumente, nur intern erreichbar |

## Dokumentation

**Betrieb und Einrichtung**
- [Betrieb: Sicherung, Wiederherstellung, Update](docs/betrieb.md)
- [Einrichtung: E-Mail-Eingang, Stempel-Kiosk, Benachrichtigungen, Anmeldung über AD/LDAP/Entra, Zwei-Faktor-Anmeldung](docs/einrichtung.md)
- [Daten aus Odoo übernehmen](docs/odoo-import.md) · [Demodaten](docs/demodaten.md)

**Entwicklung**
- [Mitmachen](CONTRIBUTING.md) · [Verhaltenskodex](CODE_OF_CONDUCT.md)
- [Entwickeln, Aufbau, Modelle beschreiben](docs/entwicklung.md) · [Bibliotheken und Lizenzen](BIBLIOTHEKEN.md)
- [Branchenneutral: eigene Felder und Bereiche, Formulare und Listen anpassen, Freigaberegeln, Druckvorlagen, Dokumentvorlagen, Vorlagenpakete, Module](docs/module/branchenneutral.md) · [Automatisierungen ohne Programmierung](docs/module/automatisierungen.md)

**Funktionen je Bereich**
- [Projekte, Aufgaben, Einsatzplanung](docs/module/projekte-einsatzplanung.md) · [Nachkalkulation je Projekt](docs/module/nachkalkulation.md) · [Abnahme und Mängel (Gewährleistung)](docs/module/abnahme-maengel.md) · [Genehmigungen und Auskünfte](docs/module/genehmigungen.md) · [Geschäftsbereiche, Projektvorlagen, Geräte](docs/module/geschaeftsbereiche-vorlagen.md)
- [Vertrieb](docs/module/vertrieb.md) · [Gegliederte Angebote und GAEB](docs/module/gaeb.md) · [Angebotskalkulation](docs/module/angebotskalkulation.md) · [Nachträge](docs/module/nachtraege.md) · [Lieferantenpreise und Datanorm](docs/module/lieferantenpreise-datanorm.md) · [Meldebestände und Nachbestellen](docs/module/meldebestaende.md) · [Preislisten und Textbausteine](docs/module/preislisten-textbausteine.md) · [Serviceverträge](docs/module/servicevertraege.md) · [SEPA-Lastschrift](docs/module/sepa-lastschrift.md) · [SEPA-Überweisung (Zahlungsläufe)](docs/module/sepa-ueberweisung.md) · [Sicherheitseinbehalt, Bürgschaften und Bauabzugsteuer](docs/module/sicherheiten-bauabzugsteuer.md)
- [Qualitätsmanagement](docs/module/qualitaetsmanagement.md) · [Schulungen (LMS)](docs/module/schulungen.md) · [Tickets](docs/module/tickets.md) · [Prüfungen der Arbeitsmittel (DGUV V3)](docs/module/pruefungen-arbeitsmittel.md) · [Führerscheinkontrolle](docs/module/fuehrerscheinkontrolle.md)
- [Suche und Dubletten](docs/module/suche-und-dubletten.md) · [Dashboards](docs/module/dashboards.md) · [Für alle Bereiche](docs/module/fuer-alle-bereiche.md) · [Datenschutz: Auskunft, Anonymisieren, Löschfristen](docs/module/datenschutz.md) · [Kalender-Abos (Outlook, Google, Handy)](docs/module/kalender-abo.md)

**Hinweise**
- [Korrekturen aus der Logik-Prüfung](docs/logik-pruefung.md)

## About Kraken (English)

**Kraken** is a self-hosted ERP for trade and utility-construction businesses (civil works, network and service-connection
construction, field service): master data, projects, scheduling, field service and invoicing in one system. The user
interface and the documentation are **in German**, and several features are built for German law and German tools.

**What it covers**
- Projects, tasks, a planning board for crews and vehicles, site reports with photos and signatures, forms, project
  profitability (revenue against labour, material, subcontractors and expenses)
- Sales (leads), structured quotes with titles and long texts, GAEB DA XML tender import (X83) and bid export (X84),
  customer price lists (fixed prices, discounts, markups, quantity breaks, per category, with validity) applied to
  quotes, invoices and contracts, text snippets with default intro and closing texts and placeholders filled at print time,
  orders, invoicing incl. measurement-based billing, e-invoices (XRechnung), dunning, DATEV export,
  SEPA direct debit, SEPA payment runs for supplier invoices (pain.001, with cash discount), service contracts,
  bank statement import (camt.053), retention money and guarantee bonds on customer and supplier invoices,
  German construction withholding tax (Bauabzugsteuer, 15 %) with exemption certificates and monthly returns
- Acceptance and defects: acceptance request letter with deadline, acceptance protocol with reservations and signature,
  deemed acceptance after the deadline (§ 640 BGB), warranty end per VOB/B or BGB that extends retention money and sets
  guarantee return dates; defects with deadlines, subcontractor recourse letter, limitation per defect and reminders
- Quote costing: costing schemes (average wage, site and general overheads, risk and profit per cost type), direct costs
  per quote line (labour hours, materials, equipment, subcontractors) with defaults from the product, calculated unit
  price and contribution margin, price sheets modelled on the German tender forms 221/223; frozen on award
- Change orders: announcement and delay notice letters, change order offer with response deadline, approved items added
  to the order under their own heading; reminders for late announcements and unanswered offers
- Permits per project (utility-line information, traffic orders, road-opening permits, building permits …) with authority,
  reference, validity and conditions; jobs on the planning board are flagged when a required permit is missing, rejected
  or does not cover their dates; reminders before expiry and for upcoming jobs without a valid permit
- Purchasing and stock (locations, cable pieces, inventory), supplier prices with Datanorm 4 import (wholesaler catalogs,
  discount groups), reorder points per warehouse and vehicle with purchase suggestions grouped by supplier and van
  refills from the warehouse, fleet with driving licence checks (licence classes incl. implied classes, check interval,
  drivers without a valid check cannot be assigned to vehicles, reminders), time tracking (app and kiosk), leave, expenses,
  payroll export (DATEV LODAS)
- Quality management, training (LMS, SCORM), helpdesk tickets, dashboards, custom fields and industry template packages
- Equipment inspections (DGUV V3, BetrSichV): register of power tools, cable reels, RCDs, ladders, lifting gear and fall
  protection with inspection intervals, serial test entry with measured values checked against DIN EN 50699 limits,
  QR labels, test reports as PDF, reminders, and overdue or defective items blocked from being handed out
- GDPR tools: data subject access export (HTML, JSON and files as ZIP), anonymisation of contacts, employees and requests
  that keeps invoices and bookings for the German retention periods (archived PDF copies), monthly deletion suggestions, audit log
- Calendar subscriptions (ICS): your own assignments, leave, deadlines and appointments, or any calendar view with its
  filters, in Outlook, Google Calendar or on the phone; secret per-user links, permissions checked on every fetch
- Sign-in via Active Directory/LDAP or OpenID Connect (e.g. Microsoft Entra), two-factor sign-in with an authenticator app (TOTP, recovery codes, required per role), optional modules per company
- Import from Odoo (API or CSV), with a mapping file for your own Studio fields ([docs/odoo-import.md](docs/odoo-import.md))
- Automation rules without code, built into the app (similar to Odoo Studio's automation rules): triggers on create,
  change, status change, schedules (per record, as a summary or grouped per person) and public web forms; conditions;
  actions to notify, add a note, send an e-mail with PDF, set fields, create a record, press a button or look up records;
  placeholders, a test run, a run log and loop protection. Rules act with the rights of the person who set them up
- Form and list editor for administrators (like Odoo Studio): drag fields between sections, add sections and custom
  fields, rename, hide, make required, show only when another field matches, default values; list columns and default
  sort. Required fields and defaults also apply to the API, imports and automation rules
- Custom areas without code (like creating an app in Odoo Studio): e.g. "inspection reports" in the projects menu or a
  new menu of its own, with optional numbering, a board by phases, a calendar and a responsible person; fields are added
  in the form editor. Rights per role, history, notes, files, search, export, PDF, dashboards and automation rules work
  as for built-in areas. A link field can show its records as a list on the linked record (e.g. reports on the project)
- Approval rules (like Odoo Studio's approval rules): a button, e.g. "Order" on purchase orders above 5,000 €, needs
  approval by a role or person first; conditions as in automation rules, four-eyes principle, notifications, an
  approval bar on the record (request, approve, reject, withdraw) and an approvals inbox. Applies to bulk actions and
  automation rules too; an approval is used up when the button runs and lapses when the record changes
- Print layouts without code: logo, colours, font, header and footer for all letters; columns, details and blocks of quotes,
  order confirmations, invoices and purchase orders incl. custom fields, with live preview; legally required details stay locked
- Own PDF documents for any area without code, e.g. an inspection report for a custom area: text with placeholders, fields,
  tables with totals, photos, signature lines, conditions, live preview; print from the record or attach in automation e-mails
- Native Android and iOS apps (to be published separately)

**Stack:** NestJS (Node.js) and PostgreSQL 16 with Drizzle ORM, React web app with offline support, all in Docker
Compose.

**Quick start:** `cp .env.example .env`, set the passwords and keys (production refuses to start with example values),
then `docker compose up -d --build` and open `http://<server>:8080`. The first start creates the company and the
administrator from `.env`; database migrations run on every start. Demo data: `docker compose exec api node
dist/demo/cli.js`. Tests: `scripts/test.sh` (needs PostgreSQL 16 with an empty database `erp_test`).

**Contributing:** issues and pull requests are welcome, in English or German ([CONTRIBUTING.md](CONTRIBUTING.md)). Code, comments and the user interface are
German; please keep new user-facing text in German. Report security issues privately as described in
[SECURITY.md](SECURITY.md).

**License and liability:** Kraken is free software under the **GNU AGPL-3.0** ([LICENSE](LICENSE)). It is provided
**"as is", without any warranty** – including correctness of calculations (invoices, taxes, payroll and time data) or
legal compliance – and the authors and contributors accept **no liability** for damage from its use, to the extent
permitted by law (AGPL-3.0, sections 15 and 16). Operating the system, backups, checking results and meeting legal
obligations are solely the operator's responsibility.

## Lizenz und Haftung

Kraken ist freie Software unter der **GNU Affero General Public License v3.0** ([LICENSE](LICENSE)). Wer Kraken verändert und anderen über ein Netzwerk zur Verfügung stellt, muss ihnen den Quelltext seiner Fassung anbieten (AGPL § 13).

**Ohne Gewähr und ohne Haftung:** Kraken wird so bereitgestellt, wie es ist, ohne jede ausdrückliche oder stillschweigende Gewährleistung – insbesondere nicht für Marktgängigkeit, Eignung für einen bestimmten Zweck, Richtigkeit von Berechnungen (z. B. Rechnungen, Steuern, Lohn- und Zeitdaten) oder Rechtskonformität (z. B. GoBD, DSGVO, Arbeitszeitrecht). Die Autoren und Mitwirkenden haften nicht für Schäden aus der Nutzung oder der Unmöglichkeit der Nutzung, soweit gesetzlich zulässig (AGPL §§ 15, 16). Betrieb, Datensicherung, Prüfung der Ergebnisse und die Einhaltung gesetzlicher Pflichten liegen allein beim Betreiber.

Sicherheitslücken bitte nicht öffentlich melden, sondern wie in [SECURITY.md](SECURITY.md) beschrieben.
