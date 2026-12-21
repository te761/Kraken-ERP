## Branchenneutral: eigene Felder, Vorlagenpakete, Module

Kraken selbst enthält keine Branchen-Inhalte. Was ein Betrieb braucht, kommt als Daten dazu:
- **Eigene Felder** (Einstellungen › Eigene Felder, wie Odoo Studio): Feld an einem Bereich anlegen (Text, Zahl, Betrag, Datum, Ja/Nein, Auswahl, Verweis …), mit Abschnitt im Formular, Liste, Suche und Pflicht.
  - Die Werte stehen als JSONB in der Spalte `custom` der Tabelle, mit GIN-Index.
  - Die Datenbank prüft Typ, Pflicht, Auswahlwerte und Verweise (Trigger `kraken_custom_check`) und räumt beim Löschen eines Feldes auf.
  - In API, Export und Automatisierungen heißt ein Feld `x_<kürzel>`. Filtern, Sortieren und Suchen funktionieren wie bei festen Feldern.
  - Ein Feld kann als „Nummer zum Zuordnen von Belegen“ markiert sein (Aufmaßblätter), und es kann ein Feld aus Odoo übernehmen („Feld beim Import“).
- **Eigene Felder an Positionen** von Aufträgen, Rechnungen, Bestellungen und Eingangsrechnungen (z. B. Kostenstelle). Gleichnamige Felder wandern von der Auftrags- in die Rechnungsposition und von der Bestell- in die Eingangsrechnungsposition (Trigger `kraken_copy_custom`).
- **Eigene Bezeichnungen** (Einstellungen › Eigene Bezeichnungen): Bereiche und Felder umbenennen, z. B. „Aufmaß“ → „Leistungsnachweis“ oder das Feld „Frist“ der Aufgaben → „Fertig bis“. Gilt in Menü, Listen, Formularen, Export und Automatisierungen; Löschen stellt den Standard wieder her.
- **Vorlagenpakete** (Einstellungen › Vorlagenpakete, `apps/api/packages/*.json`): Geschäftsbereiche, Projektvorlagen mit Schritten, Formulare, eigene Felder, eigene Bezeichnungen, Geräte-Arten, Steuerhinweise und Ticketkategorien.
  - **Eigene Einrichtung exportieren** lädt das alles als Paketdatei herunter; „Paketdatei installieren …“ spielt sie in einem anderen Kraken ein (z. B. vom Test- ins Livesystem). Geschäftsdaten sind nicht enthalten.
  - Installieren legt nur Fehlendes an und lässt sich wiederholen; Voraussetzungen werden mit installiert.
  - Mitgeliefert: „Außendienst: Grundformulare“ und „Energie & Netzbau“.
  - Kommandozeile: `node dist/packages/cli.js install <paket>`; beim Odoo-Import: `--package <paket>`.
- **Module** (Einstellungen › Module): Vertrieb, Geschäftsbereiche/Vorlagen, Einsatzplanung, Tagesberichte, Formulare, Aufmaß, Bankabgleich, Geräte, Lager, Reststücke, Einkauf, Eingangsrechnungen, Fuhrpark, Arbeitssicherheit, Zeiterfassung, Abwesenheiten, Serviceverträge, SEPA-Lastschrift, SEPA-Überweisung, Tickets und Lohnexport lassen sich ausschalten.
  - Ausgeschaltet heißt: nicht im Menü, Verweise ausgeblendet, API antwortet 404. Die Daten bleiben erhalten.
  - Abhängigkeiten werden geprüft (z. B. Einkauf braucht Lager).
- **Nachschlagetabellen statt fester Listen:** Geräte-Arten (mit „Leistung zusammenzählen“ für die installierte Leistung am Projekt) und Steuerhinweise (Pflichttext auf der Rechnung für Positionen mit passendem Satz).
  - Die Phase „storniert“ ist ein Kennzeichen, kein Name.
  - Formularfelder sagen selbst, aus welchem Feld der Aufgabe sie vorbelegt werden.
- Ein Test schlägt fehl, sobald Branchenbegriffe im Code auftauchen; sie gehören in Vorlagenpakete.

