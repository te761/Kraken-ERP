## SEPA-Lastschrift

- **Mandat am Kunden** (Kontakt › Zahlung): Zahlungsart Lastschrift, Mandatsreferenz, Datum der Unterschrift, Bankkonto. Die Datenbank prüft: Referenz nur mit SEPA-Zeichen, Datum nicht in der Zukunft, Konto gehört dem Kunden. Gläubiger-ID am Unternehmen (mit Prüfziffer).
- Neue Rechnungen übernehmen die Zahlungsart des Kunden und tragen den Hinweis auf den Einzug (Vorabankündigung mit Mandatsreferenz und Gläubiger-ID).
- **Lastschrift-Läufe** (Faktura › Lastschrift-Läufe): Einzugstag wählen, „Fällige einsammeln“ übernimmt alle offenen Lastschrift-Rechnungen bis zu diesem Tag (unvollständige Mandate und Rechnungen, deren Vorabankündigung noch keine `SEPA_PRENOTICE_DAYS` Tage – Standard 14 – zurückliegt, werden mit Grund übersprungen). „Datei erzeugen und verbuchen“ legt die **pain.008-Datei** (SEPA Core, Folgelastschrift) zum Hochladen ins Online-Banking an, bucht die Zahlungen und sperrt den Lauf. Rücklastschriften erfasst man wie gewohnt als Zahlung bzw. im Bankabgleich. Steht an einer Rechnung ein [Sicherheitseinbehalt](sicherheiten-bauabzugsteuer.md), wird nur der fällige Teil eingezogen.
- Das Dateiformat folgt pain.008.001.08 und wird in den Tests gegen das offizielle ISO-20022-Schema geprüft (`apps/api/test/sepa-schema.test.mjs`); vor dem ersten echten Einzug trotzdem einmal mit der Bank testen.
- Lieferanten bezahlen: [SEPA-Überweisung (Zahlungsläufe)](sepa-ueberweisung.md).

