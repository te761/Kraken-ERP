# Daten aus Odoo übernehmen

Der Import übernimmt Kontakte (mit Ansprechpartnern und Bankkonten), Abteilungen, Mitarbeiter, Produktkategorien, Produkte, Fahrzeuge, Aufgabenphasen, Projekte, Aufgaben und die Einsatzplanung (Studio-Objekt `x_assignment`) sowie die Studio-Objekte für Fuhrpark und Arbeitssicherheit: Wartungstermine mit Stichwörtern, Unfallberichte, Begehungen mit Feststellungen und Phasen, Personenschäden mit Körperteilen und Phasen, Vorsorge – und das Lager: Lagerorte, Bestände und Kabelstücke (Eigenmodul `cable_roll`). Auswahlwerte aus Studio werden über ihren Text zugeordnet; was nicht passt, steht unter „Hinweise“ im Bericht. Erledigte Wartungstermine aus Odoo erzeugen keinen zweiten Folgetermin. Jeder Datensatz durchläuft dieselbe Prüfung wie eine Eingabe in der Oberfläche; im Verlauf steht „Odoo-Import“. Über die Odoo-API kommen außerdem die Dateianhänge (bis 15 MB je Datei, Datum bleibt erhalten) und die Notizen/Nachrichten mit Text an Kontakten, Mitarbeitern, Produkten, Fahrzeugen, Projekten, Aufgaben und den Fuhrpark-/Arbeitssicherheits-Objekten mit; Statusmeldungen ohne Text, Verweise auf Webadressen und Dateien an nicht übernommenen Datensätzen (z. B. Rechnungen) bleiben draußen. Im CSV-Export fehlt die Zuordnung, dort entfällt dieser Schritt mit Hinweis. Ein erneuter Lauf aktualisiert nur, was sich in Odoo geändert hat – Odoo und ERP können also eine Weile parallel laufen.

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

**Schutz beim Import:** Die Odoo-Adresse muss mit `https://` beginnen – der API-Schlüssel steht im Anfragetext und ginge sonst unverschlüsselt durchs Netz (nur der eigene Rechner ist ausgenommen; `ODOO_ALLOW_HTTP=1` erlaubt `http://` ausdrücklich, z. B. im internen Netz). Umleitungen folgt der Import nicht. Jeder Aufruf hat eine Zeitgrenze (120 s, `ODOO_TIMEOUT_MS`) und Antworten sind auf 256 MB begrenzt. Anhänge werden erst nach ihrer Größe geprüft und nur geladen, wenn sie höchstens 15 MB groß sind. **`--demo` bricht ab, wenn die Datenbank schon eigene Daten enthält** (Kontakte, Mitarbeiter, Projekte oder Produkte ohne Odoo-Herkunft) – es würde erfundene Kunden und Bankkonten danebenlegen; mit `--force` trotzdem. Die Berichtsdatei (`--report`) wird nur für den Benutzer lesbar gespeichert (Rechte 600), sie enthält Namen von Datensätzen.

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

