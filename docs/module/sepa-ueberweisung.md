## SEPA-Überweisung: Zahlungsläufe für Eingangsrechnungen

Freigegebene Eingangsrechnungen werden nicht mehr einzeln im Onlinebanking abgetippt: Ein **Zahlungslauf** sammelt alles,
was fällig ist, zieht Skonto ab, solange die Frist läuft, und erzeugt eine **pain.001-Datei** zum Hochladen ins
Onlinebanking (oder per EBICS). Gleichzeitig verbucht er die Zahlungen an den Eingangsrechnungen. Das Gegenstück für
Kundenrechnungen ist die [SEPA-Lastschrift](sepa-lastschrift.md).

### Ablauf

1. **Faktura › Zahlungsläufe › Neu.** Vorgeschlagen werden:
   - als **Ausführungstag** der nächste Bankarbeitstag;
   - als **Fällig bis** eine Woche später, also bis zum nächsten Lauf.

   Beides lässt sich ändern. Der Ausführungstag muss ein Bankarbeitstag (TARGET2) sein und darf nicht in der
   Vergangenheit liegen. „Fällig bis“ liegt nicht davor.
2. **Fällige einsammeln** übernimmt alle freigegebenen, offenen Eingangsrechnungen des Unternehmens, die
   - bis „Fällig bis“ fällig werden, oder
   - noch mit Skonto bezahlt werden können und deren Skontofrist bis „Fällig bis“ abläuft. Wartet man auf den
     nächsten Lauf, wäre das Skonto weg.

   Je Rechnung entsteht eine Überweisung an das erste aktive Bankkonto des Lieferanten. Der Verwendungszweck lautet
   z. B. „Rechnung 4711 vom 01.12.2026, abzgl. 23,80 EUR Skonto“.

   **Übersprungen werden, mit Grund in der Meldung:** Lieferanten ohne Bankkonto oder mit ungültiger IBAN.

   **Gar nicht eingesammelt werden:** Gutschriften des Lieferanten (die erstattet er bzw. sie werden im Bankabgleich
   verrechnet), noch nicht freigegebene Rechnungen und Rechnungen, die schon in einem offenen Lauf stehen.
3. **Datei erzeugen und verbuchen.** Die Beträge werden vorher aufgefrischt:
   - Zwischendurch erfasste Zahlungen verkleinern die Überweisung (dann ohne Skonto).
   - Inzwischen bezahlte oder zurückgenommene Rechnungen fallen heraus.

   Danach entsteht die Datei; sie wird gleich heruntergeladen und hängt am Lauf („pain.001 herunterladen“). Je Rechnung
   wird eine Zahlung „Überweisung UL-…“ zum Ausführungstag gebucht, mit Skonto. Der Lauf ist danach unveränderlich.
4. Die Datei im Onlinebanking hochladen und freigeben.

### Skonto

Skonto kommt aus den Konditionen am Lieferanten (Kontakt › Verkauf & Einkauf):

- **Skonto bei Zahlung binnen (Tage)**, gerechnet ab Rechnungsdatum;
- **Skonto (%)**.

Abgezogen wird es nur vor der ersten Zahlung und nur, wenn der Ausführungstag noch in der Frist liegt. Der Abzug wird
wie bei „Zahlung erfassen“ als Skonto/Abzug gebucht; der DATEV-Zahlungsexport bucht ihn auf „Erhaltene Skonti“. Gilt
für eine Rechnung kein Skonto, die Zeile vor dem Verbuchen löschen und die Rechnung von Hand bezahlen.

### Sicherheitseinbehalt und Bauabzugsteuer

- Ein **Sicherheitseinbehalt** bleibt stehen: Überwiesen wird nur der fällige Teil, der Einbehalt erst nach
  „Einbehalt freigeben“.
- Bei **Bauleistungen** ohne gültige Freistellungsbescheinigung überweist der Lauf 85 % und bucht 15 % als
  Steuerabzug. Der Verwendungszweck nennt den Abzug, z. B. „…, abzgl. Bauabzugsteuer 178,50 EUR“.

Mehr dazu unter [Sicherheitseinbehalt, Bürgschaften und Bauabzugsteuer](sicherheiten-bauabzugsteuer.md).

### Bankabgleich

Die Zahlungen sind mit dem Lauf schon gebucht. Der Kontoauszug belegt sie nur, es entsteht keine zweite Zahlung.
Kraken erkennt die Abbuchung an:

- der **End-to-End-ID** („UL-00003-17“ = Lauf und Zeile), wenn die Bank jede Überweisung einzeln bucht;
- der **Sammelbuchung**: Die Datei bittet um eine Sammelbuchung, dann kommt eine Abbuchung über die Summe aller
  Überweisungen des Laufs. Eindeutig, wenn die Laufnummer im Text steht oder nur ein Lauf passt;
- **IBAN des Lieferanten und Betrag** einer Überweisung um den Ausführungstag.

„Zuordnung lösen“ löst nur die Verknüpfung; die Zahlungen bleiben stehen.

### Storno und Rückläufer

- **Lauf stornieren** (Grund angeben), wenn die Bank die Datei abgelehnt hat oder sie nie eingereicht wurde:
  - Alle Zahlungen des Laufs werden zurückgenommen; schon an DATEV übergebene werden rückgebucht.
  - Die Rechnungen sind wieder offen und kommen in den nächsten Lauf.
  - Hat ein Kontoumsatz schon eine Überweisung belegt, ist der Lauf ausgeführt und lässt sich nicht mehr stornieren.
- **Einzelne Überweisung zurückgekommen** (z. B. Konto erloschen): an der Eingangsrechnung unter „Zahlungen“ die
  Zahlung zurücknehmen. Den Rückläufer im Bankabgleich als „ohne Beleg“ markieren, die Bankverbindung des Lieferanten
  korrigieren; die Rechnung kommt in den nächsten Lauf.

### Rechte und Modul

- Zahlungsläufe gehören zur Rolle **Faktura**. Zum Stornieren braucht es zusätzlich das Recht, Zahlungen an
  Lieferanten zurückzunehmen.
- Das Modul **SEPA-Überweisung** lässt sich unter Einstellungen › Module abschalten. Es braucht das Modul
  Eingangsrechnungen.

### Dateiformat

- **pain.001.001.09** nach dem DFÜ-Abkommen der Deutschen Kreditwirtschaft (Anlage 3, gültig seit November 2025),
  ein Sammler je Lauf.
- Eine BIC steht nur in der Datei, wenn sie am Bankkonto hinterlegt ist; im SEPA-Raum reicht die IBAN.
- Anschriften enthält die Datei nicht. Im SEPA-Raum sind sie freiwillig, daher gilt auch die Pflicht zu strukturierten
  Anschriften (seit November 2026) nicht.
- Kraken prüft die Dateien in den Tests gegen das offizielle ISO-20022-Schema
  (`apps/api/test/sepa-schema.test.mjs`). Vor dem ersten echten Lauf trotzdem einmal mit der eigenen Bank testen:
  Manche Banken prüfen zusätzlich eigene Regeln, z. B. zum Ausführungstag.
