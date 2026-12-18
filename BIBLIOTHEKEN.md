# Verwendete Bibliotheken und Lizenzen

Kraken selbst steht unter der **GNU AGPL-3.0** (siehe [LICENSE](LICENSE)). Grundsatz für Abhängigkeiten: Wir übernehmen bewährte Open-Source-Bausteine, aber nur mit **freizügigen Lizenzen** (MIT, Apache-2.0, BSD, ISC, OFL für Schriften). Sie sind mit der AGPL vereinbar und lassen dem Rechteinhaber zusätzlich andere Lizenzen offen. Fremden GPL/AGPL-Code übernehmen wir nicht.

Prüfen jederzeit mit:

```bash
node scripts/licenses.js apps/api
node scripts/licenses.js apps/web
node scripts/licenses.js apps/nodered
```

## Direkte Abhängigkeiten

### Backend (`apps/api`)

| Paket | Wofür | Lizenz |
| --- | --- | --- |
| @nestjs/common, core, platform-express | Server-Grundgerüst, Module, Rechteprüfung | MIT |
| drizzle-orm | Datenbankzugriff und Migrationen | Apache-2.0 |
| pg | PostgreSQL-Treiber | MIT |
| zod | Prüfung aller Eingaben | MIT |
| exceljs | Excel-Export (.xlsx) | MIT |
| pdfmake | PDF-Belege nach DIN 5008 | MIT |
| csv-parse | CSV-Exporte aus Odoo einlesen | MIT |
| reflect-metadata, rxjs | von NestJS benötigt | Apache-2.0 |
| smtp-server 3.20 | SMTP-Empfang für den Rechnungseingang (Nodemailer-Projekt) | MIT-0 |
| nodemailer 10.1.7 | E-Mail-Versand der Benachrichtigungen (ohne weitere Abhängigkeiten) | MIT-0 |
| mailparser 3.10 | E-Mails und Anhänge zerlegen (Nodemailer-Projekt) | MIT |
| @hyzyla/pdfium 2.1 | PDF-Text lesen und Seiten für die Texterkennung rendern; PDFium (Chrome) als WebAssembly | MIT (PDFium: BSD-3-Clause/Apache-2.0) |
| tesseract.js 7 | Texterkennung für gescannte Rechnungen; Tesseract als WebAssembly | Apache-2.0 |
| @tesseract.js-data/deu | deutsches Sprachmodell für Tesseract (aus dem npm-Paket, kein Nachladen) | MIT (Daten: Apache-2.0) |
| pdf-lib 1.17 | eingebettete Rechnungs-XML aus ZUGFeRD-PDFs lesen | MIT |
| fast-xml-parser 5.11 | XRechnung/ZUGFeRD (CII, UBL) lesen, ohne DTD/Entitäten | MIT |
| pngjs 7 | Seitenbilder für die Texterkennung | MIT |
| fflate 0.8 | ZIP-Datei der Datenauskunft (Datenschutz) | MIT |

### Prozess-Editor (`apps/nodered`)

| Paket | Wofür | Lizenz |
| --- | --- | --- |
| node-red 5.0.12 | Abläufe ohne Programmierung zusammenstecken (OpenJS Foundation, breit im Einsatz) | Apache-2.0 |
| node-red-node-email | E-Mails aus Abläufen senden | Apache-2.0 |
| node-red-contrib-kraken | eigene Bausteine für Kraken (in diesem Repository) | Apache-2.0 |

Unter den indirekten Abhängigkeiten von Node-RED stehen außerdem `npm` (Artistic-2.0, frei weitergebbar), `spdx-exceptions` (CC-BY-3.0, nur Daten), `@zone-eu/mailsplit` (wahlweise MIT) sowie `pause` und `cli-table` ohne Lizenzfeld (laut Quelle MIT). Keine davon verpflichtet, eigenen Code offenzulegen.

### Oberfläche (`apps/web`)

| Paket | Wofür | Lizenz |
| --- | --- | --- |
| react, react-dom | Oberfläche | MIT |
| react-router-dom | Seiten und Adressen | MIT |
| @tanstack/react-query | Laden und Zwischenspeichern von Daten | MIT |
| @tanstack/react-table | Listen: Spalten wählen, Breite ziehen, Mehrfachauswahl | MIT |
| signature_pad | Unterschrift mit Finger oder Stift im Bautagesbericht | MIT |
| FullCalendar 6.1.22 (core, react, daygrid, timegrid, list, interaction) | Kalenderansicht (Monat, Woche, Liste); bündelt preact (MIT). Nur die freien Pakete, keine Premium-Ansichten | MIT |
| lucide-react 1.59.0 | Linien-Symbole der Apps und Menüpunkte (auf getönten Quadraten) | ISC |
| bpmn-js 18 | Editor und Anzeige der BPMN-2.0-Ablaufdiagramme der QM-Prozesse (bpmn.io) | MIT-ähnlich (bpmn.io-Lizenz): Nutzung, Änderung und Verkauf frei; **das bpmn.io-Logo unten rechts im Editor muss sichtbar bleiben** (Lizenzbedingung) |
| Apache ECharts 6.1.0 | Diagramme der Dashboards (Linie, Balken, Ring), nur die benötigten Teile | Apache-2.0 |
| react-grid-layout 2.3.0 | Raster der Dashboards: Panels ziehen und in der Größe ändern (wie in Grafana) | MIT |
| vis-timeline (Standalone) | Plantafel der Einsatzplanung; bündelt moment, hammer.js, xss, uuid, vis-data (alle MIT bzw. Apache-2.0/MIT) | Apache-2.0 oder MIT |
| barcode-detector 3.2.3 | Barcode-/QR-Leser der Kamera, wo der Browser keinen eigenen hat (iPhone, Firefox, Linux); wird erst beim Einschalten der Kamera geladen | MIT |
| zxing-wasm 3.1.6 | ZXing-C++ als WebAssembly (bringt barcode-detector mit); die .wasm-Datei liefern wir selbst aus | MIT (ZXing-C++: Apache-2.0) |
| qrcode-generator 2.0.4 (Kazuhiko Arase) | QR-Code zum Einrichten der Authenticator-App (Zwei-Faktor-Anmeldung); ohne Abhängigkeiten, gezeichnet als SVG-Pfad | MIT |
| @fontsource/barlow, barlow-semi-condensed | Schrift, selbst gehostet (kein Google-Abruf, DSGVO) | OFL-1.1 |

## Indirekte Abhängigkeiten (Stand der Prüfung)

- **Backend:** 309 Pakete, davon 274 MIT, 17 ISC, 6 Apache-2.0, 3 BSD-3-Clause, Rest ebenfalls freizügig.
- **Oberfläche:** 15 Pakete, alle MIT, Apache-2.0/MIT bzw. OFL-1.1.

Sonderfälle, bewusst geprüft:

| Paket | Kommt über | Befund |
| --- | --- | --- |
| jszip | exceljs | wahlweise MIT oder GPL-3 – wir nutzen es unter MIT |
| pako | exceljs | MIT und Zlib, beide freizügig |
| @zone-eu/mailsplit | mailparser | wahlweise MIT oder EUPL-1.1 – wir nutzen es unter MIT |
| chainsaw | exceljs | MIT/X11, freizügig |
| png-js | pdfmake | package.json ohne Angabe, beiliegende Lizenzdatei: MIT |
| buffers | exceljs → unzipper → binary | **keine Lizenzangabe.** Wird nur zum *Einlesen* von Excel-Dateien gebraucht; unser Code schreibt nur. Risiko gering, aber vor einem Verkauf des ERP klären oder Excel-Import mit anderer Bibliothek bauen. |

## Bewusst nicht übernommen

| Kandidat | Lizenz | Warum nicht |
| --- | --- | --- |
| react-admin, Refine | MIT | Unsere Oberfläche entsteht bereits aus den Modellbeschreibungen; ein zweites Gerüst würde das doppeln. |
| @tanstack/react-table 9 | MIT | Neue, noch junge Schnittstelle. Version 8 ist stabil und gut dokumentiert. |
| FullCalendar Resource Timeline | kommerziell | Nur der Kern ist MIT; die Ressourcen-Ansicht (Mitarbeiter × Tage) braucht eine Lizenz. vis-timeline kann das frei. |
| Grafana | AGPLv3 (seit 2021) | Code nicht übernommen; Dashboards sind eigener Code mit ECharts. Grafana könnte unverändert als eigener Dienst daneben laufen (Nur-Lese-Anmeldung, Kommentare im Datenmodell). |
| Odoo Planung, Außendienst, Gantt, Arbeitsblatt | Odoo Enterprise (proprietär) | Nicht Open Source. Übernommen wurden nur Abläufe und Datenmodell aus der eigenen Odoo-Datenbank. |
| pdf-lib | MIT | Zu niedrig angesiedelt für Tabellen und Seitenumbrüche (Rechnungen). Bleibt Option für PDF-Anhänge bei E-Rechnungen. |
| Code aus Odoo, ERPNext, Dolibarr | LGPL/GPL/AGPL | Andere Programmiersprache (Python/PHP) und Lizenzpflichten. Übernommen werden nur Konzepte und Datenmodelle. |
| Odoo-Enterprise-Code | proprietär | Darf nicht verwendet werden. |

## Vorgemerkt für die nächsten Stufen

| Paket | Wofür | Lizenz |
| --- | --- | --- |
| pg-boss | Hintergrundjobs und Zeitpläne in PostgreSQL (ersetzt Odoo-Cron und queue_job, kein Redis nötig) | MIT |
| openid-client | Anmeldung mit Microsoft-Konto (ersetzt auth_oidc) | MIT |
| nodemailer | E-Mail-Versand | MIT-0 |

## Prüfwerkzeug E-Rechnung (nur Entwicklung, `tools/einvoice-check`, nicht im Docker-Image)

| Werkzeug | Zweck | Lizenz |
| --- | --- | --- |
| Saxon-HE (Python-Paket saxonche 12) | XSLT 2.0/3.0 für die Prüfregeln | MPL-2.0 |
| lxml | XML-Schema-Prüfung, Schematron lesen | BSD-3-Clause |
| pypdf | eingebettete XML aus ZUGFeRD-PDFs | BSD-3-Clause |
| EN-16931-Validierungsartefakte (CEN/TC 434, ConnectingEurope/eInvoicing-EN16931) | CII-Schema D16B und Geschäftsregeln – werden beim ersten Lauf geklont, nicht mitgeliefert | EUPL-1.2 |
| XRechnung-Schematron (KoSIT, itplr-kosit/xrechnung-schematron) | XRechnung-3.0-Regeln – werden beim ersten Lauf geklont, nicht mitgeliefert | Apache-2.0 |

## Testdaten SEPA (nur Tests, `apps/api/test/fixtures/sepa`, nicht im Docker-Image)

| Datei | Zweck | Herkunft und Lizenz |
| --- | --- | --- |
| pain.001.001.09.xsd, pain.008.001.08.xsd | Schema-Prüfung der Überweisungs- und Lastschriftdateien | ISO-20022-Nachrichtenschemas (frei veröffentlicht von der ISO 20022 Registration Authority), unverändert aus dem Python-Paket sepaxml 2.7.0 (MIT) |
