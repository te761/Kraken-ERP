# Demodaten

Ein fiktiver Netzbau-Betrieb zum Ausprobieren und Vorführen – für eine Test- oder Vorführ-Installation, nicht für den Betrieb.

```bash
docker compose exec api node dist/demo/cli.js                 # Grunddaten und alle Bereiche
docker compose exec api node dist/demo/cli.js --no-showcase   # nur die Grunddaten
```

**Grunddaten** (`apps/api/demo/base.json`, geladen von `apps/api/src/demo/base.ts`): 44 Kontakte mit Ansprechpartnern und Bankkonten, 7 Abteilungen, 21 Mitarbeitende, 31 Produkte, 9 Fahrzeuge, 6 Projekte, 30 Aufgaben, 145 Einsätze auf der Plantafel – Termine in der aktuellen Woche –, Hauptlager mit Regalen, Fächern, Fahrzeugbeständen und Kabelstücken, Wartungstermine, Unfallberichte, Begehungen, Personenschäden, Vorsorge. Alles wird angelegt wie über die Oberfläche (gleiche Prüfungen, Kraken vergibt die Nummern) und hat keine Odoo-Herkunft.

**Rundgang** (`apps/api/src/demo/showcase.ts`) – ergänzt alle übrigen Bereiche, bezogen auf heute:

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

Ein zweiter Lauf legt nichts doppelt an: Grunddaten und Rundgang werden übersprungen, wenn sie schon da sind.

**Schutz:** Der Befehl bricht ab, wenn die Datenbank schon eigene Daten enthält (Kontakte, Mitarbeiter, Projekte oder Produkte) – er würde erfundene Kunden und Bankkonten danebenlegen; mit `--force` trotzdem.
