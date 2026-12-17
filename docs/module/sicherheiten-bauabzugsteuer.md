## Sicherheitseinbehalt, Bürgschaften und Bauabzugsteuer

Im Bau bleibt von einer Rechnung oft etwas stehen, das noch nicht fällig ist oder gar nicht an den Rechnungssteller geht:

- **Sicherheitseinbehalt:** Der Auftraggeber behält einen Teil (meist 5 %) bis zum Ende der Gewährleistung ein.
  Er lässt sich durch eine **Bürgschaft** ablösen.
- **Bauabzugsteuer (§ 48 EStG):** Wer Bauleistungen bezieht und selbst Unternehmer ist, behält 15 % jeder Zahlung ein
  und führt sie an das Finanzamt des Leistenden ab – außer der Leistende hat eine gültige
  **Freistellungsbescheinigung** oder die Freigrenze wird nicht überschritten.

Kraken führt beides an den Ausgangs- und Eingangsrechnungen. Die Rechnung bleibt offen, solange der Einbehalt steht;
gemahnt, eingezogen und überwiesen wird nur der fällige Teil.

### Einrichtung

- **Kontakt › Sicherheitseinbehalt und Bauabzugsteuer**
  - **Sicherheitseinbehalt (%)** und **Gewährleistung (Jahre)**. Beim Kunden: Er behält von unseren Rechnungen ein.
    Beim Lieferanten: Wir behalten von seinen ein. Leer = kein Einbehalt; Gewährleistung leer = 5 Jahre (VOB/B: 4).
  - **Erbringt Bauleistungen (§ 48 EStG)** (nur bei Lieferanten), dazu **Zuständiges Finanzamt** und **Steuernummer**
    des Lieferanten. Dort wird die einbehaltene Steuer angemeldet und gezahlt.
  - **Freistellungsbescheinigungen** des Lieferanten, mit Nummer, Gültigkeit und optional nur für eine Bestellung.
- **Aufträge und Bestellungen** übernehmen Einbehalt und Gewährleistung vom Kontakt; dort lassen sie sich je Vertrag
  ändern. Die Rechnung übernimmt sie vom Auftrag bzw. von der Bestellung, sonst vom Kontakt.
- **Einstellungen › Unternehmen › Briefbogen: Register & Bank**
  - **Freigrenze Bauabzugsteuer** je Lieferant und Jahr: 5.000 € (§ 48 Abs. 2 EStG); 15.000 €, wenn das Unternehmen
    ausschließlich steuerfreie Vermietungsumsätze ausführt.
  - **DATEV-Konto Bauabzugsteuer:** das Sachkonto für die einbehaltene Steuer (Verbindlichkeit gegenüber dem
    Finanzamt). Kraken gibt keines vor, bitte mit dem Steuerbüro abstimmen. Leer = die Buchung wird nicht übergeben,
    der Export weist darauf hin.

### Sicherheitseinbehalt

**Beim Buchen** (Ausgangsrechnung) bzw. **Freigeben** (Eingangsrechnung) rechnet Kraken:

- **Einbehalt** = Prozentsatz vom Bruttobetrag;
- **Einbehalten bis** = Leistungsende (Ausgangsrechnung) bzw. Rechnungsdatum (Eingangsrechnung) plus die Jahre der
  Gewährleistung.

Gutschriften haben keinen Einbehalt. Unter **Sicherheitseinbehalt** an der Rechnung stehen:

- **Noch einbehalten:** der Einbehalt, solange er nicht freigegeben ist, höchstens der offene Betrag;
- **Fällig:** offen ohne den Einbehalt.

Was den fälligen Teil nutzt:

- Mahnungen, Lastschriften, Zahlungsläufe und Dashboards. Die Mahnung führt den Einbehalt als „noch nicht fällig“ auf.
- Der Bankabgleich erkennt Zahlungen über den fälligen Teil.
- Rechnungs-PDF und XRechnung weisen auf den Einbehalt hin.

Aktionen an der Rechnung:

- **Einbehalt freigeben**, wenn die Gewährleistung abgelaufen ist und keine Mängel offen sind. Danach ist der volle
  Betrag fällig. Bei Eingangsrechnungen überweist ihn der nächste Zahlungslauf.
- **Durch Bürgschaft ablösen:** Eine vorhandene Bürgschaft wählen oder gleich eine neue anlegen (Bürge, Nummer,
  Betrag). Die Bürgschaft muss den Einbehalt decken. Der Einbehalt wird damit fällig, die Bürgschaft hängt an der
  Rechnung.
- **Einbehalt verlängern**, z. B. wenn die Gewährleistung durch Mängelrügen gehemmt ist.

**Erinnerung:** 30 Tage vor Ablauf, danach monatlich, bis der Einbehalt freigegeben ist.

- Ausgangsrechnung: an Benutzer mit Recht auf Rechnungen, mit dem Hinweis, ihn beim Kunden anzufordern.
- Eingangsrechnung: an Benutzer mit Recht auf Eingangsrechnungen, mit dem Hinweis, ihn auszuzahlen.

### Bürgschaften

**Faktura › Bürgschaften**:

- **Richtung:** von uns gestellt (an Kunden) oder vom Lieferanten erhalten.
- **Art:** Vertragserfüllung, Mängelansprüche, Vorauszahlung/Abschlag oder Zahlung (§ 650f BGB).
- **Bürge**, **Betrag**, **Befristet bis**.
- **Rückgabe fällig ab**: z. B. das Ende der Gewährleistung.
- **Avalprovision**: bei gestellten Bürgschaften, als Merkposten.

Die Bürgschaft zeigt die Einbehalte, die sie abgelöst hat. Der Kalender zeigt sie zum Rückgabetermin.

Aktionen: **Rückgabe erfassen**, **In Anspruch genommen**, **Wieder aktiv**.

**Erinnerung** 30 Tage vor der Rückgabe:

- gestellte Bürgschaft: zurückfordern, das spart die Avalprovision;
- erhaltene Bürgschaft: zurückgeben.

Läuft eine erhaltene, befristete Bürgschaft vorher ab, kommt eine Erinnerung, offene Ansprüche vorher geltend zu
machen.

### Bauabzugsteuer bei Eingangsrechnungen

Eingangsrechnungen von Lieferanten mit „Erbringt Bauleistungen“ sind als **Bauleistung** markiert. Beim Bezahlen
entscheidet Kraken je Zahlung:

1. **Gültige Freistellungsbescheinigung** am Zahlungstag (allgemein oder für die Bestellung der Rechnung): kein Abzug.
2. **Freigrenze:** Kein Abzug, solange die Gegenleistungen an den Lieferanten im Kalenderjahr die Freigrenze voraussichtlich
   nicht überschreiten. Mitgezählt werden:
   - die Zahlungen des Jahres samt Steuerabzug;
   - die offenen Beträge der freigegebenen Bauleistungs-Rechnungen.

   Wird die Grenze erst im Lauf des Jahres überschritten, zieht Kraken ab da ab. Gingen vorher Zahlungen ohne Abzug
   und ohne Freistellung hinaus, nennt die Meldung ihre Summe: bitte mit dem Steuerbüro klären, ob der Abzug
   nachzuholen ist.
3. Sonst **15 % der Gegenleistung**: Von 1.190 € offen gehen 1.011,50 € an den Lieferanten und 178,50 € als Steuerabzug.

Das gilt für alle Wege:

- **Zahlung erfassen:** schlägt Überweisung und Steuerabzug vor.
- **Zahlungslauf:** überweist 85 %. Der Verwendungszweck nennt den Abzug, z. B. „…, abzgl. Bauabzugsteuer 178,50 EUR“.
- **Bankabgleich:** erkennt eine Abbuchung über 85 % des offenen Betrags. Wird ein anderer Betrag überwiesen, rechnet
  Kraken den Abzug passend dazu.

Der Steuerabzug gleicht die Rechnung aus, ohne dass Geld an den Lieferanten geht. Skonto zählt nicht zur Gegenleistung.

**Anmeldungen (Einkauf › Anmeldungen Bauabzugsteuer):** Kraken führt je Lieferant und Monat eine Anmeldung aus den
Zahlungen mit Steuerabzug:

- Gegenleistung, Abzugsbetrag, Finanzamt und Steuernummer des Leistenden;
- fällig am **10. des Folgemonats**. Angemeldet wird über ELSTER („Anmeldung über den Steuerabzug bei Bauleistungen“).

Ablauf an der Anmeldung:

1. **Angemeldet** (Datum).
2. **Bezahlt** (Datum), wenn die Steuer an das Finanzamt überwiesen ist.
3. Ändert sich danach eine Zahlung des Monats (Rücknahme, spätere Zahlung im selben Monat), wird die Anmeldung als
   **„Berichtigung nötig“** markiert, mit dem neuen Betrag in den Notizen. Nach **Berichtigung angemeldet** steht eine
   schon bezahlte Anmeldung wieder auf „angemeldet“, bis die Differenz gezahlt ist.

Das **PDF der Anmeldung** ist die Abrechnung für den Leistenden nach § 48a Abs. 2 EStG:

- Name und Anschrift des Leistenden;
- je Zahlung: Rechnung, Rechnungsdatum, Rechnungsbetrag, Zahlungstag, gezahlter Betrag und Steuerabzug;
- das Finanzamt, bei dem angemeldet wurde, und die Steuernummer des Leistenden.

Vor der Anmeldung trägt es den Vermerk „Entwurf“.

**Erinnerung:**

- 5 Tage vor der Frist und bei nötiger Berichtigung;
- 30 Tage bevor die letzte allgemeine Freistellungsbescheinigung eines Lieferanten abläuft.

### Bauabzugsteuer bei Ausgangsrechnungen

Behält ein Kunde 15 % ein, ist der Rest keine Forderung mehr an ihn, sondern wird mit unserer Steuer verrechnet.

- **Zahlung erfassen:** Zahlungsrest **„Bauabzugsteuer“** wählen.
- **Bankabgleich:** Kommen 85 % des Rechnungsbetrags, schlägt Kraken das vor („Rest ist Bauabzugsteuer (15 %)“).
  Kraken bestätigt diesen Vorschlag nicht von selbst, bitte die Abrechnung des Kunden prüfen.
- **DATEV-Zahlungsexport:** übergibt den Betrag nicht als Skonto. Ein Hinweis nennt ihn für die Verrechnung beim
  Finanzamt.

### DATEV

Der Zahlungsexport bucht den Steuerabzug an Eingangsrechnungen als Kreditor an das **DATEV-Konto Bauabzugsteuer**. Ist
keines eingetragen, fehlt die Buchung und der Export nennt den Betrag.

### Rechte und Modul

| Rolle | Rechte |
|---|---|
| **Faktura** | Bürgschaften, Freistellungsbescheinigungen, Anmeldungen bearbeiten |
| **Einkauf** | Freistellungsbescheinigungen pflegen; Bürgschaften und Anmeldungen lesen |
| **Prozesse (Node-RED)** | alles lesen |

Das Modul **Sicherheiten und Bauabzugsteuer** lässt sich unter Einstellungen › Module abschalten. Dann:

- entfallen die Menüs und das Ablösen durch Bürgschaft;
- bleiben Einbehalt und Steuerabzug an den Rechnungen bestehen.

### Grenzen

- Kraken meldet nicht selbst über ELSTER an und prüft Freistellungsbescheinigungen nicht online. Die Abfrage beim
  Bundeszentralamt für Steuern unter **Geprüft am** vermerken; sie schützt vor der Haftung (§ 48a Abs. 3 EStG).
- Die Freigrenze rechnet mit den Zahlungen in Kraken. Zahlungen, die außerhalb von Kraken an denselben Lieferanten
  gehen, sind nicht berücksichtigt.
- Ein Einbehalt bei Abschlagsrechnungen wird nicht gesondert verrechnet. Er wird mit jeder Rechnung einbehalten und
  einzeln freigegeben.
