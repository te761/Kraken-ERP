# ISO-20022-Schemas für die SEPA-Dateien

- `pain.001.001.09.xsd` – Überweisung (Zahlungslauf)
- `pain.008.001.08.xsd` – Basislastschrift (Lastschrift-Lauf)

Unveränderte Schemas der ISO-20022-Nachrichten (erzeugt mit dem ISO 20022 Standards Editor), entnommen dem
Python-Paket [sepaxml](https://pypi.org/project/sepaxml/) 2.7.0 (`sepaxml/schemas`). `test/sepa-schema.test.mjs`
prüft die erzeugten Dateien damit über `xmllint`, ersatzweise über Python mit `lxml`; fehlt beides, werden diese
Tests übersprungen.
