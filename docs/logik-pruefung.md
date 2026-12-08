# Korrekturen aus der Logik-Prüfung

- **Mahnen:** Die nächste Mahnstufe ist erst nach `DUNNING_GAP_DAYS` Tagen (Standard 7, die Frist des vorigen Schreibens) möglich; vorher meldet Kraken das früheste Datum.
- **Leistungsbonus:** Die eigene Tagesleistung gibt eine andere Person frei (Datenbank-Regel); „Monat freigeben“ überspringt die eigenen Einträge.
- **Serviceverträge:** Die Preisanpassung läuft vor der Rechnungserstellung (gilt ab dem Stichtag), der Tageslauf wird nie doppelt gestartet, und ein Vertrag endet erst, wenn die letzte Rechnung (nachträgliche Abrechnung) erzeugt ist.
- **Bestellungen:** Kam die Ware vor „als bestellt markieren“, springt die Bestellung beim Markieren sofort auf „geliefert“.
- **Meine Tickets:** Dateien der Bearbeitenden (intern) sind für die anfragende Person nicht abrufbar.
