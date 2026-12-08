# Daten aus Odoo übernehmen

Der Import übernimmt Kontakte (mit Ansprechpartnern und Bankkonten), Abteilungen, Mitarbeiter, Produktkategorien, Produkte, Fahrzeuge, Aufgabenphasen, Projekte, Aufgaben und – über die Zuordnungsdatei (siehe unten) – Studio-Modelle für Einsatzplanung, Fuhrpark und Arbeitssicherheit: Wartungstermine mit Stichwörtern, Unfallberichte, Begehungen mit Feststellungen und Phasen, Personenschäden mit Körperteilen und Phasen, Vorsorge – und das Lager: Lagerorte, Bestände und Kabelstücke (Eigenmodul `cable_roll`). Auswahlwerte aus Studio werden über ihren Text zugeordnet; was nicht passt, steht unter „Hinweise“ im Bericht. Erledigte Wartungstermine aus Odoo erzeugen keinen zweiten Folgetermin. Jeder Datensatz durchläuft dieselbe Prüfung wie eine Eingabe in der Oberfläche; im Verlauf steht „Odoo-Import“. Über die Odoo-API kommen außerdem die Dateianhänge (bis 15 MB je Datei, Datum bleibt erhalten) und die Notizen/Nachrichten mit Text an Kontakten, Mitarbeitern, Produkten, Fahrzeugen, Projekten, Aufgaben und den Fuhrpark-/Arbeitssicherheits-Objekten mit; Statusmeldungen ohne Text, Verweise auf Webadressen und Dateien an nicht übernommenen Datensätzen (z. B. Rechnungen) bleiben draußen. Im CSV-Export fehlt die Zuordnung, dort entfällt dieser Schritt mit Hinweis. Ein erneuter Lauf aktualisiert nur, was sich in Odoo geändert hat – Odoo und ERP können also eine Weile parallel laufen. Nach der Umstellung den Import sperren (siehe „Umstellung abgeschlossen“).

```bash
# Demodaten für alle Bereiche (fiktiver Netzbau-Betrieb, siehe unten)
docker compose exec api node dist/importer/cli.js --demo
# nur der Odoo-Teil (Stammdaten, Projekte, Einsätze, Lager, Fuhrpark, Arbeitssicherheit)
docker compose exec api node dist/importer/cli.js --demo --no-showcase

# Live aus Odoo (API-Schlüssel: in Odoo unter Mein Profil › Kontosicherheit › Neuer API-Schlüssel)
docker compose exec -e ODOO_URL=https://firma.odoo.com -e ODOO_DB=firma \
  -e ODOO_USER=import@firma.de -e ODOO_API_KEY=… api node dist/importer/cli.js --odoo

# Aus CSV-Exporten (Odoo: Liste › Exportieren › „Importkompatibler Export“, Datei je Modell, z. B. res.partner.csv)
docker compose cp ./odoo-export api:/tmp/odoo-export
docker compose exec api node dist/importer/cli.js --csv /tmp/odoo-export

# Mit Zuordnung der eigenen Felder und Studio-Modelle
docker compose cp ./zuordnung.json api:/tmp/zuordnung.json
docker compose exec api node dist/importer/cli.js --odoo --mapping /tmp/zuordnung.json
```

**Zuordnungsdatei:** Odoo-Standardfelder kennt der Import selbst. Was jede Installation anders nennt – eigene Felder aus Odoo Studio (`x_studio_…`) und eigene Studio-Modelle (z. B. für Einsatzplanung oder Unfallberichte) –, steht in einer JSON-Datei. Vorlage mit allen Schlüsseln und ihrer Bedeutung: [`odoo-mapping.example.json`](odoo-mapping.example.json); ein vollständiges Beispiel sind die Demodaten (`apps/api/demo/odoo-export/mapping.json`).

```json
{
  "models": { "assignment": "x_planning", "accident": "x_vehicle_accident" },
  "fields": {
    "employee": { "personnelNumber": "x_studio_staff_no", "weeklyHours": "x_studio_hours_per_week" },
    "assignment": { "employee": "x_studio_employee_id", "vehicle": "x_studio_vehicle_id" }
  },
  "customFields": { "task.netzbetreiber": "x_studio_grid_operator" }
}
```

- `models`: Studio-Modell je Bereich (`assignment`, `maintenanceTag`, `maintenance`, `accident`, `inspection`, `findingStage`, `finding`, `bodyPart`, `injuryStage`, `injury`, `healthCheck`). Ohne Eintrag wird der Bereich übersprungen.
- `fields`: Odoo-Feld je Schlüssel. Bei Studio-Modellen sind die Felder vorbelegt, die Studio selbst anlegt (`x_name`, `x_active`, `x_color`, `x_studio_sequence`, `x_studio_stage_id`, `x_studio_priority`, `x_studio_partner_id`, `x_studio_date`, `x_studio_date_start`, `x_studio_date_stop`, `x_studio_notes`, `x_studio_value`, `x_studio_company_id`, `x_studio_tag_ids`).
- `customFields`: „Feld beim Import“ für eigene Felder in Kraken (`modell.code`), überschreibt für diesen Lauf den Wert aus Einstellungen › Eigene Felder.

Gesucht wird `--mapping`, dann die Umgebungsvariable `ODOO_MAPPING`, dann `mapping.json` im CSV-Ordner. Unbekannte Schlüssel brechen mit einer Meldung ab (Tippfehler sollen nicht still nichts übernehmen). Ohne Zuordnung übernimmt der Import nur Standardfelder.

**Demodaten:** `--demo` lädt zuerst den Odoo-Teil (44 Kontakte, 21 Mitarbeiter, 31 Produkte, 6 Projekte, 30 Aufgaben, 145 Einsätze – Termine in der aktuellen Woche –, Lager Musterstadt mit Regalen, Fächern, Fahrzeugbeständen und Kabelstücken, Fuhrpark, Arbeitssicherheit) und ergänzt dann alle übrigen Bereiche, bezogen auf heute:

| Bereich | Was drin ist |
|---|---|
| Benutzer und Rollen | 9 Demo-Benutzer mit Mitarbeiter und passender Rolle, ein Kiosk-Benutzer; Passwort für alle `Demo-Kraken-2026` (Liste am Ende der Ausgabe) |
| Vertrieb | 6 Leads: neu, Ortstermin, überfällige Wiedervorlage, Angebot versandt, gewonnen (mit Auftrag und Projekt), verloren |
| Faktura | Rahmenauftrag nach Aufmaß (Aufmaß freigegeben und abgerechnet, zweites Aufmaß zur Freigabe), Festpreisauftrag mit Abschlagsrechnung, Zahlung mit Skonto, Teilzahlung, Mahnung, Gutschrift, Entwurf |
| Verträge und Lastschrift | 3 PV-Wartungsverträge mit SEPA-Mandat, Vertragsrechnungen, verbuchter Lastschrift-Lauf, eine Kündigung |
| Bank | Kontoauszug (camt.053) mit zugeordneter Zahlung, unbekanntem Eingang und Abbuchung |
| Einkauf und Lager | Materialanforderungen, Bestellung mit Freigabe → Wareneingang → Eingangsrechnung → bezahlt, offene Bestellung, Subunternehmer-Rechnung zur Prüfung, Lagerbewegungen, Kabelabschnitte, laufende Inventur |
| Zeiterfassung und Urlaub | Stempel der letzten 28 Arbeitstage (Kiosk und App, Teilzeit), heute angemeldete Kolonne, alle Hinweise (automatisch beendet, über 10 Std., vor Arbeitsbeginn, Ruhezeit, Sonntag, keine Anwesenheit), Urlaub, Krankheit, Berufsschule, Überstundenabbau, offene Anträge, Urlaubskorrektur |
| Lohn | Überstundenauszahlung, LODAS-Datei für den Vormonat |
| Spesen | Verpflegung, Fahrtkosten, Beleg mit PDF, Dienstreise mit Übernachtung, genehmigter Vorschuss |
| Fuhrpark | Tankkarten, Tankungen über zwei Monate, Wartungspläne, Leasing- und Versicherungsverträge (einer läuft bald aus), auffälliger Kilometerstand zur Bestätigung |
| Tickets | Störung mit Einsatz vor Ort, Kundenanfrage mit Antwort, gelöstes Ticket, internes IT-Anliegen |
| Qualitätsmanagement | Dokumente mit Prüfung und Freigabe (Vier-Augen) und Lesebestätigung, Prozesslandkarte, Gefährdungsbeurteilung mit Maßnahmen nach STOP, Risiken und Chancen |
| Schulungen | Online-Kurs mit Test (von einem Monteur bestanden), Präsenzunterweisung mit Teilnahme und nächster Termin, Schulungspflichten, externer Nachweis |
| Leistungen | Leistungsarten mit Kontingent, Tagesvorgaben, Tagesleistungen (freigegeben/offen), Adressaufträge im Projekt |
| Außendienst | Bautagesberichte (einer unterschrieben), Formulare (LMRA abgeschlossen, PSA-Prüfung offen), Projektvorlage, Geräte beim Kunden |

Ein zweiter Lauf von `--demo` ändert am Rundgang nichts (er wird übersprungen). Die Demodaten sind für eine Test- oder Vorführ-Installation gedacht, nicht für den Betrieb.

**Schutz beim Import:** Die Odoo-Adresse muss mit `https://` beginnen – der API-Schlüssel steht im Anfragetext und ginge sonst unverschlüsselt durchs Netz (nur der eigene Rechner ist ausgenommen; `ODOO_ALLOW_HTTP=1` erlaubt `http://` ausdrücklich, z. B. im internen Netz). Umleitungen folgt der Import nicht. Jeder Aufruf hat eine Zeitgrenze (120 s, `ODOO_TIMEOUT_MS`) und Antworten sind auf 256 MB begrenzt. Anhänge werden erst nach ihrer Größe geprüft und nur geladen, wenn sie höchstens 15 MB groß sind. **`--demo` bricht ab, wenn die Datenbank schon eigene Daten enthält** (Kontakte, Mitarbeiter, Projekte oder Produkte ohne Odoo-Herkunft) – es würde erfundene Kunden und Bankkonten danebenlegen; mit `--force` trotzdem. Die Berichtsdatei (`--report`) wird nur für den Benutzer lesbar gespeichert (Rechte 600), sie enthält Namen von Datensätzen.

**Umstellung abgeschlossen:** Sobald Kraken das führende System ist, den Import sperren – ein alter Cronjob oder ein Skript aus der Probephase würde sonst Adressen, Preise, Archivierungen und Bankkonten auf den Odoo-Stand zurücksetzen und im Lager Inventurdifferenzen buchen.

```bash
docker compose exec api node dist/importer/cli.js --cutover-done "Start mit Kraken"   # sperren (Vermerk optional)
docker compose exec api node dist/importer/cli.js --status                            # letzter Import, Sperre, seit dem Import geändert
docker compose exec api node dist/importer/cli.js --cutover-reopen                    # Sperre aufheben
```

Danach bricht jeder Import mit Exit-Code 3 ab und nennt, wie viele aus Odoo übernommene Datensätze seit dem Import in Kraken geändert wurden (je Bereich); nur mit `--force` läuft er trotzdem. Auch ohne Sperre steht diese Zahl im Bericht, wenn ein Lauf solche Änderungen überschreibt.

**Werte, die der Import umdeutet** (alle mit Hinweis im Bericht, wo es nicht eindeutig ist):
- **Zahlungsbedingung:** Ziel ist die Frist mit „netto“, sonst die längste; Skonto wird übernommen, wenn Prozent und Frist zusammenstehen („10 Tage 2 % Skonto, 30 Tage netto“ → Ziel 30 Tage, Skonto 2 % binnen 10 Tagen). Bei mehreren Fristen oder nicht erkanntem Skonto steht die Lesart unter „Hinweise“.
- **Steuersatz der Produkte:** 19 %, 7 % und 0 % aus Name oder Kennung der Odoo-Steuer; „steuerfrei“, § 13b, innergemeinschaftlich und Ausfuhr werden 0 %. Ohne oder mit unbekannter Steuer wird 19 % gesetzt **und das Produkt unter „Hinweise“ genannt**.
- **Zahlen in CSV-Dateien:** Dezimalkomma und Tausenderpunkt wie aus Excel mit deutschem Zahlenformat („1.234,56“) werden verstanden, ebenso der Odoo-Export mit Dezimalpunkt. Ein einzelner Punkt ohne Komma gilt als Dezimalpunkt („1.234“ = 1,234).

Am Ende steht ein Bericht: neu, geändert, unverändert, Fehler – und für jeden nicht übernommenen Datensatz der Grund (z. B. ungültige IBAN). Die Demodaten enthalten absichtlich eine falsche IBAN, damit man das sieht. `--report bericht.json` speichert den Bericht, `--strict` beendet mit Fehlercode, sobald etwas nicht übernommen wurde.

Abbildung der Odoo-Felder (u. a.):

| Odoo | ERP |
| --- | --- |
| `l10n_de_datev_identifier_customer` / `l10n_de_datev_identifier` | Debitoren- / Kreditorennummer |
| `customer_rank`, `supplier_rank` | Kunde, Lieferant |
| `property_payment_term_id` | Zahlungsziel in Tagen |
| Zuordnung `employee.personnelNumber` (sonst `registration_number`) | Personalnummer |
| `private_street_name` + `private_street_number` (sonst aus `private_street` getrennt) | Straße, Hausnummer |
| `employee_type`, Zuordnung `employee.weeklyHours` | Beschäftigungsart |
| `type` + `is_storable` | Produktart |
| `project.task.user_ids` (Benutzer) | Ausführende (Mitarbeiter mit diesem Benutzer) |
| Zuordnung `task.*` und eigene Felder mit „Feld beim Import“ | Belegnummer, Region, Koordinaten … und eigene Felder der Aufgabe |
| Studio-Modell `assignment`: Mitarbeiter, Projekt, Fahrzeug, Start/Ende (sonst Datum → 7–16 Uhr), Label | Einsatz |
| `taxes_id` | Umsatzsteuersatz |

**Lager aus Odoo:**

- **Lagerorte** (`stock.location`, `stock.warehouse`): interne Orte werden Lager › Regal › Fach mit ihrem Odoo-Barcode. Odoos Sichtorte („MSTD“, „Physische Lagerorte“) entfallen; der Bestandsort eines Odoo-Lagers heißt wie das Lager (z. B. „Musterstadt“, Kürzel MSTD) und übernimmt beim ersten Lauf das mitgelieferte Hauptlager. Andere interne Orte direkt unter einem Sichtort werden eigene Lager („MSTD – Eingang“). Steht ein Kennzeichen im Namen („Crafter MU-NB 401“), wird es das Fahrzeuglager. Lieferanten-, Kunden-, Inventur- und Ausschussorte zeigen auf die vorhandenen technischen Orte, Transit- und Fertigungsorte werden nicht übernommen.
- **Bestand** (`stock.quant`): Menge je Produkt und Platz, mehrere Lose zusammengefasst. Die Übernahme ist eine gebuchte Bewegung gegen „Inventurdifferenz“ („Übernahme aus Odoo …“) – nachvollziehbar wie jede andere Buchung. Ein erneuter Lauf bucht nur die Differenz; was in Odoo nicht mehr liegt, geht an den übernommenen Orten auf 0. **Bis zur Umstellung gilt damit Odoo für diese Orte** – danach den Import sperren (`--cutover-done`). Negative Odoo-Bestände werden mit 0 übernommen, Dienstleistungen und unbekannte Produkte stehen unter „Hinweise“. Varianten (`product.product`) werden über ihre Vorlage zugeordnet, sonst über „[Referenz] Name“.
- **Kabelstücke** (`cable.roll`): Nummer, Kabel, Charge, ursprüngliche und Restlänge, Platz, Status. Das Zuschnittprotokoll (`cable.roll.cut.log`) steht als Text in der Notiz und bucht keinen Verbrauch nach – der ist im Odoo-Bestand schon enthalten. Am Produkt wird „Kabelstücke einzeln verfolgen“ übernommen.

Nummernkreise laufen nach dem Import hinter den höchsten Odoo-Nummern weiter (auch KP- für Kabelstücke). Benutzerkonten werden bewusst nicht übernommen.

