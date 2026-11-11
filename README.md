# Kraken

**Kraken** ist unser eigenes ERP als Ablösung für Odoo 18 – viele Arme, ein Kopf: Stammdaten, Projekte, Einsatzplanung, Außendienst und Faktura in einem System. Stand: Stufen 1–3 fertig, Außendienst (Stufe 4) und Faktura (Stufe 5) im ersten Ausbau.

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

## Rechnungseingang und Kundendienst per E-Mail einrichten

1. In Kraken unter Einstellungen › Unternehmen die Rechnungsadresse (z. B. `eingangsrechnungen@firma.de`) und die Kundendienst-Adresse (z. B. `service@firma.de`) eintragen.
2. In `.env`: `INBOX_SMTP_BIND` = Adresse des Servers im Firmennetz, am besten `INBOX_SMTP_USER`/`INBOX_SMTP_PASSWORD` setzen; `docker compose up -d`.
3. Im Mailserver (Exchange: Connector/Transportregel, Postfix: `transport_maps`) Mails an diese Adressen per SMTP an `server:2525` weiterleiten (mit der Anmeldung aus Schritt 2). Anhänge an die Rechnungsadresse werden Eingangsrechnungen, Mails an die Kundendienst-Adresse Tickets.

Kraken nimmt nur Mails an die eingetragenen Adressen an und nur von erlaubten Rechnern (`INBOX_SMTP_ALLOW`, Standard private Netze). Die Texterkennung läuft im API-Container (ein Scan braucht einige Sekunden); Mails werden erst gespeichert, dann bestätigt und danach verarbeitet – auch nach einem Neustart.

## Stempel-Kiosk mit RFID-Ausweisen einrichten

1. Einstellungen › Benutzer: Benutzer für das Gerät anlegen (z. B. „Kiosk Eingang Halle“), Rolle **Zeiterfassung (Terminal)** – darf nur stempeln. Dort „API-Schlüssel erzeugen“.
2. Am Tablet oder Bildschirm am Eingang `http://server:8080/kiosk` öffnen, Schlüssel und Gerätenamen eintragen. Am besten im Vollbild-/Kiosk-Modus des Browsers.
3. USB- oder Bluetooth-RFID-Leser anschließen, der die Ausweisnummer **wie eine Tastatur tippt** und mit Enter abschließt (die meisten 125-kHz- und 13,56-MHz-Leser können das ab Werk).
4. Bei jedem Mitarbeiter unter „Zeiterfassung“ die Ausweisnummer eintragen (am einfachsten: Ausweis an den Kiosk halten, die angezeigte unbekannte Nummer übernehmen). Leerzeichen, Groß/klein und führende Nullen spielen keine Rolle.

**Terminals mit eigenem Speicher** (z. B. an der Baustelle) buchen über `POST /api/attendance/badge` mit `{"badge":"…","at":"2026-11-05T06:58:00+01:00","device":"Tor 2"}` und demselben API-Schlüssel – höchstens 7 Tage zurück und in zeitlicher Reihenfolge. Der Kiosk macht das ohne Netz genauso: Buchungen werden im Gerät mit Uhrzeit gemerkt und übertragen, sobald das Netz wieder da ist.

## Benachrichtigungen per E-Mail einrichten

In `.env` den Mailserver der Firma eintragen (`MAIL_SMTP_HOST`, `MAIL_SMTP_PORT`, Anmeldung, `MAIL_FROM`) und `APP_URL` auf die Adresse von Kraken setzen; `docker compose up -d`. Danach wählt jeder Benutzer unter **Benachrichtigungen** (Glocke), ob er in der App, per E-Mail oder auf beiden Wegen Bescheid bekommt – optional an eine andere Adresse als sein Login. Administratoren können das auch am Benutzer einstellen. Ohne Mailserver landet alles in der App. Derselbe Mailserver verschickt Rechnungen und Mahnungen an Kunden (Absendername = Unternehmen, Antworten an dessen E-Mail-Adresse) – für die Zustellbarkeit SPF/DKIM für die Absenderdomain von `MAIL_FROM` einrichten.

## Daten aus Odoo übernehmen

Der Import übernimmt Kontakte (mit Ansprechpartnern und Bankkonten), Abteilungen, Mitarbeiter, Produktkategorien, Produkte, Fahrzeuge, Aufgabenphasen, Projekte, Aufgaben und die Einsatzplanung (Studio-Objekt `x_assignment`) sowie die Studio-Objekte für Fuhrpark und Arbeitssicherheit: Wartungstermine mit Stichwörtern, Unfallberichte, Begehungen mit Feststellungen und Phasen, Personenschäden mit Körperteilen und Phasen, Vorsorge – und das Lager: Lagerorte, Bestände und Kabelstücke (Eigenmodul `cable_roll`). Auswahlwerte aus Studio werden über ihren Text zugeordnet; was nicht passt, steht unter „Hinweise“ im Bericht. Erledigte Wartungstermine aus Odoo erzeugen keinen zweiten Folgetermin. Jeder Datensatz durchläuft dieselbe Prüfung wie eine Eingabe in der Oberfläche; im Verlauf steht „Odoo-Import“. Ein erneuter Lauf aktualisiert nur, was sich in Odoo geändert hat – Odoo und ERP können also eine Weile parallel laufen.

```bash
# Demodaten (fiktiver Netzbau-Betrieb: 44 Kontakte, 21 Mitarbeiter, 31 Produkte, 6 Projekte, 30 Aufgaben,
# 145 Einsätze über zwei Wochen – Termine werden in die aktuelle Woche verschoben –, Lager Musterstadt mit Regalen,
# Fächern, Fahrzeugbeständen und drei Kabelstücken)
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

**Lager aus Odoo:**

- **Lagerorte** (`stock.location`, `stock.warehouse`): interne Orte werden Lager › Regal › Fach mit ihrem Odoo-Barcode. Odoos Sichtorte („MSTD“, „Physische Lagerorte“) entfallen; der Bestandsort eines Odoo-Lagers heißt wie das Lager (z. B. „Musterstadt“, Kürzel MSTD) und übernimmt beim ersten Lauf das mitgelieferte Hauptlager. Andere interne Orte direkt unter einem Sichtort werden eigene Lager („MSTD – Eingang“). Steht ein Kennzeichen im Namen („Crafter MU-NB 401“), wird es das Fahrzeuglager. Lieferanten-, Kunden-, Inventur- und Ausschussorte zeigen auf die vorhandenen technischen Orte, Transit- und Fertigungsorte werden nicht übernommen.
- **Bestand** (`stock.quant`): Menge je Produkt und Platz, mehrere Lose zusammengefasst. Die Übernahme ist eine gebuchte Bewegung gegen „Inventurdifferenz“ („Übernahme aus Odoo …“) – nachvollziehbar wie jede andere Buchung. Ein erneuter Lauf bucht nur die Differenz; was in Odoo nicht mehr liegt, geht an den übernommenen Orten auf 0. **Bis zur Umstellung gilt damit Odoo für diese Orte** – danach den Import für das Lager nicht mehr laufen lassen. Negative Odoo-Bestände werden mit 0 übernommen, Dienstleistungen und unbekannte Produkte stehen unter „Hinweise“. Varianten (`product.product`) werden über ihre Vorlage zugeordnet, sonst über „[Referenz] Name“.
- **Kabelstücke** (`cable.roll`): Nummer, Kabel, Charge, ursprüngliche und Restlänge, Platz, Status. Das Zuschnittprotokoll (`cable.roll.cut.log`) steht als Text in der Notiz und bucht keinen Verbrauch nach – der ist im Odoo-Bestand schon enthalten. Am Produkt wird „Kabelstücke einzeln verfolgen“ übernommen.

Nummernkreise laufen nach dem Import hinter den höchsten Odoo-Nummern weiter (auch KP- für Kabelstücke). Benutzerkonten werden bewusst nicht übernommen.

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

### Geschäftsbereiche, Projektvorlagen und Geräte beim Kunden

Geschäftsbereiche, Projektvorlagen, Geräte-Arten und Steuerhinweise sind Daten. Das Vorlagenpaket „Energie & Netzbau“ bringt z. B. Netzbau, PV privat und Gewerbe, Ladestationen, Wärmepumpen, Zählerwechsel und Marktraumumstellung mit.
- **Geschäftsbereiche** (Einstellungen): sieben Bereiche sind angelegt und frei änderbar. Der Bereich geht von der Vorlage auf das Projekt über, von dort auf den Auftrag und weiter auf die Rechnung (Trigger). Jeder Bereich kann eine **DATEV-Kostenstelle** haben, sie steht im Buchungsstapel als KOST1, wenn das Projekt keine eigene hat.
- **Auswertung** (Faktura › Geschäftsbereiche): je Sparte aktive Projekte (mit überschrittenen Fristen), offene Angebote, Beauftragtes und noch nicht Berechnetes, Umsatz je Monat und Jahr sowie offene Posten.
- **Projektvorlagen mit Schritten** (Einstellungen › Projektvorlagen), angelegt sind PV privat, PV Gewerbe, Ladestation (Wallbox) und Wärmepumpe:
  - Ein Projekt mit Vorlage bekommt jeden Schritt als Aufgabe (Büro, Außendienst oder Meilenstein).
  - Fristen gibt es „x Tage ab Projektbeginn“ oder „x Tage nach Erledigung von Schritt …“, z. B. Marktstammdatenregister 30 Tage nach der Inbetriebnahme.
  - Die Datenbank setzt Folgefristen, sobald ein Schritt erledigt ist, und verschiebt Fristen mit dem Projektbeginn (außer von Hand geänderte).
  - Sie führt Fortschritt und nächste Frist am Projekt.
  - Erinnerung geht an Projektleitung und Zugewiesene: einmal am Vortag bzw. Fälligkeitstag, einmal wenn die Frist überschritten ist (täglicher Job, über die Benachrichtigungen).
  - Knopf „Erledigt“ an der Aufgabe.
- **Geräte beim Kunden** (Projekte › Geräte beim Kunden): PV-Module, Wechselrichter, Speicher, Wallboxen, Wärmepumpen und Zähler mit Seriennummer.
  - Seriennummer eintippen, mit dem Handscanner oder mit der Kamera erfassen.
  - Kunde, Projekt und Standort kommen aus der Aufgabe. Art, Leistung und Garantie (ab Einbau) kommen aus dem Produkt.
  - Dieselbe Seriennummer gibt es je Produkt nur einmal.
  - „Tauschen“ baut das alte Gerät aus und das neue ein.
  - Die installierte PV-Leistung (kWp) steht am Projekt. Geräte stehen außerdem am Kunden und an der Aufgabe.
- **PV-Nullsteuersatz:** Produkte mit „PV-Nullsteuersatz (§ 12 Abs. 3 UStG)“ bekommen 0 % vorgeschlagen.
  - Positionen mit diesem Produkt und 0 % sind PV-begünstigt, ebenso Abschläge auf solche Aufträge (Datenbank).
  - Die Rechnung trägt dann den Pflichthinweis; die XRechnung führt die Positionen als Kategorie Z.
  - Ob die Anlage begünstigt ist (Betreiber, Größe, Gebäude), entscheidet das Büro mit dem Steuersatz der Position.

### Vertrieb: Leads von Privat- und Geschäftskunden

- **Leads** (Vertrieb › Leads) für jede Anfrage, ob Privatkunde oder Geschäftskunde, mit Geschäftsbereich, Quelle (Website, Telefon, Empfehlung, Ausschreibung …) und verantwortlicher Person. Ohne Kontakt reichen Name, Firma, Telefon und Adresse aus der Anfrage. Wählt man einen Kontakt, kommen Kundenart und Angaben von dort.
- **Board** mit den Phasen Neu → Vor-Ort-Termin → Angebot → Verhandlung → Gewonnen/Verloren (frei änderbar unter Vertriebsphasen, je Phase Art und Wahrscheinlichkeit). Auf der Karte stehen Sparte, Ort, erwarteter Umsatz, Wiedervorlage (rot, wenn überfällig) und Verantwortliche/r. Dazu ein Kalender der Vor-Ort-Termine.
- Die Datenbank führt den Lead: Status und Wahrscheinlichkeit aus der Phase. Ein Vor-Ort-Termin oder ein Angebot rückt den Lead von selbst vor. Verloren geht nur mit Grund und storniert offene Angebote. Ein gewonnener Lead mit beauftragtem Auftrag lässt sich nicht zurückschieben.
- **Angebot erstellen** legt beim ersten Mal den Kontakt an (Geschäftskunde: Firma und Ansprechpartner) und öffnet das Angebot. Mehrere Angebote sind **Varianten** (z. B. mit und ohne Speicher). Der Lead zeigt das höchste, nicht die Summe.
- **Wahlpositionen** im Angebot: stehen im PDF gesondert („W1, W2 …“) und zählen nicht zur Summe. Nimmt der Kunde sie dazu, Haken vor dem Beauftragen entfernen. Sonst entfallen sie beim Beauftragen.
- **Auftrag erhalten**: angenommenes Angebot wählen, optional Projekt mit Vorlage der Sparte (Schritte und Fristen), Beginn und Leitung. Das Angebot wird beauftragt, die anderen Varianten storniert, der Lead gewonnen. „Beauftragen“ direkt am Angebot gewinnt den Lead ebenso.
- **Wiedervorlage** mit Datum und „was ist zu tun“: am Tag eine Benachrichtigung an die/den Verantwortliche/n, im Hauptmenü unter „Zu erledigen“.
- **Auswertung** (Vertrieb › Auswertung): je Geschäftsbereich und je Quelle Leads, offen, gewonnen, verloren, Abschlussquote, gewonnener Auftragswert, gewichtete offene Summe, Tage bis zum Auftrag. Dazu die Verlustgründe.
- Rolle **Vertrieb**; Leads lösen Ereignisse für Node-RED aus (z. B. Anfragen aus dem Website-Formular anlegen).

### Serviceverträge (Wartung, Service, Miete, Bereitschaft …)

- **Verträge** (Verträge › Serviceverträge) mit Kunde, Geschäftsbereich und verantwortlicher Person. Was der Vertrag abdeckt, sagen Positionen (Preis je Abrechnungszeitraum), Geräte beim Kunden und das vorgesehene Formular – der Code kennt keine Branche.
- **Laufzeit**: Beginn, Mindestlaufzeit, automatische Verlängerung (z. B. um 12 Monate) und Kündigungsfrist. „Kündigung erfassen“ rechnet aus dem Eingangsdatum das frühestmögliche Ende aus (Frist verpasst → Ende der nächsten Verlängerung; unbefristet → zum Monatsende). Kündigung lässt sich zurücknehmen. Die Regeln stehen in der Datenbank (`service_contract_notice_end`, Statusfolge Entwurf → Läuft → Gekündigt → Beendet).
- **Wiederkehrende Rechnungen**: monatlich bis alle 2 Jahre, im Voraus oder nachträglich. Fällige Zeiträume werden als Rechnungsentwürfe angelegt (auch nachgeholt), mit Leistungszeitraum, Vertragsnummer als Kundenreferenz und Zahlungsziel. Endet der Vertrag mitten im Zeitraum, wird anteilig nach Tagen berechnet. Faktura wird benachrichtigt und bucht wie gewohnt.
- **Termine vor Ort**: Intervall (monatlich bis alle 5 Jahre), Vorlaufzeit, geplante Stunden. Rechtzeitig vor dem Termin entsteht eine Aufgabe mit Frist, Einsatzort, Geräteliste und dem **vorgesehenen Formular**, das „Mein Tag“ zuerst anbietet (Vorlagenpaket „Außendienst Basis“ liefert ein allgemeines Wartungsprotokoll). Nach Vertragsende keine Termine mehr.
- **Tageslauf** (auch per Knopf „Fällige abrechnen und Termine anlegen“): verlängert, beendet, erinnert 60 Tage vor einem endgültigen Ende, legt Rechnungen und Termine an. Kalenderansicht der nächsten Termine; Verträge lösen Ereignisse für Node-RED aus.
- **Preisanpassung**: Prozent pro Jahr und Stichtag am Vertrag; am Stichtag passt der Tageslauf alle Positionen an, vermerkt es am Vertrag, benachrichtigt die verantwortliche Person und setzt den nächsten Stichtag 12 Monate später.
- Modul **Serviceverträge** lässt sich ausschalten; Rollen Faktura und Vertrieb pflegen Verträge.

### SEPA-Lastschrift

- **Mandat am Kunden** (Kontakt › Zahlung): Zahlungsart Lastschrift, Mandatsreferenz, Datum der Unterschrift, Bankkonto. Die Datenbank prüft: Referenz nur mit SEPA-Zeichen, Datum nicht in der Zukunft, Konto gehört dem Kunden. Gläubiger-ID am Unternehmen (mit Prüfziffer).
- Neue Rechnungen übernehmen die Zahlungsart des Kunden und tragen den Hinweis auf den Einzug (Vorabankündigung mit Mandatsreferenz und Gläubiger-ID).
- **Lastschrift-Läufe** (Faktura › Lastschrift-Läufe): Einzugstag wählen, „Fällige einsammeln“ übernimmt alle offenen Lastschrift-Rechnungen bis zu diesem Tag (unvollständige Mandate werden mit Grund übersprungen). „Datei erzeugen und verbuchen“ legt die **pain.008-Datei** (SEPA Core, Folgelastschrift) zum Hochladen ins Online-Banking an, bucht die Zahlungen und sperrt den Lauf. Rücklastschriften erfasst man wie gewohnt als Zahlung bzw. im Bankabgleich.
- Das Dateiformat folgt pain.008.001.08; vor dem ersten echten Einzug einmal mit der Bank testen (die Prüfung gegen das offizielle Schema steht noch aus).

### Kundendienst: Tickets

- **Tickets** (Kundendienst › Tickets) als Board nach Phasen (Neu, In Bearbeitung, Wartet auf Kunde, Gelöst, Storniert – frei änderbar, die Art steuert den Status), mit Kunde, Ansprechpartner, Priorität, Kategorie, Gerät, Servicevertrag und Projekt.
- **Eingang:** E-Mail an die Kundendienst-Adresse wird ein Ticket (Kunde wird erkannt, wenn die Absenderadresse eindeutig ist, Anhänge kommen mit); Webformular über den Node-RED-Ablauf „Service-Formular – als Ticket anlegen“; Telefon und Eingabe von Hand.
- **Fristen je Kategorie** (z. B. Störung: Reaktion 4 h, Lösung 24 h; dringend halbe, niedrig doppelte Zeit). Die zuständige Person der Kategorie bekommt das Ticket; überschrittene Fristen melden sich einmal per Benachrichtigung.
- **Antworten** per E-Mail aus dem Ticket: Betreff mit `[TK-…]`, Antwort-an die Kundendienst-Adresse. Die Rückantwort des Kunden landet als Nachricht am Ticket (ohne Zitat) und holt es zurück in Bearbeitung.
- **Einsatz vor Ort**: legt eine Aufgabe mit Adresse (Gerät, sonst Kunde), Gerät, Ansprechpartner, Formular und Ticketnummer an – die Disposition plant sie wie jede andere.
- Übersicht Kundendienst (offene Tickets, Fristen, Eingang nach Kanal); Rolle **Kundendienst**; Modul lässt sich ausschalten.

### Außendienst (Stufe 4, erster Teil)

- **Mein Tag** (mobil zuerst): eigene Einsätze des Tages mit Kolonne, Fahrzeug, Baustellen, Route und direktem Weg zum Bautagesbericht. Disposition kann jeden Mitarbeiter auswählen.
- **Bautagesbericht** zur Aufgabe: Kolonne, Arbeitszeit, Pause, Wetter, ausgeführte Arbeiten, Behinderungen, Leistungen und Material (Grundlage fürs Aufmaß), Fotos. **Unterschreiben** mit Finger oder Stift; danach ist der Bericht gesperrt – keine Änderung, keine neuen Fotos, kein Löschen. PDF nach DIN 5008 mit Fotos und Unterschrift.
- Rolle **Monteur**: Berichte erfassen, Aufgaben und Einsätze nur lesen.
- Die Sperre nach der Unterschrift sitzt **in der Datenbank** (Trigger): Berichtszeilen, Kolonne und Fotos lassen sich auch per SQL oder Import nicht mehr ändern oder löschen.

### Faktura (Stufe 5)

Ablauf wie in Odoo Verkauf + LHInvoice: **Auftrag → Aufmaß → Prüfung/Freigabe → Rechnung → Buchen**.

- **Auftrag** mit Positionen (Preis und Steuer aus dem Produkt), Bestell- und Rahmenbestellnummer des Kunden, Zahlungsziel, Handlingsfee. Auftragswert, aufgemessene und berechnete Mengen rechnet die Datenbank selbst.
- **Aufmaß erstellen** (bzw. **Leistungen übernehmen**) übernimmt die Leistungszeilen aller unterschriebenen Bautagesberichte des Projekts und die Leistungen aus abgeschlossenen Formularen (im Zeitraum, nie doppelt) mit Belegnummer. Zeilen ohne passende Auftragsposition gelten als Nachtrag und werden nicht berechnet. Danach **Zur Prüfung → Freigeben/Ablehnen** (mit Grund); freigegebene Aufmaße sind gesperrt.
- **Rechnung erstellen** – die Faktura entscheidet jedes Mal:
  - *Rechnungsart:* Rechnung über erbrachte Leistungen, **Abschlagsrechnung** (Prozent oder Betrag, nach Steuersätzen aufgeteilt) oder **Schlussrechnung** (zieht alle gebuchten Abschläge ab)
  - *Abrechnen nach:* freigegebenem **Aufmaß** oder **Auftrag** (Pauschal/Festpreis: offene Auftragsmengen)
  - *Gliederung:* je Auftragsposition zusammengefasst oder **je Beleg / Hausanschluss** einzeln
  - *Sammelrechnung:* weitere Aufträge desselben Kunden einbeziehen
- **Buchen** vergibt die Rechnungsnummer **lückenlos je Jahr** (RE-2026-00001, Gutschriften GS-2026-00001) in derselben Transaktion – ein abgebrochenes Buchen verbraucht keine Nummer, Entwürfe haben keine. Gebuchte Rechnungen sind unveränderbar und nicht löschbar (GoBD), durchgesetzt per Datenbank-Trigger. PDF (DIN 5008) und **XRechnung 3.0 (CII)** werden beim Buchen archiviert; der Ausdruck liefert danach immer genau diese Fassung. **Vor dem Buchen** prüft Kraken die Pflichtangaben (§ 14 UStG und E-Rechnung): Anschrift, USt-IdNr./Steuernummer, Telefon, E-Mail und IBAN des Unternehmens (ohne USt-IdNr. zusätzlich die Handelsregisternummer), vollständige Anschrift des Kunden, bei § 13b seine USt-IdNr. – fehlt etwas, wird nicht gebucht.
- **Stornieren** bucht eine Gutschrift über den vollen Betrag; die Aufmaße werden wieder abrechenbar. Ein schon verrechneter Abschlag lässt sich erst nach Storno der Schlussrechnung stornieren.
- **§ 13b UStG** (Bauleistungen an Bauleister) am Kunden einstellbar: Rechnungen ohne Umsatzsteuer mit Pflichthinweis, XRechnung mit Kategorie AE. Leitweg-ID für öffentliche Auftraggeber am Kunden.
- **Angebote:** Auftrag beginnt als Angebot (mit Gültigkeit), „Angebot versendet“, dann „Beauftragen“. Drucken liefert Angebot bzw. Auftragsbestätigung als PDF.
- **ZUGFeRD:** Gebuchte Rechnungen werden als PDF/A-3b mit eingebetteter XRechnung (Profil XRECHNUNG, `xrechnung.xml`) archiviert; Schrift Barlow eingebettet.
- **Geprüft mit den offiziellen Regeln:** `tools/einvoice-check/check.py` prüft Rechnungen (XML oder ZUGFeRD-PDF) gegen das CII-Schema D16B, die EN-16931-Geschäftsregeln (CEN, `validation-1.3.17`) und die XRechnung-Regeln der KoSIT (`v2.6.0` = XRechnung 3.0.2). Der Testlauf prüft damit jede gebuchte Rechnung und Gutschrift – Abschlag, Schluss, Storno, § 13b, Skonto, zweites Unternehmen. Einrichten: `pip install saxonche lxml pypdf`; die Regeln werden beim ersten Lauf von GitHub geklont. Die PDF/A-3-Konformität des PDFs selbst prüft das Werkzeug nicht (dafür veraPDF).
- **Skonto:** am Kunden (z. B. 2 % bei Zahlung binnen 10 Tagen), wird in neue Rechnungen übernommen und beim Buchen mit Datum und Betrag festgeschrieben; steht im PDF und in der XRechnung (`#SKONTO#TAGE=10#PROZENT=2.00#`).
- **Zahlungen:** „Zahlung erfassen“ (auch Teilzahlungen); der Rest bleibt offen, ist Skonto (nur in der Frist und bis zum vereinbarten Betrag – prüft die Datenbank), wird als Differenz ausgebucht oder als Forderungsausfall. Gezahlt, offen und „bezahlt“ rechnet die Datenbank aus den Zahlungen; Zahlungen sind unveränderlich, „Zahlung zurücknehmen“ macht die Rechnung wieder offen. Storno einer (teil)bezahlten Rechnung: die Gutschrift zeigt, was zu erstatten ist. Mahnungen weisen den offenen Rest aus.
- **Bankabgleich** (Faktura › Bankabgleich): Kontoauszug als **camt.053** (Tagesauszug), camt.052 oder camt.054 aus dem Online-Banking einlesen – das Konto muss die IBAN eines eigenen Unternehmens sein; dieselben Umsätze aus überlappenden Auszügen werden nur einmal übernommen. Kraken ordnet selbst zu, was eindeutig ist: Rechnungsnummer im Verwendungszweck (auch „RE 2026 00012“, mehrere Rechnungen, Teilzahlung), Kunde über seine IBAN + Betrag (auch abzüglich Skonto), Eingangsrechnungen über die Rechnungsnummer des Lieferanten oder Lieferant + Betrag. Alles andere steht mit Vorschlägen da: ein Klick ordnet zu, „Rechnung suchen“ findet jede offene Rechnung (Teilbetrag, Rest als Skonto oder Differenz), „Ohne Beleg“ legt Gebühren, Löhne und Steuern ab. Kontoumsätze bleiben unverändert (Trigger), „Zuordnung lösen“ nimmt die Zahlungen zurück.
- **Versand per E-Mail:** „Per E-Mail senden“ schickt das archivierte ZUGFeRD-PDF (auf Wunsch zusätzlich die XRechnung als XML – voreingestellt bei Kunden mit Leitweg-ID) an „Rechnungen an (E-Mail)“ des Kunden; Antworten gehen an die E-Mail des Unternehmens. „Mahnen“ kann das Mahnschreiben samt Rechnung gleich mitschicken. Texte als Vorlage am Unternehmen (Platzhalter `{nummer}`, `{betrag}`, `{faellig}`, `{offen}` …). Versand über den Postausgang mit Wiederholung; was nicht zugestellt werden kann, meldet Kraken der Person, die gesendet hat. Braucht `MAIL_SMTP_HOST` (siehe Benachrichtigungen per E-Mail).
- **Aufmaßblätter** (Faktura › Aufmaßblätter, Vorbild LHInvoice): Sammelscan (PDF) oder Fotos der ausgefüllten Vordrucke des Auftraggebers hochladen – jede Seite wird ein Blatt (AB-00001), doppelte Seiten werden erkannt. Kraken liest den Text (PDF-Text oder Texterkennung, lokal) und sucht darin bekannte **Belegnummern, Objekt-IDs, Bestell-/Rahmenbestellnummern und Baustellenadressen** der Aufgaben; eindeutige Treffer ordnen das Blatt Aufgabe → Projekt → Auftrag zu (Trigger). In der Prüfansicht steht der Scan neben den Positionen des Auftrags; Mengen aus dem Text (Artikelnummer bzw. Leistungstext + Zahl) sind vorgeschlagen und gelb markiert – **handschriftliche Zahlen erkennt die Texterkennung oft nicht, jede Menge wird bestätigt**. „Ins Aufmaß übernehmen“ legt die Positionen (mit Belegnummer, Nachträge ohne Berechnung) in ein neues oder bestehendes Aufmaß, hängt die Blätter als Beleg an und sperrt sie.
- **Aufmaßpositionen** lassen sich nur aus dem Auftrag des Aufmaßes wählen (Auswahl gefiltert, die Datenbank prüft es zusätzlich).
- **Mahnwesen:** „Mahnen“ an überfälligen Rechnungen erzeugt Zahlungserinnerung, 1. Mahnung (5 €) und letzte Mahnung (10 €, Verzugszinsen-Hinweis) als PDF; Mahnstufe ist an der gebuchten Rechnung erlaubt, sonst bleibt sie gesperrt.
- **DATEV-Export** (Rechnungen › DATEV-Export): Buchungsstapel EXTF 700 mit Debitor, Erlöskonto nach Steuersatz (SKR 03/04, § 13b auf 8337/4337), Belegdatum und Rechnungsnummer. Berater- und Mandantennummer unter Einstellungen › Unternehmen. Vor dem Echtbetrieb mit der Steuerkanzlei testen.
- Rolle **Faktura**: Aufträge, Aufmaße, Rechnungen, Zahlungen, Kontoauszüge, Aufmaßblätter; Stammdaten lesend.

### Außendienst-Formulare (Stufe 4, zweiter Teil)

- **Formular-Baukasten** (Einstellungen › Formularvorlagen): Abschnitte und Felder zusammenklicken – Text, Zahl mit Einheit, Datum, Häkchen, Auswahl, Prüfpunkt i.O./n.i.O./entfällt, Foto, Unterschrift; Pflichtfelder und „gilt als Mangel“ je Antwort. Jede Änderung erzeugt eine neue Version (Trigger); ausgefüllte Formulare behalten ihre Version.
- **Fünf Startvorlagen** aus den Odoo-Studio-Arbeitsblättern: Hausanschlusskontrolle, Gas-Netzanschluss-Beleg (mit Leistungspositionen), PSA-Prüfung, Last Minute Risk Analysis, Übergabeprotokoll Fahrzeug. Auswahlwerte und LMRA-Fragen standen nicht im Export und sind vorbelegt – bitte abgleichen.
- **Ausfüllen** aus „Mein Tag“ je Aufgabe (oder am Fahrzeug): große Tipp-Flächen, Fortschritt der Pflichtangaben, Fotos direkt aus der Kamera, Unterschrift mit dem Finger; Adresse, Belegnummer und EQ-NA kommen aus der Aufgabe. Mängel werden gezählt und im PDF rot markiert.
- **Leistungen aus Formularen:** Ein Häkchen- oder Zahlenfeld lässt sich im Baukasten an ein Produkt koppeln (gespeichert wird die Interne Referenz, z. B. die Positionsnummer des Netzbetreibers). Häkchen = Menge 1, Zahl = eingetragene Menge; ein Textfeld kann die Belegnummer liefern. Abgeschlossene Formulare landen damit direkt im Aufmaß – ohne die Leistungen noch einmal in den Bautagesbericht zu schreiben. Welche Felder abrechenbar sind, ermittelt die Datenbankfunktion `form_entry_services()` (jsonpath); ein eindeutiger Index verhindert doppelte Übernahme. Eine nachträglich gekoppelte Leistung gilt auch für schon abgeschlossene Formulare.
- **Abschließen** prüft alle Pflichtfelder und sperrt das Formular in der Datenbank (auch Fotos). Inhalte liegen als JSONB mit GIN-Index, z. B. Suche nach Fabriknummer: `data @> '{"reglerFabriknummer":"…"}'`.
- **Offline:** Die App startet ohne Netz (Service Worker), zuletzt geladene Daten bleiben lesbar, Änderungen an Formularen und Bautagesberichten warten in einer Warteschlange und werden bei Netz automatisch übertragen. Abschließen und Unterschreiben brauchen Netz. Der Service Worker braucht HTTPS (oder localhost).

### Fuhrpark und Arbeitssicherheit (Stufe 7, erster Teil)

Übernommen aus den Odoo-Studio-Objekten Wartungstermin, Unfallbericht, Begehungen, Feststellungen, Personenschäden und Arbeitssicherheit. Auswahlwerte standen nicht im Export; sie sind sinnvoll vorbelegt.

- **Wartungstermine** je Fahrzeug (Inspektion, HU/AU, UVV, Reifen, Öl, Tachograf) mit Stichwörtern und Werkstatt. **Erledigt** legt per Trigger den Folgetermin nach dem Intervall an (ersetzt die Odoo-Automatisierung); überfällig = geplant und Datum vorbei (Hinweis auf der Startseite, kein Cron nötig). Erledigte Termine sind gesperrt.
- **Unfallberichte** (UB-…) zu Fahrzeugen: Fahrer, Art, Eigen-/Fremdverschulden, Totalschaden, Schadenshöhe, Versicherung und Schadennummer, Stand.
- **Begehungen** (BG-…) mit **Feststellungen** als Board in Phasen (Offen → Maßnahme festgelegt → In Umsetzung → Wirksamkeit prüfen → Erledigt). Die Datenbank zählt offene Feststellungen und lässt einen Mangel erst mit umgesetzter Maßnahme abschließen, einen gefährlichen Mangel erst nach Wirksamkeitskontrolle. **Begehungsprotokoll** als PDF.
- **Personenschäden** (PS-…): Arbeits-, Wege-, Dienstreise-, Beinaheunfall, Verbandbuch-Eintrag; verletzte Körperteile, Erste Hilfe, PSA, Polizei, Wegabweichung. Ab mehr als drei Tagen Arbeitsunfähigkeit zeigt Kraken „Unfallanzeige nötig“ (berechnete Spalte).
- **Arbeitsmedizinische Vorsorge** je Mitarbeiter (Pflicht-, Angebots-, Wunschvorsorge, Angebot/Annahme, nächste Fälligkeit) – nur Termine, keine Befunde.
- Rolle **Arbeitssicherheit**; Personenschäden und Vorsorge sehen nur sie und Administratoren (Gesundheitsdaten). Monteure dürfen Fahrzeugschäden melden.

### Einkauf und Lager (Stufe 6)

Vorbild: Odoo Einkauf/Lager/Genehmigungen und die Eigenmodule „Freigabe erst ab Betrag“, `Lieferstatus` und `cable_roll`.

- **Materialanforderung** von der Baustelle (Projekt/Aufgabe, Ziel Fahrzeug oder Baustelle, benötigt bis). **Anfordern:** unter der Freigabegrenze des Unternehmens (Einstellungen › Unternehmen, Standard 500 €) sofort frei, darüber **Freigabe** nötig. **Beschaffen** kommissioniert zuerst aus dem Lager und bestellt den Rest beim Lieferanten des Produkts – je Lieferant ein Bestellentwurf, ausdrücklich mit der Position verknüpft. **Ausgeben** bucht das Kommissionierte ans Fahrzeug bzw. die Baustelle.
- **Lieferstatus je Position** aus diesen Verknüpfungen (nicht geschätzt): nicht bestellt, Bestellung in Vorbereitung, wartet auf Freigabe, bestellt (mit Liefertermin), teilweise da, im Lager verfügbar, kommissioniert/abholbereit, ausgegeben. Die Anforderung zeigt „abholbereit“ und ist erledigt, wenn alles ausgegeben ist.
- **Bestellung** (BE-…): Bestellen → Freigabe ab Betrag → „als bestellt markieren“ (PDF nach DIN 5008) → **Wareneingang** (alles oder Teilmengen über „jetzt erhalten“) → geliefert. Nach der Freigabe sind die Positionen gesperrt.
- **Freigaberegeln in der Datenbank:** Freigabegrenze je Benutzer (Einstellungen › Benutzer), **Vier-Augen-Prinzip** (wer anfordert, gibt nicht selbst frei), Administratoren ohne Grenze. Gilt auch für Importe und Node-RED.
- **Lager:** Lagerorte (Lager, Fahrzeuge – jedes Fahrzeug ist automatisch ein Lagerort –, Baustellen-Verbrauch, Lieferanten, Ausschuss, Inventur). Bestand ändert sich nur über gebuchte **Lagerbewegungen**; **kein negativer Bestand** (Datenbank), gebuchte Bewegungen sind unveränderlich (Korrektur per Gegenbuchung). Bestand je Produkt am Produkt.
- **Lagerplätze:** Lager › Regal › Fach in beliebiger Tiefe; jeder Platz bekommt automatisch einen Etiketten-Code (LP-00018) oder einen eigenen Barcode. **Etiketten drucken** am Lagerort (mit allen Plätzen darunter) und am Produkt erzeugt einen A4-Bogen mit QR-Codes (3 × 8, 70 × 37 mm, angebrochene Bögen nutzbar). Am Lager steht der Bestand des ganzen Lagers inkl. aller Fächer. Verfügbarkeit und **Beschaffen** rechnen mit den Fächern des Quelllagers und kommissionieren aus den vollsten Plätzen zuerst. Die Datenbank verhindert Kreise und Plätze anderer Art oder anderer Unternehmen.
- **Scannen** (Lager › Scannen, fürs Handy gebaut): Kamera, Handscanner (tippt und schickt Enter) oder Eintippen. Erkennt Platz-Etiketten, EAN/Barcode und Artikelnummer, Kabelstück-, Bestell-, Anforderungs- und Inventurnummern und Kennzeichen (führt zum Fahrzeuglager). Vier Modi: **Nachsehen** (was liegt hier, wo liegt das?), **Entnehmen** (aus Fahrzeug oder Fach auf die Baustelle, optional mit Aufgabe; beim Kabelstück direkt der Zuschnitt), **Umlagern** (Von scannen, Produkt antippen, Menge, Ziel scannen), **Zählen** (für die laufende Inventur). Jede Entnahme ist sofort gebucht. Die Kamera nutzt den eingebauten Barcode-Leser des Browsers, sonst ZXing als WebAssembly – selbst ausgeliefert, kein Abruf fremder Server. Die Kamera geht nur über https.
- **Inventur** (INV-…): Bereich wählen (Lager, Regal, Fach oder Fahrzeug), **Zählliste erstellen** friert den Buchbestand je Platz ein, gezählt wird am Handy oder in der Liste; Funde, die nicht auf der Liste stehen, kommen einfach dazu. **Abschließen** bucht nur die Differenz zum aktuellen Bestand gegen „Inventurdifferenz“ (nicht gezählte Positionen bleiben oder werden auf Wunsch 0). Danach ist die Inventur gesperrt.
- **Eingangsrechnungen** (ER-…): an der Bestellung **Rechnung erfassen** (Rechnungsnummer und -datum des Lieferanten) übernimmt alles Gelieferte, noch nicht Berechnete als Positionen; Rechnungen ohne Bestellung (Miete, Subunternehmer) werden frei erfasst. Fälligkeit aus dem Zahlungsziel, § 13b ohne Umsatzsteuer, die Rechnung des Lieferanten hängt als Datei am Beleg. **Doppelt erfasst** (gleiche Rechnungsnummer beim selben Lieferanten) lehnt die Datenbank ab.
  - **Abgleich mit Bestellung und Wareneingang** (Datenbank, bei jeder Änderung neu): mehr berechnet als geliefert, anderer Preis oder Steuersatz, Positionen, die nicht bestellt waren. Kommt der Rest später, verschwindet die Mengenabweichung von selbst. An der Bestellung stehen „berechnet“ je Position und der Rechnungsstand.
  - **Freigeben** („sachlich und rechnerisch richtig“): bei Abweichung nur mit Begründung; ab der Freigabeschwelle des Unternehmens mit Freigabegrenze und Vier-Augen-Prinzip (wer erfasst, gibt nicht selbst frei). Danach gesperrt; **bezahlt** mit Datum, Freigabe und Zahlung lassen sich zurücknehmen.
  - **DATEV-Export** (Liste › DATEV-Export): Buchungsstapel mit Kreditor im Haben gegen das Aufwandskonto. Das Konto kommt aus der Produktkategorie (Feld „Aufwandskonto“, vererbt sich an Unterkategorien) oder je Position, sonst Wareneingang nach Steuersatz (SKR03 3400/3300, § 13b 3120; SKR04 5400/5300/5920). Belegfeld 1 = Rechnungsnummer des Lieferanten, Belegfeld 2 = Fälligkeit. Datei in Windows-1252.
  - Rollen: **Einkauf** erfasst und gibt frei, **Faktura** erfasst, bucht Zahlungen und exportiert. Startseite zeigt Rechnungen „zu prüfen“.
  - **Rechnungseingang per E-Mail:** Der Mailserver der Firma leitet die Rechnungsadresse (z. B. eingangsrechnungen@firma.de, unter Einstellungen › Unternehmen › „Rechnungseingang (E-Mail)“) per SMTP-Relay an Kraken weiter (Port 2525, siehe unten). Jeder Anhang wird gelesen und wird eine Eingangsrechnung „In Prüfung“ – nichts wird automatisch freigegeben. Die Original-E-Mail bleibt unverändert als .eml am Eintrag unter Einkauf › Rechnungseingang (E-Mail) (Aufbewahrung), mit Ergebnis je Anhang; Fehlgeschlagenes lässt sich erneut verarbeiten.
  - **Lesen der Belege – alles auf dem eigenen Server:** XRechnung (CII und UBL) und ZUGFeRD/Factur-X (im PDF eingebettete XML) werden exakt übernommen, mit Positionen. PDFs mit Text werden direkt gelesen, **Scans und Fotos per Texterkennung** (Tesseract mit deutschem Sprachmodell). Erkannt werden Rechnungsnummer, Datum, Fälligkeit (auch „innerhalb von 14 Tagen“), Netto/USt/Brutto, § 13b, Gutschriften, USt-IdNr. und IBAN. Lieferant über USt-IdNr., IBAN, Absenderadresse/-Domain oder Namen im Briefkopf; Bestellung über die Bestellnummer im Beleg. Positionen: aus der E-Rechnung (der Bestellung zugeordnet), sonst Geliefertes aus der Bestellung, sonst Rechnungsbetrag je Steuersatz. Die **Summe laut Beleg** wird gegen die erfassten Positionen geprüft (Abweichung → Begründung nötig). Was erkannt wurde und wie sicher, steht unter „Beim Einlesen erkannt“.
  - **Ansicht von E-Rechnungen:** Eine angehängte XRechnung (XML) zeigt Kraken als Kachel „E-Rechnung“; ein Klick öffnet eine lesbare PDF-Ansicht mit Rechnungssteller und -empfänger (Anschrift, USt-IdNr., Steuernummer, Kontakt), Datum, Fälligkeit, Leistungsdatum/-zeitraum, Bestellnummer und Leitweg-ID, Positionen mit Einheiten, Nachlässen/Zuschlägen, Steueraufschlüsselung (auch § 13b), Summen, Bankverbindung, Zahlungsbedingungen und Bemerkungen. Die Ansicht wird bei jedem Öffnen aus der XML erzeugt (`GET /api/attachments/:id/view`); rechtlich maßgeblich bleibt die XML-Datei, die sich daneben herunterladen lässt.
  - **Doppelt** wird nichts: gleiche E-Mail (Message-ID), gleiche Datei (Prüfsumme) oder schon erfasste Rechnungsnummer – dann hängt der Beleg nur an der vorhandenen Rechnung. XRechnung und PDF-Ansicht derselben Rechnung in einer Mail ergeben eine Rechnung mit beiden Dateien.
  - **Beleg einlesen** von Hand: neue Eingangsrechnung, PDF/Foto/XRechnung unter „Fotos und Dateien“ hinzufügen, „Beleg einlesen“ – leere Felder werden ausgefüllt. Ohne SMTP lassen sich Mails auch über `POST /api/inbox/messages` einliefern (Recht `inbox_message.create`, z. B. aus Node-RED).
  - **An Kunden weiterberechnen:** an der Rechnungsposition „An Kunden weiterberechnen“ mit Projekt; Zuschlag aus Einstellungen › Unternehmen (Standard 10 %), je Position änderbar. Nach der Freigabe erscheinen die Kosten bei „Rechnung erstellen“ am Auftrag des Projekts als Positionen („… (Fremdleistung/Material, Beleg vom …)“). Die Datenbank merkt sich die Rechnung, verhindert doppeltes Weiterberechnen und gibt die Kosten bei Storno oder gelöschtem Entwurf wieder frei.
- **Kabelstücke** (KP-…): jedes Stück einzeln mit Ursprungs- und Restlänge; **Zuschnitt** mit Bezug zur Aufgabe bucht den Verbrauch, das Protokoll ist unveränderlich; Ausschuss; am Produkt Summe der Restlängen und **Abweichung zum Bestand**.
- Rollen **Einkauf** und **Lager**; Disposition und Monteure dürfen Material anfordern, Monteure buchen Entnahmen aus dem Fahrzeug per Scan selbst. Startseite zeigt, was auf Freigabe wartet.
- **Abläufe in Node-RED** (Beispiele): Freigabe nötig → Benachrichtigung an den Einkauf; Wareneingang → Hinweis am Projekt; abholbereit → Benachrichtigung an die anfordernde Person.

### Zeiterfassung (Stufe 8, erster Teil)

- **Kommen/Gehen** mit RFID-Ausweis am Kiosk, an Terminals oder in der App („Mein Tag“ › Kommen/Gehen). Derselbe Ausweis zweimal innerhalb einer Minute zählt einmal. Wer sich nicht abmeldet, wird nach „Nicht abgemeldet: beenden nach … Std.“ (Unternehmen, Standard 12) automatisch beendet – angerechnet wird die Sollzeit plus Pause – und der Tag zur Prüfung markiert.
- **Tagesübersicht** je Mitarbeiter und Tag: gestempelt, Pausen, Arbeitszeit, Soll, Differenz, Feiertag. **Pausen nach ArbZG § 4**: über 6 Std. 30 Min., über 9 Std. 45 Min.; gestempelte Pausen ab 15 Min. werden angerechnet, abgezogen wird nur, was fehlt, und nie so viel, dass jemand unter 6 bzw. 9 Std. fällt.
- **Hinweise** (nur markiert, nichts wird gekürzt): vor Arbeitsbeginn angemeldet (Uhrzeit je Unternehmen, Standard 7 Uhr), nicht abgemeldet, automatisch beendet, mehr als 10 Std., Ruhezeit unter 11 Std., Sonntag/Feiertag gearbeitet, keine Anwesenheit an einem Arbeitstag. Neue Hinweise heben „Geprüft“ wieder auf; die Startseite zählt ungeprüfte Tage.
- **Soll und Zeitkonto:** Wochenarbeitszeit und Arbeitstage am Mitarbeiter, gesetzliche **Feiertage je Bundesland** (Unternehmen › Bundesland, berechnet in PostgreSQL inkl. Ostern). Das Zeitkonto zählt abgeschlossene Tage bis gestern. „Zeiten neu berechnen“ am Mitarbeiter nach geänderter Wochenarbeitszeit.
- **Korrekturen** von Hand mit Pflicht-Begründung, alles im Verlauf. Überschneidende Zeiten lehnt die Datenbank ab (Ausschlussbedingung), ebenso Zeiten in der Zukunft und Stücke über 16 Std.
- **Kalender** für Anwesenheiten und Tagesübersicht (Umschalter „Kalender | Liste“): Monat, Woche, Liste; oben einen Mitarbeiter wählen. Farbe je Mitarbeiter, rote Kante = zu prüfen, gestrichelt = läuft noch, Feiertage hinterlegt. Die Woche mit Uhrzeiten gibt es für einen Mitarbeiter, für alle als Liste je Tag. Klick öffnet den Eintrag; in der Woche eine freie Zeit aufziehen legt einen Nachtrag an.
- Rollen **Personal** (alles zur Zeiterfassung), **Zeiterfassung (Terminal)** (nur stempeln); Monteure und Disposition stempeln selbst in der App. Node-RED liest die Tagesübersicht (z. B. wöchentliche Liste der Hinweise an die Bauleitung).
- **Monatsliste (Arbeitszeitnachweis) als PDF:** jeder Kalendertag mit Kommen–Gehen, Pause, Arbeitszeit, Abwesenheit/Feiertag, angerechneter Zeit, Soll, Differenz und Hinweisen; darunter Summen, Zeitkonto am Monatsende, Urlaub/Krankheit im Monat, Resturlaub und Unterschriftsfelder für Mitarbeiter und Arbeitgeber. Offene Hinweise stehen rot über den Unterschriften. Für alle oder einen Mitarbeiter unter *Tagesübersicht › Monatslisten (PDF)* (eine Seite je Mitarbeiter), für sich selbst in *Mein Tag* (dieser und letzter Monat). Schnittstelle: `GET /api/attendance/timesheet?month=JJJJ-MM&employees=1,2`, `GET /api/attendance/self/timesheet?month=JJJJ-MM`.
- Lohnexport: siehe „Lohnexport an DATEV LODAS“.

### Urlaub und Abwesenheiten (Stufe 8, zweiter Teil)

- **Mein Urlaub** (App, auch über „Mein Tag“): Resturlaub, *Urlaub beantragen*, *Krank melden* und weitere Arten, die Mitarbeiter selbst eintragen dürfen; eigene Anträge mit Status, Zurückziehen solange sie in der Zukunft liegen. Krankmeldung höchstens 7 Tage rückwirkend, Urlaub nicht rückwirkend.
- **Genehmigung:** wer beim Mitarbeiter unter „Abwesenheiten genehmigt durch“ steht; sonst der Benutzer der/des Vorgesetzten; sonst die Rolle **Personal** (Recht „alle Anträge genehmigen“). Vorgesetzte entscheiden in „Mein Urlaub“ unter *Zu genehmigen* – mit Resturlaub danach und wer gleichzeitig fehlt. Ablehnen nur mit Grund. Niemand genehmigt den eigenen Antrag (prüft die Datenbank).
- **Vertretung** (Mitarbeiter › Vertretung): Fehlt jemand heute ganztägig (genehmigte Abwesenheit), entscheidet die Vertretung über Anträge, die bei ihm liegen – sie stehen in ihrem *Zu genehmigen* mit „in Vertretung für …“. Sie bekommt außerdem eine Kopie der Arbeits-Benachrichtigungen (neue Anträge, Krankmeldungen, Fristen, Wiedervorlagen, Vertragsende, fehlgeschlagene E-Mails; in Node-RED „Arbeitsauftrag“). Private Nachrichten bleiben bei der Person. Fehlt auch die Vertretung, übernimmt deren Vertretung. Nichts wird umgeschrieben: ist die Person zurück, liegt alles wieder bei ihr. (Ersetzt die Odoo-Regeln „Genehmiger bei Vertreterregelung“ und „Prüfung Vertreter auf Aktivitäten“.)
- **Arten** (Zeiterfassung › Abwesenheitsarten, änderbar): Urlaub (zählt aufs Urlaubskonto), Krankheit (gilt sofort, AU ab dem 4. Kalendertag), Kind krank (unbezahlt, Nachweis immer), Sonderurlaub, Überstundenabbau (geht vom Zeitkonto ab), Berufsschule, unbezahlter Urlaub. Je Art: Wirkung auf die Arbeitszeit, Genehmigung ja/nein, selbst eintragen ja/nein, Nachweis ab Tag X. Keine Diagnosen – nur ob ein Nachweis vorliegt.
- **Tage** zählt die Datenbank: Arbeitstage des Mitarbeiters ohne Wochenenden und Feiertage seines Bundeslands, halbe Tage möglich. Überschneidende Abwesenheiten werden abgelehnt; nach der Entscheidung sind Zeitraum und Art fest (stornieren und neu eintragen).
- **Urlaubskonto** je Jahr: Anspruch (Unternehmen, z. B. 30 Tage bei 5-Tage-Woche, Teilzeit anteilig; am Mitarbeiter änderbar; im Ein-/Austrittsjahr 1/12 je vollem Monat nach BUrlG § 5) + Korrekturen + Übertrag aus dem Vorjahr − genommen. Der Übertrag verfällt nach dem Stichtag (Standard 31. März), soweit er bis dahin nicht genommen ist; die App erinnert daran. Ein neuer Antrag geht nur, wenn der Resturlaub reicht. Das Konto beginnt im ersten Jahr mit Einträgen – Resturlaub bei der Einführung als **Urlaubskorrektur** eintragen.
- **Tagesübersicht:** Urlaub, Krankheit, Berufsschule gelten als gearbeitet (Soll erfüllt); unbezahlt = kein Soll; Überstundenabbau = Soll bleibt. „Keine Anwesenheit“ entfällt an solchen Tagen (bei halben Tagen nicht).
- **Plantafel und Kalender:** Abwesenheiten schraffiert in der Zeile des Mitarbeiters und unter dem Namen; Einsätze während genehmigter Abwesenheit werden rot. Kalender „Abwesenheiten“ für Team-Übersicht.
- Hinweis Datenschutz: Die Disposition sieht, dass jemand krank ist (für die Planung), aber keine Diagnose. Node-RED liest Abwesenheiten (Zeitraum und Art, keine Diagnosen), damit Abläufe betroffene Einsätze melden können.

### Lohnexport an DATEV LODAS (Stufe 10, erster Teil)

- **Zeiterfassung › Lohnexporte (DATEV) › „Monat exportieren (LODAS)“** erzeugt die ASCII-Importdatei für LODAS (Bewegungsdaten) eines Monats und legt sie mit Kennzahlen und Hinweisen als unveränderlichen Nachweis ab.
- **Inhalt:** Stundenlöhner: Nettoarbeitszeit (nach ArbZG-Pause) auf die Lohnart „Arbeitsstunden“ – als Monatssumme (Bearbeitungsschlüssel 01) oder je Tag im Kalendarium (z. B. Baulohn). Alle Mitarbeiter: genehmigte Abwesenheiten je Arbeitstag im Kalendarium mit Ausfallschlüssel und ausgefallenen Sollstunden; bei Stundenlöhnern zusätzlich die Lohnart der Abwesenheitsart (Urlaubslohn, Lohnfortzahlung). Gehaltsempfänger: nur Abwesenheiten.
- **Einrichten (einmal, mit dem Steuerbüro abstimmen):** Einstellungen › Unternehmen: DATEV-Berater- und Mandantennummer, „LODAS: Lohnart Arbeitsstunden“, Stunden als Summe oder je Tag. Zeiterfassung › Abwesenheitsarten: „LODAS: Ausfallschlüssel“ und ggf. „LODAS: Lohnart“. Mitarbeiter: Personalnummer wie in LODAS (1–5 Ziffern), „Entlohnung“ Stundenlohn oder Gehalt.
- **Hinweise in der Datei** (Kommentarzeilen, LODAS überliest sie) und am Export: Monat noch nicht abgeschlossen, Tage mit offenen Hinweisen, noch nicht entschiedene Anträge, fehlende AU, Personalnummern, die nicht passen, Abwesenheitsarten ohne Ausfallschlüssel, Monat schon einmal exportiert.
- Format nach dem LODAS-Schnittstellenhandbuch (ASCII-Import): `[Allgemein]` mit Ziel=LODAS, `[Satzbeschreibung]` mit `u_lod_bwd_buchung_kalendarium` und `u_lod_bwd_buchung_standard`, `[Bewegungsdaten]`; ein Mandant und ein Monat je Datei, Windows-1252, CR LF. **Vor dem ersten echten Einsatz einmal mit dem Steuerbüro testweise einlesen.**

### Benachrichtigungen

- **Glocke** oben in der Navigation (auf dem Handy oben rechts) mit Zahl der ungelesenen Nachrichten; Klick öffnet den Datensatz bzw. „Mein Urlaub“.
- **Jeder stellt selbst ein**, wie er benachrichtigt wird: *In der App*, *Per E-Mail* (in der App nur als Verlauf, ohne Zähler) oder *Beides*; dazu optional eine eigene E-Mail-Adresse.
- **Von Haus aus:** neuer Urlaubs-/Abwesenheitsantrag → wer genehmigt; Krankmeldung → Vorgesetzte bzw. Personal; genehmigt/abgelehnt/storniert → der Mitarbeiter; zurückgezogen → wer genehmigt. Wer selbst handelt, bekommt keine Nachricht über sich.
- **Weitere Anlässe ohne Programmierung** mit dem Node-RED-Baustein *Kraken-Benachrichtigung* (an Rollen oder Personen, Text mit Platzhaltern). Die Beispiele „Freigabe nötig“, „Abholbereit“, „Gefährlicher Mangel“ und „Überfällige Wartungen“ nutzen ihn – kein eigener Mailserver in Node-RED nötig.
- **Zuverlässig:** Benachrichtigungen entstehen in derselben Transaktion wie die Änderung; der Mail-Ausgang verschickt sie danach und wiederholt Fehlversuche (bis etwa 5 Stunden). Klappt die E-Mail nicht, bleibt die Nachricht in der App ungelesen stehen.
- Schnittstelle: `GET /api/notifications`, `GET /api/notifications/count`, `POST /api/notifications/:id/read`, `GET|PUT /api/notifications/settings`, senden mit `POST /api/notifications` (Recht „Benachrichtigungen senden“).

### Abläufe ohne Programmierung: Node-RED (Prozess-Editor)

Unter `http://server:8080/prozesse/` läuft **Node-RED** mit eigenen Kraken-Bausteinen. Damit bauen Fachleute Abläufe selbst zusammen – das, was in Odoo Automatisierungsregeln und Serveraktionen waren.

- **Bausteine:** *wenn in Kraken* (angelegt / geändert / gelöscht, „Status wird …“, „Feld geändert“), *Kraken lesen* (ein Datensatz oder Suche mit Filtern wie `f.state=planned&f.plannedDate__lt={{heute}}`, auf Wunsch je Treffer oder **je Wert eines Feldes** eine Nachricht, Datum/Uhrzeit lesbar), *Kraken schreiben*, *Kraken-Aktion* (jeder Knopf aus der Oberfläche, auf Wunsch mit der Vorbelegung des Dialogs), *Kraken-Notiz*, *Kraken-Benachrichtigung* (an Rollen, Personen oder Mitarbeiter – App oder E-Mail, wie jede Person es eingestellt hat) und *Kraken-E-Mail* (an den Kunden/Lieferanten des Datensatzes oder feste Adressen, mit dem PDF des Datensatzes, über den Postausgang mit Vermerk im Verlauf). Platzhalter in Texten: `{{record.number}}`, `{{heute+2}}`, `{{record.expectedDate|datum}}`, `{{record.amountTotal|betrag}}`.
- **Fertige Abläufe** (Menü › Importieren › Beispiele › node-red-contrib-kraken), jeder mit Erklärung im Kommentar – Grundlage sind die Automatisierungsregeln und geplanten Aktionen der bisherigen Odoo-Datenbank:

  | Ablauf | Auslöser | ersetzt in Odoo |
  | --- | --- | --- |
  | Bestellung an den Lieferanten (PDF per E-Mail) | Bestellung „bestellt“ | Regel „automatische E-Mail an Lieferant“ |
  | Erinnerung Liefertermin an den Lieferanten | werktags 8 Uhr, Liefertermin übermorgen | Aktion „Einkaufserinnerung“ |
  | Überfällige Lieferungen an den Einkauf | werktags 9 Uhr | Aktion „Offene Wareneingänge prüfen“ |
  | Website-Anfrage als Lead (Quelle Website, Schutz vor Robotern) | `POST /prozesse/hook/anfrage` | Website-Formular → CRM |
  | Vertrag endet bald → Lead „Verlängerung …“ mit Wiedervorlage | Erinnerung Vertragsende | – (neu) |
  | Abwesenheit/Krankmeldung → betroffene Einsätze an die Disposition (ohne Grund) | Abwesenheit genehmigt | – (neu) |
  | Wochenplan: jede Person bekommt ihre Einsätze der nächsten Woche | freitags 12 Uhr | Aktion „Wöchentliche Monteureinsatz-Benachrichtigung“ |
  | Vertragsrechnungen automatisch buchen und versenden (ausgeschaltet) | Rechnung aus Vertrag | Abo-Rechnungen |
  | Überfällige Wartungen, Aufmaß freigegeben, gefährlicher Mangel, Freigabe nötig, Abholbereit, Wareneingang am Projekt | verschieden | gleichnamige Regeln/Aktionen |

  Die übrigen Odoo-Regeln erledigt Kraken selbst in der Datenbank (nächster Wartungstermin, Nummern, Sperre nach Unterschrift, Aufmaß in den Auftrag, Anwesenheit vor 7 Uhr, Einsatz-Label) oder sie gehören zu Odoo-Funktionen, die es hier nicht gibt.
- **Geprüft im echten Node-RED:** `test/nodered.test.mjs` startet Kraken und Node-RED, übernimmt alle Beispielabläufe wie ein Anwender (Anmeldung mit dem Kraken-Konto) und prüft, was sie auslösen – E-Mails mit Anhang, Leads, Benachrichtigungen, Vermerke.
- **Ereignisse aus der Datenbank:** Trigger schreiben jede Änderung an Geschäftsdatensätzen in eine Ereignistabelle, in derselben Transaktion; `pg_notify` weckt wartende Abnehmer. Ausgeliefert wird geordnet nach Transaktions-ID (`xid8`) und nur, was älter ist als die älteste laufende Transaktion – so geht auch bei parallelen Buchungen nichts verloren. Der Lesestand liegt im Node-RED-Kontext; nach einem Neustart setzt der Baustein dort fort. Große Inhalte (Fotos, Unterschriften) stehen nicht im Ereignis. Aufbewahrung: `EVENT_RETENTION_DAYS` (30 Tage).
- **Zugang:** Node-RED meldet sich mit einem **API-Schlüssel** an (Einstellungen › Benutzer › „API-Schlüssel erzeugen“; gespeichert wird nur der SHA-256-Wert, „API-Schlüssel sperren“ wirkt sofort). Der Dienstbenutzer bekommt die Rolle **Prozesse (Node-RED)**: liest Geschäftsdaten, Ereignisse und Abwesenheiten (ohne Diagnosen), schreibt Notizen, legt Leads an und versendet E-Mails zu Datensätzen (Recht `mail.send`). Weitere Schreibrechte nur gezielt ergänzen (z. B. „Rechnungen: Bearbeiten“ für das automatische Buchen).
- **Grenze:** Was Geld oder Recht betrifft – Sperren, lückenlose Nummern, Pflichtangaben, Abschlussregeln – prüft Kraken selbst in der Datenbank. Ein falsch gebauter Ablauf kann das nicht umgehen. Node-RED steuert, wer wann Bescheid bekommt, Freigabewege und Anbindungen anderer Systeme.
- **Wer bearbeiten darf:** Anmeldung am Editor mit dem **Kraken-Konto**. Administratoren und die Rolle **Prozessverantwortliche** (Recht `prozesse.edit`) bearbeiten und übernehmen Abläufe, `prozesse.view` erlaubt nur Ansehen. Nach 8 Stunden ist eine neue Anmeldung nötig, entzogene Rechte wirken spätestens dann. Die Abläufe selbst arbeiten mit dem Dienstzugang, nicht mit dem Konto der Person, die sie gebaut hat.
- **Betrieb:** eigener Container (`apps/nodered`), optionaler Notzugang `NODERED_ADMIN_USER/PASSWORD` für den Fall, dass Kraken nicht läuft, Zugangsdaten verschlüsselt (`NODERED_CREDENTIAL_SECRET`), Abläufe im Volume `nodered` (mit sichern). Nachinstallieren aus der Palette ist abgeschaltet: was läuft, steht im Image.
- Ereignisse lassen sich auch ohne Node-RED abrufen: `GET /api/events?after=<cursor>&wait=25&models=measurement` (Long-Polling).

### Branchenneutral: eigene Felder, Vorlagenpakete, Module

Kraken selbst enthält keine Branchen-Inhalte. Was ein Betrieb braucht, kommt als Daten dazu:
- **Eigene Felder** (Einstellungen › Eigene Felder, wie Odoo Studio): Feld an einem Bereich anlegen (Text, Zahl, Betrag, Datum, Ja/Nein, Auswahl, Verweis …), mit Abschnitt im Formular, Liste, Suche und Pflicht.
  - Die Werte stehen als JSONB in der Spalte `custom` der Tabelle, mit GIN-Index.
  - Die Datenbank prüft Typ, Pflicht, Auswahlwerte und Verweise (Trigger `kraken_custom_check`) und räumt beim Löschen eines Feldes auf.
  - In API, Export und Node-RED heißt ein Feld `x_<kürzel>`. Filtern, Sortieren und Suchen funktionieren wie bei festen Feldern.
  - Ein Feld kann als „Nummer zum Zuordnen von Belegen“ markiert sein (Aufmaßblätter), und es kann ein Feld aus Odoo übernehmen („Feld beim Import“).
- **Eigene Felder an Positionen** von Aufträgen, Rechnungen, Bestellungen und Eingangsrechnungen (z. B. Kostenstelle). Gleichnamige Felder wandern von der Auftrags- in die Rechnungsposition und von der Bestell- in die Eingangsrechnungsposition (Trigger `kraken_copy_custom`).
- **Eigene Bezeichnungen** (Einstellungen › Eigene Bezeichnungen): Bereiche und Felder umbenennen, z. B. „Aufmaß“ → „Leistungsnachweis“ oder das Feld „Frist“ der Aufgaben → „Fertig bis“. Gilt in Menü, Listen, Formularen, Export und Node-RED; Löschen stellt den Standard wieder her.
- **Vorlagenpakete** (Einstellungen › Vorlagenpakete, `apps/api/packages/*.json`): Geschäftsbereiche, Projektvorlagen mit Schritten, Formulare, eigene Felder, eigene Bezeichnungen, Geräte-Arten, Steuerhinweise und Ticketkategorien.
  - **Eigene Einrichtung exportieren** lädt das alles als Paketdatei herunter; „Paketdatei installieren …“ spielt sie in einem anderen Kraken ein (z. B. vom Test- ins Livesystem). Geschäftsdaten sind nicht enthalten.
  - Installieren legt nur Fehlendes an und lässt sich wiederholen; Voraussetzungen werden mit installiert.
  - Mitgeliefert: „Außendienst: Grundformulare“ und „Energie & Netzbau“.
  - Kommandozeile: `node dist/packages/cli.js install <paket>`; beim Odoo-Import: `--package <paket>`.
- **Module** (Einstellungen › Module): Vertrieb, Geschäftsbereiche/Vorlagen, Einsatzplanung, Tagesberichte, Formulare, Aufmaß, Bankabgleich, Geräte, Lager, Reststücke, Einkauf, Eingangsrechnungen, Fuhrpark, Arbeitssicherheit, Zeiterfassung, Abwesenheiten, Serviceverträge, SEPA-Lastschrift, Kundendienst und Lohnexport lassen sich ausschalten.
  - Ausgeschaltet heißt: nicht im Menü, Verweise ausgeblendet, API antwortet 404. Die Daten bleiben erhalten.
  - Abhängigkeiten werden geprüft (z. B. Einkauf braucht Lager).
- **Nachschlagetabellen statt fester Listen:** Geräte-Arten (mit „Leistung zusammenzählen“ für die installierte Leistung am Projekt) und Steuerhinweise (Pflichttext auf der Rechnung für Positionen mit passendem Satz).
  - Die Phase „storniert“ ist ein Kennzeichen, kein Name.
  - Formularfelder sagen selbst, aus welchem Feld der Aufgabe sie vorbelegt werden.
- Ein Test schlägt fehl, sobald Branchenbegriffe im Code auftauchen; sie gehören in Vorlagenpakete.

### Suche über alles und Dubletten

- **Suchfeld in der Menüleiste** (Strg+K oder `/`): Kunden, Rechnungen, Verträge, Aufgaben, Geräte … in einem Feld, Treffer je Bereich, Pfeiltasten und Enter. Es gelten Rechte, Unternehmen und Module wie in den Listen; Archiviertes und Nachschlagetabellen erscheinen nicht.
- **Tolerant:** Umlaute und Schreibweisen egal (Müller = Muller = Mueller, ß = ss), Tippfehler bei Namen werden gefunden (Schmitt → Schmidt). Nummern und Kürzel (RE-2026-0012, SV-00004) müssen genau passen. Dieselbe Suche gilt im Suchfeld jeder Liste.
- **PostgreSQL-Bordmittel:** `pg_trgm` und `unaccent`; je Tabelle ein GIN-Trigramm-Index auf die Suchfelder des Modells, den der Server beim Start anlegt oder ersetzt.
- **Dubletten-Hinweis** beim Anlegen von Kontakten und Leads: gleiche E-Mail, gleiche Telefonnummer (auch anders geschrieben: +49 231 … = 0231/…) oder ähnlicher Name. Nur ein Hinweis – speichern geht trotzdem. Bei Leads lässt sich ein gefundener Kontakt mit einem Klick übernehmen.

### Dashboards (wie in Grafana, eingebaut)

- **Je App eine Übersicht** – erster Menüpunkt „Übersicht“ (Faktura: Umsatz, offene Posten, überfällig, Umsatz je Monat und Geschäftsbereich …; Vertrieb, Verträge, Projekte, Einsatzplanung, Außendienst, Einkauf, Lager, Fuhrpark, Arbeitssicherheit, Zeiterfassung, Mitarbeiter, Kontakte, Produkte). Dazu das Beispiel **Geschäftsführung** mit den wichtigsten Zahlen aller Bereiche.
- **Eigene Dashboards** (Recht „Dashboards gestalten“): anlegen, Panels ziehen und in der Größe ändern, privat oder mit Rollen bzw. allen teilen; jedes sichtbare Dashboard lässt sich kopieren und anpassen. Übersichten der Apps ändert, wer „Dashboards mit SQL (Entwicklung)“ hat (Recht `dashboard.manage`); löschen lassen sie sich nicht.
- **Panels ohne Code:** Bereich + Kennzahl (Anzahl, Summe, Durchschnitt …) + Gruppierung (Feld oder Zeitraster) + Filter wie in der Liste (auch `{{heute}}`, `{{heute+30}}`). Darstellung als Kennzahl (mit Vergleich zum Zeitraum davor), Linie, Balken, Ring, Tabelle oder Liste von Datensätzen; Klick führt zur gefilterten Liste. **Jede Person sieht nur, was sie lesen darf** – dasselbe Dashboard zeigt der Geschäftsführung alles und anderen ihren Ausschnitt.
- **Geschäftsbereich oben im Dashboard** (neben dem Zeitraum, steht in der Adresse und lässt sich so verlinken): filtert alle Panels, deren Bereich einen Geschäftsbereich hat – direkt oder über die Verknüpfung (Aufgabe → Projekt). Panels ohne Bezug zeigen „alle Bereiche“.
- **Panels mit SQL** (Recht `dashboard.sql`) für Entwickler, mit Platzhaltern wie in Grafana: `$__timeFilter(spalte)`, `$__from`, `$__to`, `$__interval`, `$__companies`, `$__user`, `$__areaFilter(spalte)`, `$__businessArea`. Erste Spalte = Beschriftung bzw. Zeit, weitere = Werte. Sicherheit: eigene Datenbank-Anmeldung `<datenbank>_reader` (bei jedem Start neues Zufallspasswort), jede Abfrage nur lesend, 15 Sekunden, höchstens 5000 Zeilen; gar nicht lesbar sind Zugangsdaten, Dateien, Notizen, Verläufe, Postfächer, Gesundheits-, Bank- und Lohndaten, Passwörter, private Adressen und Geburtstage. Gespeicherte SQL-Panels zeigen allen Betrachtern dasselbe – nur mit Bedacht teilen.
- **Datenmodell** (Dashboards › Datenmodell): jede Tabelle und Spalte mit Bedeutung aus Kraken, erlaubten Werten und Verweisen, suchbar, mit Abfrage-Gerüst zum Kopieren. Die Beschriftungen stehen auch als Kommentare in PostgreSQL – sichtbar in DBeaver, pgAdmin oder Grafana, falls es einmal daneben laufen soll.
- Diagramme mit Apache ECharts (Apache-2.0), Raster mit react-grid-layout (MIT); Farben der Reihen in fester Reihenfolge, für Farbschwäche und dunklen Modus geprüft.

### Für alle Bereiche

- **Fotos und Dateien** an jedem Datensatz; Fotos werden vor dem Hochladen auf 1600 px verkleinert. Kaputte Bilddateien verhindern keinen Ausdruck; HTML/SVG werden nie im Browser angezeigt, nur heruntergeladen.
- **Notizen** im Verlauf jedes Datensatzes (Ersatz für den Odoo-Chatter).
- **Kalender** (Umschalter „Kalender“ neben Liste/Board/Plantafel) in Zeiterfassung, Wartungsterminen, Unfallberichten, Begehungen, Feststellungen (Maßnahmenfrist), Vorsorge (nächste fällig), Projekten (Beginn–Ende), Aufgaben (Frist), Einsätzen, Bautagesberichten, Bestellungen (Liefertermin), Materialanforderungen (benötigt bis), Rechnungen und Eingangsrechnungen (fällig am), Inventuren. Rote Kante = überfällig bzw. zu prüfen, blass und durchgestrichen = erledigt/storniert, Feiertage an der Tageszahl.
- Für einen weiteren Bereich reicht ein Eintrag im Modell: `calendar: { start, end?, title, color?, filter?, warn?: { field, values?, unless?, empty?, overdue?, label? }, muted?, holidays? }` (FullCalendar, MIT). Feiertage: `GET /api/attendance/holidays?from=&to=`.
- **Navigation wie in Odoo**: Hauptmenü mit App-Kacheln und Menüsuche, oben die Menüleiste der offenen App, Zurück-Knopf auf jeder Seite.
- **Organigramm** (Umschalter neben der Liste) für Abteilungen mit Leitung und Mitarbeitern und für Mitarbeiter nach Vorgesetzten; für weitere Bereiche ein Eintrag `orgChart: { parent, subtitle?, members? }` im Modell.
- **Aktionen** als Knopf mit Eingabedialog (z. B. „Unterschreiben“), mit Rechteprüfung und Verlaufseintrag; Datensätze können sich nach einer Aktion sperren.

## Fahrplan zur Odoo-Ablösung

Reihenfolge so gewählt, dass jede Stufe für sich nutzbar ist und Odoo schrittweise abgeschaltet werden kann.

| Stufe | Inhalt | Ersetzt in Odoo |
| --- | --- | --- |
| 1 ✔ | Fundament, Stammdaten, Export, DIN-5008-PDF | Kontakte, Mitarbeiter-Stamm, Produkte, Benutzer |
| 2 | ✔ Odoo-Import für Stammdaten (API und CSV) · offen: Dateianhänge, Notizen/Aktivitäten | Chatter, Dokumente (Grundfunktion) |
| 3 ✔ | Projekte, Aufgaben (Board), Einsatzplanung (Plantafel mit Abwesenheiten), Fahrzeuge, Geschäftsbereiche, Projektvorlagen mit Fristen und Erinnerung, Geräte beim Kunden · offen: Kartenansicht, Zählerwechsel/Marktraumumstellung als Massenaufträge (Ablauf noch offen) | Projekt, Planung, Einsatzplanung (Studio), Eigenentwicklung ZW/MRU |
| 4 ✔ | Mein Tag, Bautagesbericht, Formular-Baukasten mit Hausanschlusskontrolle, Netzbetreiber-Beleg, PSA, LMRA, Übergabeprotokoll, offline, Leistungen aus Formularen ins Aufmaß | Studio-Worksheets |
| 5 ✔ | Leads für Privat- und Geschäftskunden (Board, Wiedervorlagen, Varianten, Wahlpositionen, Auftrag erhalten mit Projekt, Abschlussquote), Angebot, Auftrag, Aufmaß mit Prüfung/Freigabe, Aufmaßblätter hochladen mit Texterkennung und Zuordnung, Rechnung (Aufmaß/Pauschal, Abschlag, Schluss, Sammel, je Beleg), lückenlose Nummern, GoBD-Sperre, Pflichtangaben-Prüfung, Storno, XRechnung/ZUGFeRD (gegen die offiziellen Regeln geprüft), Skonto, Zahlungen und Teilzahlungen, Bankabgleich (camt), Mahnwesen, Versand per E-Mail, SEPA-Lastschrift (Mandate, Einzugsläufe, pain.008) · offen: PDF/A-Prüfung mit veraPDF, pain.008 gegen das offizielle Schema prüfen | CRM, Verkauf, LHInvoice |
| 6 ◐ | ✔ Materialanforderung mit Freigabe ab Betrag und Lieferstatus, Bestellung mit Freigabe und Wareneingang, Lager mit Fahrzeuglagern, Lagerplätze mit QR-Etiketten, Scannen am Handy, Inventur, Kabelstücke, Eingangsrechnungen mit Abgleich, Freigabe und DATEV-Export, Rechnungseingang per E-Mail mit E-Rechnung und Texterkennung, Weiterberechnung an Kunden, Odoo-Import von Lagerorten, Beständen und Kabelstücken · offen: Nachbestellregeln (Großhändler-Schnittstelle entfällt) | Einkauf, Lager, Approvals, cable_roll, Lieferstatus |
| 7 ◐ | ✔ Wartungstermine, Unfallberichte, Begehungen/Feststellungen, Personenschäden, Vorsorge · offen: Tank-/Servicekarten, Spritverbrauch, Dateianhänge (Nachweise, Unfalldokumente) | Fuhrpark, Studio-Objekte |
| ✚ | ✔ Suche über alles (Tippfehler, Umlaute) mit Dubletten-Hinweis; Dashboards je App und eigene (ohne Code oder SQL, nur lesend, Datenmodell) | Suche, Spreadsheet-Dashboards |
| ✚ | ✔ Serviceverträge mit Laufzeit, Verlängerung, Kündigungsfrist, wiederkehrenden Rechnungen (im Voraus/nachträglich, anteilig), Preisanpassung und Terminen vor Ort mit Formular | Abonnements, Field-Service-Wartung |
| ✚ | ✔ Kundendienst-Tickets aus E-Mail, Webformular und Telefon mit Fristen je Kategorie, Antwort per E-Mail und Einsatz vor Ort | Helpdesk |
| ✚ | ✔ Anpassen ohne Code: eigene Bezeichnungen, eigene Felder auch an Positionen, eigene Einrichtung als Paket exportieren/installieren | Studio |
| ✚ | ✔ Prozess-Editor Node-RED mit Kraken-Bausteinen (inkl. E-Mail mit PDF), Ereignisse aus der Datenbank, API-Schlüssel, 15 fertige Abläufe für die Odoo-Automatisierungen, im echten Node-RED getestet | Automatisierungsregeln, Serveraktionen |
| 8 ◐ | ✔ Kommen/Gehen mit RFID-Ausweis (Kiosk, Terminal, App), Tagesübersicht mit Pausen nach ArbZG, Hinweisen, Feiertagen je Bundesland und Zeitkonto, Urlaub/Krankheit mit Freigabe, Urlaubskonto und Übertrag, Abwesenheiten auf Plantafel und Kalender · offen: Spesen/Verpflegungspauschalen | Anwesenheit (hr_attendance), Urlaub (hr_holidays), Spesen |
| 9 ◐ | ✔ Rechnungsausgang/-eingang, E-Rechnung (XRechnung/ZUGFeRD), DATEV-Export, Mahnwesen, Offene Posten mit Bankabgleich · offen: Zahlungen an DATEV übergeben (bisher bucht DATEV die Bank selbst) | Buchhaltung (Belegseite) |
| 10 ◐ | ✔ Monatsexport nach DATEV LODAS (Stunden, Abwesenheiten mit Ausfallschlüssel, Nachweis) · offen: Testimport beim Steuerbüro, Zuschläge/Spesen, Stammdaten-Übergabe | Payroll |

Empfehlung: Finanzbuchhaltung und Lohnabrechnung nicht selbst nachbauen, sondern sauber an DATEV übergeben (Stufen 9 und 10). Das erspart Zertifizierungs- und Haftungsfragen.
